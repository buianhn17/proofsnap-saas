// Sprint 5 — nhận 1 file hậu kỳ (PTG hoặc editor nộp) thành 1 phiên bản của ảnh gốc: kiểm tra
// JPEG, chống nộp trùng (checksum), tạo preview ~2000px + thumbnail để xem Before/After nhanh,
// đưa cả 3 lên thư mục "_versions" của album trên Drive, rồi ghi photo_versions. Lỗi giữa
// chừng thì xoá các file đã lên Drive (không để rác).
const crypto = require("node:crypto");
const path = require("node:path");
const sharp = require("sharp");
const drive = require("./googleDriveService");
const versionModel = require("../models/photoVersionModel");
const taskModel = require("../models/editTaskModel");

const VERSIONS_FOLDER_NAME = "_versions";
const PREVIEW = { maxEdgePx: 2000, quality: 85 };
const THUMBNAIL = { maxEdgePx: 480, quality: 75 };
const MAX_VERSION_BYTES = 80 * 1024 * 1024;
const MATCH_METHODS = new Set(["manual", "filename", "capture_time"]);

function httpError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function isJpeg(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}

async function render(buffer, { maxEdgePx, quality }) {
  return sharp(buffer)
    .rotate()
    .resize({ width: maxEdgePx, height: maxEdgePx, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();
}

/**
 * @param {{ album: object, photo: object, file: { buffer: Buffer, originalname: string },
 *           uploadedBy: "photographer"|"editor", uploaderName?: string, taskId?: string,
 *           note?: string, matchMethod?: string }} input
 * @returns {Promise<{ version: object, duplicate: boolean }>}
 */
async function createVersionFromUpload({ album, photo, file, uploadedBy, uploaderName = null, taskId = null, note = null, matchMethod = null }) {
  if (!file?.buffer?.length) throw httpError(400, "VERSION_FILE_REQUIRED", "Cần gửi file ảnh đã chỉnh sửa trong field 'file'");
  if (file.buffer.length > MAX_VERSION_BYTES) throw httpError(413, "FILE_TOO_LARGE", "File chỉnh sửa tối đa 80 MB");
  if (!isJpeg(file.buffer)) throw httpError(400, "INVALID_VERSION_FILE", "Bản chỉnh sửa phải là file JPG");
  if (matchMethod !== null && !MATCH_METHODS.has(matchMethod)) {
    throw httpError(400, "INVALID_MATCH_METHOD", "match_method không hợp lệ");
  }
  const trimmedNote = typeof note === "string" && note.trim() ? note.trim().slice(0, 2000) : null;
  const checksum = crypto.createHash("sha256").update(file.buffer).digest("hex");
  const existing = taskId
    ? await taskModel.withWritableTask(taskId, album.id, (db) => versionModel.findByChecksum(photo.id, checksum, taskId, db))
    : await versionModel.findByChecksum(photo.id, checksum);
  if (existing) return { version: existing, duplicate: true };

  let meta;
  let preview;
  let thumbnail;
  try {
    meta = await sharp(file.buffer).metadata();
    preview = await render(file.buffer, PREVIEW);
    thumbnail = await render(preview, THUMBNAIL);
  } catch {
    throw httpError(422, "UNREADABLE_IMAGE", "Không đọc được file ảnh đã chỉnh sửa");
  }
  const swaps = meta.orientation >= 5 && meta.orientation <= 8;

  const photographerId = album.photographer_id;
  const folderId = await drive.getAlbumSubfolderId(photographerId, album.drive_folder_id, VERSIONS_FOLDER_NAME);
  const base = (photo.stored_base_filename || photo.original_base_filename).replace(/[\\/]/g, "_");
  const stamp = checksum.slice(0, 8);
  const uploaded = [];
  try {
    const full = await drive.uploadJpeg(photographerId, folderId, { buffer: file.buffer, originalname: `${base}_edit_${stamp}.jpg` });
    uploaded.push(full);
    const previewFile = await drive.uploadJpeg(photographerId, folderId, { buffer: preview, originalname: `${base}_edit_${stamp}_preview.jpg` });
    uploaded.push(previewFile);
    const thumbFile = await drive.uploadJpeg(photographerId, folderId, { buffer: thumbnail, originalname: `${base}_edit_${stamp}_thumb.jpg` });
    uploaded.push(thumbFile);

    const result = await versionModel.createVersion({
      albumId: album.id,
      photoId: photo.id,
      driveFileId: full.id,
      previewDriveFileId: previewFile.id,
      thumbnailDriveFileId: thumbFile.id,
      filename: path.basename(file.originalname || `${base}.jpg`).slice(0, 255),
      sizeBytes: file.buffer.length,
      width: swaps ? meta.height : meta.width,
      height: swaps ? meta.width : meta.height,
      checksum,
      note: trimmedNote,
      taskId,
      uploadedBy,
      uploaderName,
      matchMethod,
    });
    // Request khác vừa nộp đúng file này: bản của mình thừa.
    if (result.duplicate) await cleanup(photographerId, uploaded);
    return result;
  } catch (error) {
    await cleanup(photographerId, uploaded);
    throw error;
  }
}

async function cleanup(photographerId, files) {
  for (const file of files) {
    if (!file?.id) continue;
    await drive.deleteFile(photographerId, file.id).catch((error) =>
      console.error("Không xoá được file phiên bản thừa trên Drive:", error.message)
    );
  }
}

/** File Drive cho 1 mức xem của phiên bản: thumb / preview / (không truyền) bản đầy đủ. */
function versionFileForSize(version, size) {
  if (size === "thumb") return version.thumbnail_drive_file_id ?? version.preview_drive_file_id ?? version.drive_file_id;
  if (size === "preview") return version.preview_drive_file_id ?? version.drive_file_id;
  return version.drive_file_id;
}

module.exports = { createVersionFromUpload, versionFileForSize, cleanup, MAX_VERSION_BYTES };
