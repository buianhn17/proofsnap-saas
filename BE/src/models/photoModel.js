const pool = require("../config/db");

const PHOTO_COLUMNS = `
  id, album_id, scene_id, burst_cluster_id, drive_file_id,
  original_base_filename, width, height, file_size_bytes, captured_at,
  sharpness_score, eye_status, culling_flag, is_best_in_cluster, face_index_status, created_at,
  original_filename, original_format, original_size_bytes, original_checksum, source_kind,
  stored_base_filename, thumbnail_drive_file_id, exif_captured_at, camera_time_offset_seconds,
  camera_make, camera_model, camera_serial, camera_key, lens_model,
  focal_length_mm, f_number, exposure_time_s, iso,
  original_jpg_drive_file_id, original_jpg_size_bytes, raw_drive_file_id, raw_filename,
  raw_size_bytes, import_source, source_drive_file_id
`;

// Tên dùng khi tải ảnh về (ZIP, tải từng ảnh): tên lưu trữ duy nhất trong album — 2 máy ảnh
// cùng đánh số IMG_0001 không đè file của nhau trong ZIP. Ảnh cũ chưa có thì dùng tên gốc.
const DOWNLOAD_BASE_FILENAME = "COALESCE(stored_base_filename, original_base_filename) AS download_base_filename";
const STORED_NAME_INDEX = "idx_photos_album_stored_name";
// Số lần thử lại khi 2 request upload chồng nhau giành cùng 1 tên lưu trữ.
const STORED_NAME_ATTEMPTS = 5;

// Thứ tự ảnh trong album: theo giờ chụp (EXIF), ảnh không có giờ chụp xếp sau theo tên file
// (thứ tự máy ảnh đánh số). Không sắp theo created_at — trình duyệt upload song song nên ảnh
// upload xong không theo thứ tự chụp.
const ALBUM_PHOTO_ORDER = "captured_at ASC NULLS LAST, original_base_filename ASC, created_at ASC";

async function listByAlbumId(albumId) {
  const result = await pool.query(
    `SELECT ${PHOTO_COLUMNS} FROM photos WHERE album_id = $1 ORDER BY ${ALBUM_PHOTO_ORDER}`,
    [albumId]
  );
  return result.rows;
}

async function findByClientUploadId(albumId, clientUploadId) {
  const result = await pool.query(
    `SELECT ${PHOTO_COLUMNS} FROM photos WHERE album_id = $1 AND client_upload_id = $2`,
    [albumId, clientUploadId]
  );
  return result.rows[0] || null;
}

async function findByAlbumAndId(albumId, photoId) {
  const result = await pool.query(
    `SELECT ${PHOTO_COLUMNS} FROM photos WHERE album_id = $1 AND id = $2`,
    [albumId, photoId]
  );
  return result.rows[0] || null;
}

async function findByChecksum(albumId, checksum) {
  const result = await pool.query(
    `SELECT ${PHOTO_COLUMNS} FROM photos WHERE album_id = $1 AND original_checksum = $2`,
    [albumId, checksum]
  );
  return result.rows[0] || null;
}

/**
 * Tên lưu trữ chưa dùng trong album: giữ nguyên tên gốc nếu còn trống, không thì thêm hậu tố
 * " (2)", " (3)"... (so sánh không phân biệt hoa/thường, như hệ thống file của Windows/macOS).
 */
async function nextFreeStoredBaseFilename(db, albumId, baseName) {
  const result = await db.query(
    `SELECT lower(stored_base_filename) AS name FROM photos
     WHERE album_id = $1 AND left(lower(stored_base_filename), length($2)) = lower($2)`,
    [albumId, baseName]
  );
  const taken = new Set(result.rows.map((row) => row.name));
  if (!taken.has(baseName.toLowerCase())) return baseName;
  for (let n = 2; ; n += 1) {
    const candidate = `${baseName} (${n})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

async function createPhoto({
  albumId,
  driveFileId,
  originalBaseFilename,
  storedBaseFilename,
  onStoredNameChange,
  width,
  height,
  fileSizeBytes,
  capturedAt,
  sharpnessScore,
  eyeStatus,
  cullingFlag,
  sceneId,
  burstClusterId,
  isBestInCluster,
  clientUploadId,
  faceIndexStatus = "pending",
  original = {},
  camera = {},
  thumbnailDriveFileId = null,
  importSource = "upload",
  sourceDriveFileId = null,
  originalJpgDriveFileId = null,
  originalJpgSizeBytes = null,
}) {
  // face_index_status = 'pending': embedding khuôn mặt được trích nền sau khi trả lời upload
  // (faceIndexQueue.js). 'skipped': album vị thành niên, không bao giờ trích (L7).
  // Giờ đã đồng bộ = giờ EXIF gốc + độ lệch của máy ảnh (PTG chỉnh ở trang Cull).
  const offsetSeconds = camera.timeOffsetSeconds ?? 0;
  const exifCapturedAt = camera.exifCapturedAt ?? capturedAt ?? null;
  const syncedCapturedAt = exifCapturedAt
    ? new Date(Date.parse(exifCapturedAt) + offsetSeconds * 1000).toISOString()
    : null;

  let storedName = storedBaseFilename ?? originalBaseFilename;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await pool.query(
        `INSERT INTO photos (
          album_id, drive_file_id, original_base_filename, width, height,
          file_size_bytes, captured_at, sharpness_score, eye_status, culling_flag,
          scene_id, burst_cluster_id, is_best_in_cluster, client_upload_id, face_index_status,
          stored_base_filename, original_filename, original_format, original_size_bytes,
          original_checksum, source_kind, thumbnail_drive_file_id, exif_captured_at,
          camera_time_offset_seconds, camera_make, camera_model, camera_serial, lens_model,
          focal_length_mm, f_number, exposure_time_s, iso,
          import_source, source_drive_file_id, original_jpg_drive_file_id, original_jpg_size_bytes
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
          $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32,
          $33, $34, $35, $36
        )
        RETURNING ${PHOTO_COLUMNS}`,
        [
          albumId,
          driveFileId,
          originalBaseFilename,
          width,
          height,
          fileSizeBytes,
          syncedCapturedAt,
          sharpnessScore,
          eyeStatus,
          cullingFlag,
          sceneId ?? null,
          burstClusterId ?? null,
          isBestInCluster ?? false,
          clientUploadId ?? null,
          faceIndexStatus,
          storedName,
          original.filename ?? null,
          original.format ?? null,
          original.sizeBytes ?? null,
          original.checksum ?? null,
          original.sourceKind ?? null,
          thumbnailDriveFileId,
          exifCapturedAt,
          offsetSeconds,
          camera.make ?? null,
          camera.model ?? null,
          camera.serial ?? null,
          camera.lensModel ?? null,
          camera.focalLengthMm ?? null,
          camera.fNumber ?? null,
          camera.exposureTimeS ?? null,
          camera.iso ?? null,
          importSource,
          sourceDriveFileId,
          originalJpgDriveFileId,
          originalJpgSizeBytes,
        ]
      );
      return result.rows[0];
    } catch (error) {
      // Request upload khác vừa lấy đúng tên này — chọn tên trống tiếp theo rồi thử lại.
      if (error.code !== "23505" || error.constraint !== STORED_NAME_INDEX || attempt >= STORED_NAME_ATTEMPTS) {
        throw error;
      }
      storedName = await nextFreeStoredBaseFilename(pool, albumId, originalBaseFilename);
      await onStoredNameChange?.(storedName);
    }
  }
}

// --- Đồng bộ giờ nhiều máy ảnh (Sprint 1 – Image Engine) ---

/** Mỗi thân máy trong album: số ảnh, khoảng giờ chụp gốc (EXIF) và độ lệch đang áp dụng. */
async function listCameras(albumId) {
  const result = await pool.query(
    `SELECT camera_key,
            max(camera_make) AS camera_make,
            max(camera_model) AS camera_model,
            max(camera_serial) AS camera_serial,
            count(*)::int AS photo_count,
            min(exif_captured_at) AS first_captured_at,
            max(exif_captured_at) AS last_captured_at,
            max(camera_time_offset_seconds)::int AS time_offset_seconds,
            (count(DISTINCT camera_time_offset_seconds) > 1) AS has_mixed_offsets
     FROM photos
     WHERE album_id = $1
     GROUP BY camera_key
     ORDER BY min(exif_captured_at) ASC NULLS LAST, camera_key ASC`,
    [albumId]
  );
  return result.rows;
}

/**
 * Áp độ lệch giờ cho mọi ảnh của 1 thân máy: captured_at = giờ EXIF gốc + offset. Luôn tính
 * từ exif_captured_at nên chỉnh nhiều lần không bị cộng dồn. Trả về số ảnh đã cập nhật.
 */
async function setCameraTimeOffset(albumId, cameraKey, offsetSeconds) {
  const result = await pool.query(
    `UPDATE photos
     SET camera_time_offset_seconds = $3::int,
         captured_at = CASE WHEN exif_captured_at IS NULL THEN captured_at
                            ELSE exif_captured_at + make_interval(secs => $3::int) END
     WHERE album_id = $1 AND camera_key = $2`,
    [albumId, cameraKey, offsetSeconds]
  );
  return result.rowCount;
}

// --- Hàng đợi trích embedding khuôn mặt (faceIndexQueue.js) ---

async function setFaceIndexStatus(photoId, status) {
  await pool.query("UPDATE photos SET face_index_status = $2 WHERE id = $1", [photoId, status]);
}

/** Tăng số lần thử, trả về số lần đã thử (null nếu ảnh đã bị xoá). */
async function incrementFaceIndexAttempts(photoId) {
  const result = await pool.query(
    `UPDATE photos SET face_index_attempts = face_index_attempts + 1
     WHERE id = $1 RETURNING face_index_attempts`,
    [photoId]
  );
  return result.rows[0]?.face_index_attempts ?? null;
}

/** Ảnh còn chờ trích embedding — chạy tiếp khi server khởi động lại. Bỏ qua album vị thành niên (L7). */
async function listPendingFaceIndex() {
  const result = await pool.query(
    `SELECT p.id, p.drive_file_id, a.photographer_id
     FROM photos p
     JOIN albums a ON a.id = p.album_id
     WHERE p.face_index_status = 'pending' AND a.is_minor_album = false
     ORDER BY p.created_at ASC`
  );
  return result.rows;
}

/** null nếu ảnh đã bị xoá; is_minor_album để hàng đợi bỏ qua album vị thành niên (L7). */
async function findFaceIndexContext(photoId) {
  const result = await pool.query(
    `SELECT p.id, a.is_minor_album
     FROM photos p JOIN albums a ON a.id = p.album_id
     WHERE p.id = $1`,
    [photoId]
  );
  return result.rows[0] || null;
}

/**
 * L7 — album chuyển sang "có người dưới 18 tuổi": xoá mọi embedding khuôn mặt đã trích của
 * album và đánh dấu ảnh là 'skipped' (tối thiểu hoá dữ liệu sinh trắc học).
 */
async function skipFaceIndexForAlbum(albumId) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    // Khoá dòng album: chờ mọi transaction ghi embedding đang chạy (FOR SHARE) xong rồi mới xoá.
    await db.query("SELECT id FROM albums WHERE id = $1 FOR UPDATE", [albumId]);
    const deleted = await db.query(
      `DELETE FROM photo_face_embeddings e USING photos p
       WHERE e.photo_id = p.id AND p.album_id = $1`,
      [albumId]
    );
    await db.query(
      "UPDATE photos SET face_index_status = 'skipped', face_index_attempts = 0 WHERE album_id = $1",
      [albumId]
    );
    await db.query("COMMIT");
    return deleted.rowCount;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

/** L7 — PTG tắt cờ vị thành niên: đưa các ảnh 'skipped' về 'pending' để hàng đợi trích lại. */
async function requeueSkippedFaceIndex(albumId) {
  const result = await pool.query(
    `UPDATE photos p SET face_index_status = 'pending', face_index_attempts = 0
     FROM albums a
     WHERE p.album_id = a.id AND p.album_id = $1 AND p.face_index_status = 'skipped'
     RETURNING p.id, p.drive_file_id, a.photographer_id`,
    [albumId]
  );
  return result.rows;
}

async function findBySourceDriveFile(albumId, sourceDriveFileId) {
  const result = await pool.query(
    `SELECT ${PHOTO_COLUMNS} FROM photos WHERE album_id = $1 AND source_drive_file_id = $2`,
    [albumId, sourceDriveFileId]
  );
  return result.rows[0] || null;
}

/** Sprint 3 — gắn file gốc (JPG hoặc RAW) đã upload resumable xong vào ảnh. */
async function setOriginalFile(photoId, kind, { driveFileId, sizeBytes, filename }, db = pool) {
  const sql = kind === "raw"
    ? `UPDATE photos SET raw_drive_file_id = $2, raw_size_bytes = $3, raw_filename = $4
       WHERE id = $1 RETURNING ${PHOTO_COLUMNS}`
    : `UPDATE photos SET original_jpg_drive_file_id = $2, original_jpg_size_bytes = $3
       WHERE id = $1 RETURNING ${PHOTO_COLUMNS}`;
  const params = kind === "raw" ? [photoId, driveFileId, sizeBytes, filename] : [photoId, driveFileId, sizeBytes];
  const result = await db.query(sql, params);
  return result.rows[0] || null;
}

/**
 * Sprint 3/5 — ảnh để đóng gói ZIP / tải theo loại file: preview (luôn có), jpg/raw (chỉ ảnh đã
 * lưu file gốc loại đó), final (Sprint 5: bản hậu kỳ đã chốt khi bàn giao, chưa có thì preview).
 * selectedOnly: chỉ ảnh có ít nhất 1 khách chọn; photoIds: giới hạn đúng các ảnh này.
 */
async function listForZip(albumId, { kind = "preview", selectedOnly = false, photoIds = null } = {}) {
  const fileColumn = {
    preview: "photos.drive_file_id",
    jpg: "photos.original_jpg_drive_file_id",
    raw: "photos.raw_drive_file_id",
    final: "COALESCE(fv.drive_file_id, photos.drive_file_id)",
  }[kind];
  if (!fileColumn) throw new Error(`Loại file ZIP không hợp lệ: ${kind}`);
  const result = await pool.query(
    `SELECT photos.id, ${fileColumn} AS zip_drive_file_id, photos.original_base_filename,
            photos.original_filename, photos.raw_filename, fv.version_number AS final_version_number,
            ${DOWNLOAD_BASE_FILENAME}
     FROM photos
     LEFT JOIN photo_versions fv ON fv.id = photos.final_version_id
     WHERE photos.album_id = $1 AND ${fileColumn} IS NOT NULL
       AND ($2::boolean = false OR EXISTS (SELECT 1 FROM selections s WHERE s.photo_id = photos.id))
       AND ($3::uuid[] IS NULL OR photos.id = ANY($3::uuid[]))
     ORDER BY ${ALBUM_PHOTO_ORDER.replace(/(captured_at|original_base_filename|created_at)/g, "photos.$1")}`,
    [albumId, selectedOnly, photoIds]
  );
  return result.rows;
}

module.exports = {
  findBySourceDriveFile,
  setOriginalFile,
  listForZip,
  listByAlbumId,
  createPhoto,
  findByAlbumAndId,
  findByClientUploadId,
  findByChecksum,
  nextFreeStoredBaseFilename,
  listCameras,
  setCameraTimeOffset,
  setFaceIndexStatus,
  incrementFaceIndexAttempts,
  listPendingFaceIndex,
  findFaceIndexContext,
  skipFaceIndexForAlbum,
  requeueSkippedFaceIndex,
};
