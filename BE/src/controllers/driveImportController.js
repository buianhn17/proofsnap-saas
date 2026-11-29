// Sprint 3 — Google Drive Import: PTG chọn ảnh có sẵn trên Drive của mình qua Google Picker
// (FE), BE tải từng file về, tạo preview + thumbnail theo preset nén của album rồi lưu như ảnh
// upload thường.
//
// Vì sao phải qua Picker: app chỉ xin scope drive.file (googleOAuth.js) — chỉ đọc được file do
// app tạo HOẶC file người dùng chủ động chọn trong Picker. Không xin quyền đọc toàn bộ Drive.
//
// Mỗi request import ĐÚNG 1 file (FE xếp hàng như upload thường, có retry) — tránh 1 request
// dài vài phút cho cả trăm ảnh, và mỗi ảnh lỗi/thử lại độc lập.
const sharp = require("sharp");
const path = require("node:path");
const pool = require("../config/db");
const albumModel = require("../models/albumModel");
const photoModel = require("../models/photoModel");
const drive = require("../services/googleDriveService");
const faceIndexQueue = require("../services/faceIndexQueue");

const SUPPORTED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/tiff"]);
const MAX_IMPORT_BYTES = 100 * 1024 * 1024;
const THUMBNAIL = { maxEdgePx: 480, quality: 80 };
const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{10,200}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POLICIES_WITH_JPG = new Set(["preview_jpg", "preview_jpg_raw"]);

function httpError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

/**
 * Giờ chụp từ imageMediaMetadata.time ("2024:05:01 14:03:22" — giờ địa phương của máy ảnh,
 * không có múi giờ). FE parse EXIF theo giờ địa phương của trình duyệt (exifMetadata.ts), nên
 * BE dùng đúng độ lệch múi giờ trình duyệt gửi lên để 2 đường nhập ảnh ra cùng 1 thời điểm.
 */
function parseDriveImageTime(value, tzOffsetMinutes) {
  const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(value ?? "").trim());
  if (!match) return null;
  const [y, mo, d, h, mi, s] = match.slice(1).map(Number);
  // getTimezoneOffset(): phút cần CỘNG vào giờ địa phương để ra UTC (UTC+7 -> -420).
  const utcMs = Date.UTC(y, mo - 1, d, h, mi, s) + tzOffsetMinutes * 60_000;
  return Number.isFinite(utcMs) ? new Date(utcMs).toISOString() : null;
}

function finiteOrNull(value, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function cameraFromMetadata(meta, capturedAt) {
  const m = meta.imageMediaMetadata ?? {};
  const text = (value, max = 120) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
  return {
    make: text(m.cameraMake),
    model: text(m.cameraModel),
    serial: null,
    lensModel: text(m.lens),
    focalLengthMm: finiteOrNull(m.focalLength, 0.1, 5000),
    fNumber: finiteOrNull(m.aperture, 0.5, 128),
    exposureTimeS: finiteOrNull(m.exposureTime, 0.000001, 3600),
    iso: Number.isInteger(m.isoSpeed) && m.isoSpeed > 0 ? m.isoSpeed : null,
    exifCapturedAt: capturedAt,
    timeOffsetSeconds: 0,
  };
}

async function loadCompressionPreset(presetId) {
  const result = await pool.query(
    "SELECT jpeg_quality, max_long_edge_px FROM compression_presets WHERE id = $1",
    [presetId]
  );
  return result.rows[0] ?? { jpeg_quality: 85, max_long_edge_px: 2560 };
}

async function renderJpeg(buffer, maxEdgePx, quality) {
  // rotate() không tham số: xoay theo EXIF Orientation rồi bỏ tag — ảnh lưu đúng chiều hiển thị.
  return sharp(buffer, { failOn: "error" })
    .rotate()
    .resize({ width: maxEdgePx, height: maxEdgePx, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
}

/** POST /api/albums/:albumId/photos/import-drive */
async function importFromDrive(req, res, next) {
  const photographerId = req.photographer.photographerId;
  const uploaded = [];
  try {
    const body = req.body || {};
    const driveFileId = typeof body.drive_file_id === "string" ? body.drive_file_id : "";
    if (!DRIVE_FILE_ID_PATTERN.test(driveFileId)) throw httpError(400, "INVALID_DRIVE_FILE_ID", "drive_file_id không hợp lệ");
    const clientUploadId = body.client_upload_id ? String(body.client_upload_id).toLowerCase() : null;
    if (clientUploadId && !UUID_PATTERN.test(clientUploadId)) {
      throw httpError(400, "INVALID_PHOTO", "client_upload_id không hợp lệ");
    }
    const tzOffsetMinutes = Number.isInteger(body.tz_offset_minutes)
      && Math.abs(body.tz_offset_minutes) <= 14 * 60 ? body.tz_offset_minutes : 0;

    const album = await albumModel.findByIdForPhotographer(req.params.albumId, photographerId);
    if (!album) throw httpError(404, "ALBUM_NOT_FOUND", "Không tìm thấy album");
    if (album.status !== "active" || album.is_locked) {
      throw httpError(400, "ALBUM_NOT_ACTIVE", "Album đã bị khóa hoặc lưu trữ");
    }

    // Thử lại sau khi mất mạng / import lại cùng file: trả ảnh đã có, không tạo bản thứ hai.
    if (clientUploadId) {
      const existing = await photoModel.findByClientUploadId(album.id, clientUploadId);
      if (existing) return res.status(200).json({ photo: existing });
    }
    const alreadyImported = await photoModel.findBySourceDriveFile(album.id, driveFileId);
    if (alreadyImported) return res.status(200).json({ photo: alreadyImported, duplicate: true });

    const meta = await drive.getFileMetadata(photographerId, driveFileId);
    if (meta.trashed) throw httpError(400, "DRIVE_FILE_TRASHED", `"${meta.name}" đang nằm trong thùng rác Drive`);
    if (!SUPPORTED_MIME_TYPES.has(meta.mimeType)) {
      throw httpError(
        415,
        "UNSUPPORTED_IMPORT_FORMAT",
        `"${meta.name}" không phải ảnh JPG/PNG/WebP/TIFF — RAW hãy tải về máy rồi upload để LensProof đọc preview nhúng`
      );
    }
    const sizeBytes = Number(meta.size ?? 0);
    if (sizeBytes > MAX_IMPORT_BYTES) throw httpError(413, "FILE_TOO_LARGE", `"${meta.name}" vượt quá 100 MB`);
    const checksum = /^[0-9a-f]{64}$/.test(meta.sha256Checksum ?? "") ? meta.sha256Checksum : null;
    if (checksum) {
      const duplicate = await photoModel.findByChecksum(album.id, checksum);
      if (duplicate) return res.status(200).json({ photo: duplicate, duplicate: true });
    }

    const source = await drive.downloadFileBuffer(photographerId, driveFileId);
    const preset = await loadCompressionPreset(album.compression_preset_id);
    let preview;
    let thumbnail;
    try {
      preview = await renderJpeg(source, preset.max_long_edge_px, preset.jpeg_quality);
      thumbnail = await renderJpeg(preview.data, THUMBNAIL.maxEdgePx, THUMBNAIL.quality);
    } catch {
      throw httpError(422, "UNREADABLE_IMAGE", `Không đọc được ảnh "${meta.name}" (file hỏng hoặc định dạng lạ)`);
    }

    const originalName = meta.name || `${driveFileId}.jpg`;
    const originalBaseFilename = path.basename(originalName, path.extname(originalName)).trim().slice(0, 255) || driveFileId;
    const storedBaseFilename = await photoModel.nextFreeStoredBaseFilename(pool, album.id, originalBaseFilename);
    const extension = path.extname(originalName).slice(1).toLowerCase() || "jpg";

    const previewFile = await drive.uploadJpeg(photographerId, album.drive_folder_id, {
      buffer: preview.data,
      originalname: `${storedBaseFilename}.jpg`,
    });
    uploaded.push(previewFile);
    const thumbnailFile = await drive
      .uploadThumbnailJpeg(photographerId, album.drive_folder_id, {
        buffer: thumbnail.data,
        originalname: `${storedBaseFilename}.jpg`,
        size: thumbnail.data.length,
      })
      .catch((error) => {
        console.error("Không upload được thumbnail ảnh import:", error.message);
        return null;
      });
    if (thumbnailFile) uploaded.push(thumbnailFile);

    const capturedAt = parseDriveImageTime(meta.imageMediaMetadata?.time, tzOffsetMinutes);
    // File nguồn đã nằm trên Drive của PTG: album lưu "JPG gốc" thì trỏ thẳng vào nó, không
    // nhân đôi dung lượng. (PTG xoá file nguồn trên Drive thì bản gốc không tải được nữa.)
    const keepsJpg = POLICIES_WITH_JPG.has(album.storage_policy) && meta.mimeType === "image/jpeg";
    const skipFaceIndex = album.is_minor_album === true;
    let photo;
    try {
      photo = await photoModel.createPhoto({
        albumId: album.id,
        driveFileId: previewFile.id,
        originalBaseFilename,
        storedBaseFilename,
        onStoredNameChange: async (name) => {
          await drive.renameFile(photographerId, previewFile.id, `${name}.jpg`);
          if (thumbnailFile) await drive.renameFile(photographerId, thumbnailFile.id, `${name}.jpg`);
        },
        width: preview.info.width,
        height: preview.info.height,
        fileSizeBytes: preview.data.length,
        capturedAt,
        sharpnessScore: null,
        eyeStatus: null,
        cullingFlag: null,
        clientUploadId,
        faceIndexStatus: skipFaceIndex ? "skipped" : "pending",
        thumbnailDriveFileId: thumbnailFile?.id ?? null,
        original: {
          filename: originalName.slice(0, 255),
          format: extension === "jpeg" ? "jpg" : extension,
          sizeBytes: sizeBytes || null,
          checksum,
          sourceKind: "jpeg",
        },
        camera: cameraFromMetadata(meta, capturedAt),
        importSource: "drive_import",
        sourceDriveFileId: driveFileId,
        originalJpgDriveFileId: keepsJpg ? driveFileId : null,
        originalJpgSizeBytes: keepsJpg ? sizeBytes || null : null,
      });
    } catch (insertError) {
      // 2 request import cùng file chạy chồng nhau: request kia đã tạo ảnh — xoá file thừa.
      if (insertError.code !== "23505") throw insertError;
      const existing =
        (clientUploadId && (await photoModel.findByClientUploadId(album.id, clientUploadId))) ||
        (await photoModel.findBySourceDriveFile(album.id, driveFileId)) ||
        (checksum && (await photoModel.findByChecksum(album.id, checksum)));
      if (!existing) throw insertError;
      await cleanup(photographerId, uploaded);
      return res.status(200).json({ photo: existing, duplicate: true });
    }
    uploaded.length = 0;

    if (!skipFaceIndex) {
      faceIndexQueue.enqueueFaceIndex({
        photoId: photo.id,
        photographerId,
        driveFileId: photo.drive_file_id,
        imageBuffer: preview.data,
      });
    }
    res.status(201).json({ photo });
  } catch (error) {
    await cleanup(photographerId, uploaded);
    next(error);
  }
}

async function cleanup(photographerId, files) {
  for (const file of files) {
    if (!file?.id) continue;
    await drive.deleteFile(photographerId, file.id).catch((error) =>
      console.error("Không thể rollback file import trên Drive:", error.message)
    );
  }
}

module.exports = { importFromDrive, parseDriveImageTime };
