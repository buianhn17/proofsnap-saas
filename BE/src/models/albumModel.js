const pool = require("../config/db");

const ALBUM_COLUMNS = `
  id, photographer_id, name, drive_folder_id, pin_enabled, max_selectable_photos,
  selection_deadline, is_locked, watermark_enabled, compression_preset_id,
  download_zip_unlocked, zip_drive_file_id, is_minor_album, status, cover_photo_id,
  storage_policy, album_type, client_permissions, selection_mode, welcome_message,
  created_at, updated_at
`;

async function listByPhotographerId(photographerId) {
  const result = await pool.query(
    `SELECT ${ALBUM_COLUMNS} FROM albums WHERE photographer_id = $1 ORDER BY created_at DESC`,
    [photographerId]
  );
  return result.rows;
}

async function findByIdForPhotographer(albumId, photographerId) {
  const result = await pool.query(
    `SELECT ${ALBUM_COLUMNS} FROM albums WHERE id = $1 AND photographer_id = $2`,
    [albumId, photographerId]
  );
  return result.rows[0] || null;
}

async function findPublicById(albumId) {
  const result = await pool.query(
    `SELECT ${ALBUM_COLUMNS}, pin_hash FROM albums WHERE id = $1`,
    [albumId]
  );
  return result.rows[0] || null;
}

async function createAlbum({
  photographerId,
  name,
  driveFolderId,
  pinEnabled,
  pinHash,
  maxSelectablePhotos,
  selectionDeadline,
  watermarkEnabled,
  compressionPresetId,
  isMinorAlbum,
  storagePolicy = "preview_only",
  albumType = "proofing",
  clientPermissions = {},
  selectionMode = "individual",
  welcomeMessage = null,
}) {
  const result = await pool.query(
    `INSERT INTO albums (
      photographer_id, name, drive_folder_id, pin_enabled, pin_hash,
      max_selectable_photos, selection_deadline, watermark_enabled,
      compression_preset_id, is_minor_album, storage_policy, album_type,
      client_permissions, selection_mode, welcome_message
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
    RETURNING ${ALBUM_COLUMNS}`,
    [
      photographerId,
      name,
      driveFolderId,
      pinEnabled,
      pinHash,
      maxSelectablePhotos,
      selectionDeadline,
      watermarkEnabled,
      compressionPresetId,
      isMinorAlbum,
      storagePolicy,
      albumType,
      JSON.stringify(clientPermissions),
      selectionMode,
      welcomeMessage,
    ]
  );
  return result.rows[0];
}

async function updateAlbum(albumId, photographerId, fields) {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length === 0) {
    return findByIdForPhotographer(albumId, photographerId);
  }

  const fieldValues = entries.map(([, value]) => value);
  const assignments = entries.map(([key], index) => `${key} = $${index + 3}`);

  const result = await pool.query(
    `UPDATE albums SET ${assignments.join(", ")}, updated_at = now()
     WHERE id = $1 AND photographer_id = $2
     RETURNING ${ALBUM_COLUMNS}`,
    [albumId, photographerId, ...fieldValues]
  );
  return result.rows[0] || null;
}

async function archiveAlbum(albumId, photographerId) {
  const result = await pool.query(
    `UPDATE albums SET status = 'archived', updated_at = now()
     WHERE id = $1 AND photographer_id = $2
     RETURNING ${ALBUM_COLUMNS}`,
    [albumId, photographerId]
  );
  return result.rows[0] || null;
}

// Bước 2.1 — tự động khóa album khi đã qua selection_deadline theo giờ SERVER (không
// phải giờ client gửi lên). Không cần photographer_id vì đây là hành động hệ thống, không
// phải hành động của PTG. Trả về row vừa khóa, hoặc null nếu không có gì để khóa (đã khóa
// từ trước / chưa hết hạn / không đặt deadline) — middleware dùng giá trị trả về để phân
// biệt "vừa hết hạn" với "đã khóa từ trước".
async function lockAlbumIfExpired(albumId) {
  const locked = await lockExpiredAlbums(albumId);
  return locked[0] || null;
}

/**
 * Mục 5.2 tài liệu gốc — "khách xác nhận hoàn tất (hoặc hệ thống tự khóa khi hết hạn)".
 * Khoá mọi album (hoặc 1 album nếu truyền albumId) đã qua hạn chọn ảnh, trong CÙNG transaction
 * ghi nhận các khách đã chọn ít nhất 1 ảnh nhưng chưa bấm "Gửi lựa chọn" là đã chốt tự động
 * (album_client_completions.auto_locked = true, completed_at = đúng hạn chót) — để PTG thấy
 * họ ở Bảng điều khiển / Khách hàng như khách đã gửi.
 * @returns {Promise<object[]>} các album vừa bị khoá
 */
async function lockExpiredAlbums(albumId = null) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const locked = await db.query(
      `UPDATE albums SET is_locked = true, updated_at = now()
       WHERE is_locked = false AND selection_deadline IS NOT NULL AND selection_deadline < now()
         AND ($1::uuid IS NULL OR id = $1)
       RETURNING ${ALBUM_COLUMNS}`,
      [albumId]
    );
    if (locked.rows.length > 0) {
      await db.query(
        `INSERT INTO album_client_completions (client_id, completed_at, auto_locked)
         SELECT c.id, a.selection_deadline, true
         FROM clients c JOIN albums a ON a.id = c.album_id
         WHERE a.id = ANY($1::uuid[])
           AND EXISTS (SELECT 1 FROM selections s WHERE s.client_id = c.id)
         ON CONFLICT (client_id) DO UPDATE
           SET completed_at = EXCLUDED.completed_at, auto_locked = true
           WHERE album_client_completions.completed_at IS NULL`,
        [locked.rows.map((row) => row.id)]
      );
    }
    await db.query("COMMIT");
    return locked.rows;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

module.exports = {
  listByPhotographerId,
  findByIdForPhotographer,
  findPublicById,
  createAlbum,
  updateAlbum,
  archiveAlbum,
  lockAlbumIfExpired,
  lockExpiredAlbums,
};
