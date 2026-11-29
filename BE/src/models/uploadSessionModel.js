// Sprint 3 — phiên upload resumable của Google Drive cho file gốc (xem migration 015).
const pool = require("../config/db");
const { setOriginalFile } = require("./photoModel");

const SESSION_COLUMNS = `
  id, photographer_id, album_id, photo_id, kind, filename, mime_type, total_bytes,
  received_bytes, drive_session_uri, drive_file_id, status, created_at, updated_at, expires_at
`;

async function findActive(photoId, kind) {
  const result = await pool.query(
    `SELECT ${SESSION_COLUMNS} FROM upload_sessions WHERE photo_id = $1 AND kind = $2 AND status = 'active'`,
    [photoId, kind]
  );
  return result.rows[0] || null;
}

async function findForPhotographer(sessionId, photographerId) {
  const result = await pool.query(
    `SELECT ${SESSION_COLUMNS} FROM upload_sessions WHERE id = $1 AND photographer_id = $2`,
    [sessionId, photographerId]
  );
  return result.rows[0] || null;
}

async function create({ photographerId, albumId, photoId, kind, filename, mimeType, totalBytes, driveSessionUri }) {
  const result = await pool.query(
    `WITH photo AS MATERIALIZED (
       SELECT id FROM photos
       WHERE id = $3 AND album_id = $2
         AND CASE WHEN $4 = 'raw' THEN raw_drive_file_id IS NULL
                  ELSE original_jpg_drive_file_id IS NULL END
       FOR UPDATE
     )
     INSERT INTO upload_sessions (
       photographer_id, album_id, photo_id, kind, filename, mime_type, total_bytes, drive_session_uri
     ) SELECT $1, $2, photo.id, $4, $5, $6, $7, $8 FROM photo
     RETURNING ${SESSION_COLUMNS}`,
    [photographerId, albumId, photoId, kind, filename, mimeType, totalBytes, driveSessionUri]
  );
  return result.rows[0];
}

async function setReceived(sessionId, receivedBytes) {
  const result = await pool.query(
    `UPDATE upload_sessions SET received_bytes = GREATEST(received_bytes, $2), updated_at = now()
     WHERE id = $1 AND status = 'active' RETURNING ${SESSION_COLUMNS}`,
    [sessionId, receivedBytes]
  );
  return result.rows[0] || null;
}

async function finalize(sessionId, file) {
  if (!file?.id) throw new Error("Drive returned no file ID for the completed upload");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    // Session creation and finalization lock the photo before changing session rows.
    await db.query(
      `SELECT p.id FROM photos p JOIN upload_sessions s ON s.photo_id = p.id
       WHERE s.id = $1 FOR UPDATE OF p`,
      [sessionId]
    );
    const result = await db.query(
      `UPDATE upload_sessions
       SET status = 'completed', drive_file_id = $2, received_bytes = total_bytes, updated_at = now()
       WHERE id = $1 AND status = 'active' RETURNING ${SESSION_COLUMNS}`,
      [sessionId, file.id]
    );
    let session = result.rows[0];
    if (session) {
      const photo = await setOriginalFile(session.photo_id, session.kind, {
        driveFileId: file.id,
        sizeBytes: file.size ?? session.total_bytes,
        filename: session.filename,
      }, db);
      if (!photo) throw new Error("Photo disappeared during upload finalization");
    } else {
      const current = await db.query(
        `SELECT ${SESSION_COLUMNS} FROM upload_sessions WHERE id = $1`,
        [sessionId]
      );
      session = current.rows[0] || null;
    }
    await db.query("COMMIT");
    return session;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

async function markAborted(sessionId) {
  const result = await pool.query(
    `UPDATE upload_sessions SET status = 'aborted', updated_at = now()
     WHERE id = $1 AND status = 'active' RETURNING ${SESSION_COLUMNS}`,
    [sessionId]
  );
  return result.rows[0] || null;
}

module.exports = { findActive, findForPhotographer, create, setReceived, finalize, markAborted };
