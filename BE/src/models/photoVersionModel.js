// Sprint 5 — phiên bản hậu kỳ của ảnh + khách duyệt (migration 017).
const pool = require("../config/db");
const taskModel = require("./editTaskModel");

const VERSION_COLUMNS = `
  v.id, v.photo_id, v.version_number, v.drive_file_id, v.preview_drive_file_id,
  v.thumbnail_drive_file_id, v.filename, v.size_bytes, v.width, v.height, v.checksum, v.note,
  v.task_id, v.uploaded_by, v.uploader_name, v.match_method, v.review_status, v.created_at
`;
async function findByChecksum(photoId, checksum, taskId = null, db = pool) {
  const result = await db.query(
    `SELECT ${VERSION_COLUMNS} FROM photo_versions v
     WHERE v.photo_id = $1 AND v.checksum = $2
       AND (($3::uuid IS NULL AND v.uploaded_by = 'photographer') OR v.task_id = $3)`,
    [photoId, checksum, taskId]
  );
  return result.rows[0] || null;
}

async function insertVersion(db, fields) {
  // Serialize version numbering across every uploader of the same photo.
  const photo = await db.query("SELECT id FROM photos WHERE id = $1 FOR UPDATE", [fields.photoId]);
  if (photo.rowCount === 0) {
    throw Object.assign(new Error("Không tìm thấy ảnh"), { statusCode: 404, code: "PHOTO_NOT_FOUND" });
  }
  const existing = await findByChecksum(fields.photoId, fields.checksum, fields.taskId, db);
  if (existing) return { version: existing, duplicate: true };
  const result = await db.query(
    `INSERT INTO photo_versions (
       photo_id, version_number, drive_file_id, preview_drive_file_id, thumbnail_drive_file_id,
       filename, size_bytes, width, height, checksum, note, task_id, uploaded_by, uploader_name, match_method
     ) VALUES (
       $1, COALESCE((SELECT max(version_number) FROM photo_versions WHERE photo_id = $1), 0) + 1,
       $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
     )
     RETURNING ${VERSION_COLUMNS.replace(/v\./g, "")}`,
    [
      fields.photoId,
      fields.driveFileId,
      fields.previewDriveFileId,
      fields.thumbnailDriveFileId,
      fields.filename,
      fields.sizeBytes,
      fields.width,
      fields.height,
      fields.checksum,
      fields.note,
      fields.taskId,
      fields.uploadedBy,
      fields.uploaderName,
      fields.matchMethod,
    ]
  );
  return { version: result.rows[0], duplicate: false };
}

async function createVersion(fields) {
  if (fields.taskId) {
    return taskModel.withWritableTask(fields.taskId, fields.albumId, async (db, task) => {
      const result = await insertVersion(db, fields);
      if (task.status === "todo") await taskModel.setStatus(fields.taskId, "in_progress", db);
      return result;
    });
  }

  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await insertVersion(db, fields);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

async function findForAlbum(versionId, albumId) {
  const result = await pool.query(
    `SELECT ${VERSION_COLUMNS} FROM photo_versions v JOIN photos p ON p.id = v.photo_id
     WHERE v.id = $1 AND p.album_id = $2`,
    [versionId, albumId]
  );
  return result.rows[0] || null;
}

/** Mọi phiên bản trong album, mới nhất trước, kèm nhận xét duyệt gần nhất. */
async function listForAlbum(albumId) {
  const result = await pool.query(
    `SELECT ${VERSION_COLUMNS},
            (p.final_version_id = v.id) AS is_final,
            r.decision AS last_review_decision, r.comment AS last_review_comment,
            r.created_at AS last_review_at, ca.full_name AS last_reviewer_name
     FROM photo_versions v
     JOIN photos p ON p.id = v.photo_id
     LEFT JOIN LATERAL (
       SELECT vr.decision, vr.comment, vr.created_at, vr.client_id FROM version_reviews vr
       WHERE vr.version_id = v.id ORDER BY vr.created_at DESC LIMIT 1
     ) r ON true
     LEFT JOIN clients c ON c.id = r.client_id
     LEFT JOIN client_accounts ca ON ca.id = c.client_account_id
     WHERE p.album_id = $1
     ORDER BY v.photo_id, v.version_number DESC`,
    [albumId]
  );
  return result.rows;
}

/** Phiên bản mới nhất của từng ảnh (để khách duyệt / bàn giao). */
async function listLatestForAlbum(albumId) {
  const result = await pool.query(
    `SELECT DISTINCT ON (v.photo_id) ${VERSION_COLUMNS},
            p.original_base_filename, COALESCE(p.stored_base_filename, p.original_base_filename) AS download_base_filename,
            (p.final_version_id IS NOT DISTINCT FROM v.id OR EXISTS (
              SELECT 1 FROM delivery_items di WHERE di.version_id = v.id
            )) AS is_final
     FROM photo_versions v JOIN photos p ON p.id = v.photo_id
     WHERE p.album_id = $1
     ORDER BY v.photo_id, v.version_number DESC`,
    [albumId]
  );
  return result.rows;
}

async function listReviews(versionId, clientId = null) {
  const result = await pool.query(
    `SELECT vr.id, vr.decision, vr.comment, vr.created_at, ca.full_name AS client_name
     FROM version_reviews vr
     JOIN clients c ON c.id = vr.client_id
     JOIN client_accounts ca ON ca.id = c.client_account_id
     WHERE vr.version_id = $1 AND ($2::uuid IS NULL OR vr.client_id = $2)
     ORDER BY vr.created_at, vr.id`,
    [versionId, clientId]
  );
  return result.rows;
}

/** Khách duyệt / yêu cầu sửa: ghi nhận xét + cập nhật trạng thái phiên bản trong 1 transaction. */
async function addReview({ versionId, clientId, decision, comment }) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    // Delivery takes the same photo lock before selecting any approved versions.
    const photo = await db.query(
      `SELECT p.final_version_id FROM photos p JOIN photo_versions v ON v.photo_id = p.id
       WHERE v.id = $1 FOR UPDATE OF p`,
      [versionId]
    );
    if (photo.rowCount === 0) {
      throw Object.assign(new Error("Không tìm thấy phiên bản"), { statusCode: 404, code: "VERSION_NOT_FOUND" });
    }
    const delivered = await db.query("SELECT 1 FROM delivery_items WHERE version_id = $1 LIMIT 1", [versionId]);
    if (photo.rows[0].final_version_id === versionId || delivered.rowCount > 0) {
      throw Object.assign(new Error("Phiên bản đã được bàn giao"), { statusCode: 409, code: "VERSION_FINALIZED" });
    }
    const review = await db.query(
      `INSERT INTO version_reviews (version_id, client_id, decision, comment)
       VALUES ($1, $2, $3, $4) RETURNING id, decision, comment, created_at`,
      [versionId, clientId, decision, comment]
    );
    await db.query("UPDATE photo_versions SET review_status = $2 WHERE id = $1", [versionId, decision]);
    await db.query("COMMIT");
    return review.rows[0];
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

async function removeVersion(versionId, albumId) {
  const result = await pool.query(
    `DELETE FROM photo_versions v USING photos p
     WHERE v.photo_id = p.id AND v.id = $1 AND p.album_id = $2
     RETURNING v.drive_file_id, v.preview_drive_file_id, v.thumbnail_drive_file_id`,
    [versionId, albumId]
  );
  return result.rows[0] || null;
}

module.exports = {
  createVersion,
  findByChecksum,
  findForAlbum,
  listForAlbum,
  listLatestForAlbum,
  listReviews,
  addReview,
  removeVersion,
};
