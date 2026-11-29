// Sprint 5 — giao việc hậu kỳ cho editor (migration 017).
const crypto = require("node:crypto");
const pool = require("../config/db");
const { encrypt, decrypt } = require("../utils/crypto");

const TASK_COLUMN_NAMES = [
  "id", "album_id", "title", "assignee_name", "assignee_contact", "instructions", "due_at",
  "status", "created_at", "updated_at",
];
const TASK_COLUMNS = TASK_COLUMN_NAMES.join(", ");
const PREFIXED = TASK_COLUMN_NAMES.map((name) => `t.${name}`).join(", ");

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function createTask({ albumId, title, assigneeName, assigneeContact, instructions, dueAt, photoIds }) {
  const token = crypto.randomBytes(32).toString("base64url");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await db.query(
      `INSERT INTO edit_tasks (album_id, title, assignee_name, assignee_contact, instructions, due_at, token_hash, token_encrypted)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${TASK_COLUMNS}`,
      [albumId, title, assigneeName, assigneeContact, instructions, dueAt, hashToken(token), encrypt(token)]
    );
    const task = result.rows[0];
    // Chỉ nhận ảnh thuộc đúng album.
    await db.query(
      `INSERT INTO edit_task_photos (task_id, photo_id)
       SELECT $1, p.id FROM photos p WHERE p.album_id = $2 AND p.id = ANY($3::uuid[])
       ON CONFLICT DO NOTHING`,
      [task.id, albumId, photoIds]
    );
    await db.query("COMMIT");
    return { ...task, token };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

async function listForAlbum(albumId) {
  const result = await pool.query(
    `SELECT ${PREFIXED}, t.token_encrypted,
            (SELECT count(*)::int FROM edit_task_photos tp WHERE tp.task_id = t.id) AS photo_count,
            (SELECT count(DISTINCT v.photo_id)::int FROM photo_versions v WHERE v.task_id = t.id) AS submitted_count
     FROM edit_tasks t WHERE t.album_id = $1 ORDER BY t.created_at DESC`,
    [albumId]
  );
  return result.rows.map(({ token_encrypted: tokenEncrypted, ...row }) => {
    let token = null;
    try {
      token = decrypt(tokenEncrypted);
    } catch {
      // Đổi ENCRYPTION_KEY: không copy lại link được, link cũ vẫn chạy theo hash.
    }
    return { ...row, token };
  });
}

async function findByIdForAlbum(taskId, albumId) {
  const result = await pool.query(`SELECT ${TASK_COLUMNS} FROM edit_tasks WHERE id = $1 AND album_id = $2`, [
    taskId,
    albumId,
  ]);
  return result.rows[0] || null;
}

async function findByToken(token) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const result = await pool.query(`SELECT ${TASK_COLUMNS} FROM edit_tasks WHERE token_hash = $1`, [hashToken(token)]);
  return result.rows[0] || null;
}

const UPDATABLE = {
  title: "title",
  assigneeName: "assignee_name",
  assigneeContact: "assignee_contact",
  instructions: "instructions",
  dueAt: "due_at",
  status: "status",
};

async function updateTask(taskId, albumId, fields) {
  const entries = Object.entries(fields).filter(([key, value]) => UPDATABLE[key] && value !== undefined);
  if (entries.length === 0) return findByIdForAlbum(taskId, albumId);
  const assignments = entries.map(([key], index) => `${UPDATABLE[key]} = $${index + 3}`);
  const result = await pool.query(
    `UPDATE edit_tasks SET ${assignments.join(", ")}, updated_at = now()
     WHERE id = $1 AND album_id = $2 RETURNING ${TASK_COLUMNS}`,
    [taskId, albumId, ...entries.map(([, value]) => value)]
  );
  return result.rows[0] || null;
}

function assertWritableTask(task) {
  let error;
  if (!task) {
    error = Object.assign(new Error("Link công việc không tồn tại"), { statusCode: 404, code: "TASK_NOT_FOUND" });
  } else if (task.status === "cancelled") {
    error = Object.assign(new Error("Công việc này đã bị huỷ"), { statusCode: 410, code: "TASK_CANCELLED" });
  } else if (task.status === "done") {
    error = Object.assign(new Error("Công việc đã được đánh dấu hoàn thành"), { statusCode: 409, code: "TASK_DONE" });
  }
  if (error) throw error;
}

/** Recheck the album and task at write time, after any Drive upload has finished. */
async function withWritableTask(taskId, albumId, write) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const album = await db.query("SELECT status FROM albums WHERE id = $1 FOR SHARE", [albumId]);
    if (album.rows[0]?.status !== "active") {
      throw Object.assign(new Error("Album không còn hoạt động"), { statusCode: 404, code: "ALBUM_NOT_FOUND" });
    }
    const result = await db.query(
      "SELECT status FROM edit_tasks WHERE id = $1 AND album_id = $2 FOR UPDATE",
      [taskId, albumId]
    );
    const task = result.rows[0];
    assertWritableTask(task);
    const value = await write(db, task);
    await db.query("COMMIT");
    return value;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

async function setStatus(taskId, status, db) {
  await db.query("UPDATE edit_tasks SET status = $2, updated_at = now() WHERE id = $1", [taskId, status]);
}

async function removeTask(taskId, albumId) {
  const result = await pool.query("DELETE FROM edit_tasks WHERE id = $1 AND album_id = $2", [taskId, albumId]);
  return result.rowCount > 0;
}

async function hasPhoto(taskId, photoId) {
  const result = await pool.query("SELECT 1 FROM edit_task_photos WHERE task_id = $1 AND photo_id = $2", [
    taskId,
    photoId,
  ]);
  return result.rowCount > 0;
}

/** Ảnh của công việc kèm phiên bản mới nhất do chính công việc này nộp + nhận xét gần nhất của khách. */
async function listTaskPhotos(taskId) {
  const result = await pool.query(
    `SELECT p.id, p.original_base_filename, COALESCE(p.stored_base_filename, p.original_base_filename) AS download_base_filename,
            p.original_filename, p.raw_filename, p.exif_captured_at, p.camera_model, p.width, p.height,
            (p.original_jpg_drive_file_id IS NOT NULL) AS has_jpg, (p.raw_drive_file_id IS NOT NULL) AS has_raw,
            lv.id AS version_id, lv.version_number, lv.review_status, lv.created_at AS version_created_at,
            lr.decision AS last_review_decision, lr.comment AS last_review_comment
     FROM edit_task_photos tp
     JOIN photos p ON p.id = tp.photo_id
     LEFT JOIN LATERAL (
       SELECT v.id, v.version_number, v.review_status, v.created_at FROM photo_versions v
       WHERE v.photo_id = p.id AND v.task_id = tp.task_id ORDER BY v.version_number DESC LIMIT 1
     ) lv ON true
     LEFT JOIN LATERAL (
       SELECT vr.decision, vr.comment FROM version_reviews vr WHERE vr.version_id = lv.id
       ORDER BY vr.created_at DESC LIMIT 1
     ) lr ON true
     WHERE tp.task_id = $1
     ORDER BY p.captured_at ASC NULLS LAST, p.original_base_filename ASC`,
    [taskId]
  );
  return result.rows;
}

module.exports = {
  createTask,
  listForAlbum,
  findByIdForAlbum,
  findByToken,
  updateTask,
  assertWritableTask,
  withWritableTask,
  setStatus,
  removeTask,
  hasPhoto,
  listTaskPhotos,
};
