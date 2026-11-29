// Sprint 3 — upload RESUMABLE file gốc (JPG / RAW) lên Google Drive theo storage_policy của
// album. Trình duyệt gửi từng chunk (8 MiB) qua BE; BE chuyển tiếp vào phiên resumable của
// Drive. Rớt mạng hay tải lại trang: GET phiên -> Drive cho biết đã nhận tới byte nào -> gửi
// tiếp từ đó. Credential Google không bao giờ rời server.
const path = require("node:path");
const albumModel = require("../models/albumModel");
const photoModel = require("../models/photoModel");
const sessionModel = require("../models/uploadSessionModel");
const drive = require("../services/googleDriveService");
const { classifyDriveError } = require("../utils/driveErrors");
const { isJpeg, looksLikeRaw } = require("../utils/fileSignatures");

/** Drive yêu cầu mọi chunk trừ chunk cuối là bội số 256 KiB. */
const CHUNK_ALIGNMENT = 256 * 1024;
const RECOMMENDED_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const MAX_ORIGINAL_BYTES = 4 * 1024 * 1024 * 1024;

const RAW_FORMATS = new Set([
  "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "raf", "rw2", "orf",
  "pef", "dng", "3fr", "iiq", "mos", "kdc", "dcr", "mrw", "x3f", "raw", "srw",
]);
const KINDS = { jpg: "original_jpg", raw: "raw" };
const POLICY_ALLOWS = {
  preview_only: new Set(),
  preview_jpg: new Set(["original_jpg"]),
  preview_raw: new Set(["raw"]),
  preview_jpg_raw: new Set(["original_jpg", "raw"]),
};

function httpError(statusCode, code, message, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function serialize(session) {
  return {
    id: session.id,
    photo_id: session.photo_id,
    kind: session.kind === "raw" ? "raw" : "jpg",
    filename: session.filename,
    total_bytes: Number(session.total_bytes),
    received_bytes: Number(session.received_bytes),
    status: session.status,
    drive_file_id: session.drive_file_id,
    chunk_bytes: RECOMMENDED_CHUNK_BYTES,
    chunk_alignment: CHUNK_ALIGNMENT,
    expires_at: session.expires_at,
  };
}

async function finalize(session, file) {
  const current = await sessionModel.finalize(session.id, file);
  if (!current) throw httpError(404, "UPLOAD_SESSION_NOT_FOUND", "Không tìm thấy phiên upload");
  return current;
}

async function reloadSession(session) {
  const current = await sessionModel.findForPhotographer(session.id, session.photographer_id);
  if (!current) throw httpError(404, "UPLOAD_SESSION_NOT_FOUND", "Không tìm thấy phiên upload");
  return current;
}

/** Hỏi Drive phiên đã nhận bao nhiêu byte, đồng bộ vào DB. Phiên hết hạn -> aborted. */
async function refreshFromDrive(session) {
  try {
    const status = await drive.queryResumableStatus(session.drive_session_uri, Number(session.total_bytes));
    if (status.done) return finalize(session, status.file);
    return (await sessionModel.setReceived(session.id, status.receivedBytes)) ?? await reloadSession(session);
  } catch (error) {
    const info = classifyDriveError(error);
    if (info?.code === "DRIVE_NOT_FOUND" || error.driveStatus === 410) {
      return (await sessionModel.markAborted(session.id)) ?? await reloadSession(session);
    }
    throw error;
  }
}

async function loadOwnedSession(req) {
  const session = await sessionModel.findForPhotographer(req.params.sessionId, req.photographer.photographerId);
  if (!session) throw httpError(404, "UPLOAD_SESSION_NOT_FOUND", "Không tìm thấy phiên upload");
  return session;
}

/** POST /api/albums/:albumId/photos/:photoId/originals — tạo (hoặc lấy lại) phiên upload file gốc. */
async function createOriginalSession(req, res, next) {
  try {
    const photographerId = req.photographer.photographerId;
    const album = await albumModel.findByIdForPhotographer(req.params.albumId, photographerId);
    if (!album) throw httpError(404, "ALBUM_NOT_FOUND", "Không tìm thấy album");
    if (album.status !== "active" || album.is_locked) {
      throw httpError(400, "ALBUM_NOT_ACTIVE", "Album đã bị khóa hoặc lưu trữ");
    }
    const photo = await photoModel.findByAlbumAndId(album.id, req.params.photoId);
    if (!photo) throw httpError(404, "PHOTO_NOT_FOUND", "Không tìm thấy ảnh");

    const body = req.body || {};
    const kind = KINDS[body.kind];
    if (!kind) throw httpError(400, "INVALID_ORIGINAL_KIND", "kind phải là jpg hoặc raw");
    if (!POLICY_ALLOWS[album.storage_policy]?.has(kind)) {
      throw httpError(409, "STORAGE_POLICY_DISALLOWS", "Chính sách lưu trữ của album không lưu loại file gốc này");
    }
    const filename = typeof body.filename === "string" ? body.filename.trim() : "";
    const extension = path.extname(filename).slice(1).toLowerCase();
    const validExtension = kind === "raw" ? RAW_FORMATS.has(extension) : ["jpg", "jpeg"].includes(extension);
    if (!filename || filename.length > 255 || !validExtension) {
      throw httpError(400, "INVALID_ORIGINAL_FILENAME", "Tên file gốc không hợp lệ với loại file đã chọn");
    }
    const sizeBytes = Number(body.size_bytes);
    if (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MAX_ORIGINAL_BYTES) {
      throw httpError(400, "INVALID_ORIGINAL_SIZE", "size_bytes không hợp lệ (tối đa 4 GB)");
    }

    const completedFileId = (row) => kind === "raw" ? row.raw_drive_file_id : row.original_jpg_drive_file_id;
    const respondCompleted = (fileId) => res.status(200).json({
      session: { id: null, photo_id: photo.id, kind: body.kind, status: "completed", drive_file_id: fileId,
        total_bytes: sizeBytes, received_bytes: sizeBytes },
    });
    if (completedFileId(photo)) return respondCompleted(completedFileId(photo));

    // Trình duyệt tải lại trang / thử lại: tiếp tục đúng phiên đang chạy nếu vẫn khớp file.
    const active = await sessionModel.findActive(photo.id, kind);
    if (active) {
      const sameFile = Number(active.total_bytes) === sizeBytes && active.filename === filename;
      if (sameFile && new Date(active.expires_at) > new Date()) {
        const refreshed = await refreshFromDrive(active);
        if (refreshed.status !== "aborted") return res.status(200).json({ session: serialize(refreshed) });
      } else {
        const aborted = await sessionModel.markAborted(active.id);
        if (aborted) {
          await drive.abortResumableSession(active.drive_session_uri);
        } else {
          const current = await reloadSession(active);
          if (current.status === "completed") return res.status(200).json({ session: serialize(current) });
        }
      }
    }

    const folderId = await drive.getAlbumSubfolderId(photographerId, album.drive_folder_id, drive.ORIGINALS_FOLDER_NAME);
    const baseName = photo.stored_base_filename || photo.original_base_filename;
    const driveName = `${baseName}.${kind === "raw" ? extension : "jpg"}`;
    const mimeType = kind === "raw" ? "application/octet-stream" : "image/jpeg";
    const sessionUri = await drive.createResumableSession(photographerId, {
      folderId,
      name: driveName,
      mimeType,
      sizeBytes,
    });
    let session;
    let discarded = false;
    try {
      session = await sessionModel.create({
        photographerId,
        albumId: album.id,
        photoId: photo.id,
        kind,
        filename,
        mimeType,
        totalBytes: sizeBytes,
        driveSessionUri: sessionUri,
      });
    } catch (error) {
      // 2 request tạo phiên chồng nhau: dùng phiên request kia vừa tạo.
      await drive.abortResumableSession(sessionUri);
      discarded = true;
      if (error.code !== "23505" || error.constraint !== "idx_upload_sessions_active") throw error;
      session = await sessionModel.findActive(photo.id, kind);
      if (session && (Number(session.total_bytes) !== sizeBytes || session.filename !== filename)) {
        throw httpError(409, "UPLOAD_SESSION_CONFLICT", "Một file khác đang được upload cho ảnh này");
      }
    }
    if (!session) {
      if (!discarded) await drive.abortResumableSession(sessionUri);
      const currentPhoto = await photoModel.findByAlbumAndId(album.id, photo.id);
      if (!currentPhoto) throw httpError(404, "PHOTO_NOT_FOUND", "Không tìm thấy ảnh");
      const fileId = completedFileId(currentPhoto);
      if (fileId) return respondCompleted(fileId);
      throw httpError(409, "UPLOAD_SESSION_CONFLICT", "Phiên upload đã thay đổi — thử lại");
    }
    res.status(201).json({ session: serialize(session) });
  } catch (error) {
    next(error);
  }
}

/** GET /api/upload-sessions/:sessionId — trạng thái phiên (đã nhận bao nhiêu byte). */
async function getSession(req, res, next) {
  try {
    let session = await loadOwnedSession(req);
    if (session.status === "active") session = await refreshFromDrive(session);
    res.json({ session: serialize(session) });
  } catch (error) {
    next(error);
  }
}

function parseContentRange(header) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header ?? "");
  if (!match) return null;
  const [start, end, total] = match.slice(1).map(Number);
  return start <= end && end < total ? { start, end, total } : null;
}

/** PUT /api/upload-sessions/:sessionId — 1 chunk, header Content-Range: bytes START-END/TOTAL. */
async function putChunk(req, res, next) {
  try {
    let session = await loadOwnedSession(req);
    if (session.status === "completed") return res.json({ session: serialize(session) });
    if (session.status !== "active") {
      throw httpError(410, "UPLOAD_SESSION_EXPIRED", "Phiên upload đã hết hạn hoặc bị huỷ — tạo phiên mới");
    }

    const range = parseContentRange(req.get("content-range"));
    const chunk = Buffer.isBuffer(req.body) ? req.body : null;
    const totalBytes = Number(session.total_bytes);
    if (!range || !chunk || range.total !== totalBytes || chunk.length !== range.end - range.start + 1) {
      throw httpError(400, "INVALID_CONTENT_RANGE", "Content-Range không khớp với chunk hoặc kích thước file");
    }
    const isLast = range.end + 1 === totalBytes;
    if (chunk.length > MAX_CHUNK_BYTES || (!isLast && chunk.length % CHUNK_ALIGNMENT !== 0)) {
      throw httpError(400, "INVALID_CHUNK_SIZE", "Chunk phải là bội số 256 KiB (trừ chunk cuối), tối đa 32 MiB");
    }
    // Security sprint — chunk đầu: kiểm tra chữ ký file thật (không tin đuôi file client gửi).
    if (range.start === 0) {
      const extension = path.extname(session.filename).slice(1).toLowerCase();
      const valid = session.kind === "raw" ? looksLikeRaw(chunk, extension) : isJpeg(chunk);
      if (!valid) {
        if (await sessionModel.markAborted(session.id)) {
          await drive.abortResumableSession(session.drive_session_uri);
        }
        throw httpError(415, "FILE_SIGNATURE_MISMATCH", "Nội dung file không khớp định dạng " + extension.toUpperCase());
      }
    }
    if (range.start !== Number(session.received_bytes)) {
      // Lệch vị trí (chunk trước đã tới Drive nhưng trình duyệt không nhận được phản hồi...):
      // hỏi lại Drive rồi báo trình duyệt gửi tiếp từ đúng byte.
      session = await refreshFromDrive(session);
      return res.status(409).json({
        error: "UPLOAD_OFFSET_MISMATCH",
        message: "Vị trí chunk không khớp — gửi tiếp từ received_bytes",
        session: serialize(session),
      });
    }

    let result;
    try {
      result = await drive.putResumableChunk(session.drive_session_uri, chunk, range.start, totalBytes);
    } catch (error) {
      const info = classifyDriveError(error);
      if (info?.code === "DRIVE_NOT_FOUND" || error.driveStatus === 410) {
        if (!(await sessionModel.markAborted(session.id))) {
          const current = await reloadSession(session);
          if (current.status === "completed") return res.json({ session: serialize(current) });
        }
        throw httpError(410, "UPLOAD_SESSION_EXPIRED", "Phiên upload trên Drive đã hết hạn — tạo phiên mới");
      }
      throw error;
    }
    session = result.done
      ? await finalize(session, result.file)
      : (await sessionModel.setReceived(session.id, result.receivedBytes)) ?? await reloadSession(session);
    res.json({ session: serialize(session) });
  } catch (error) {
    next(error);
  }
}

/** DELETE /api/upload-sessions/:sessionId — huỷ phiên (PTG bỏ ảnh khỏi hàng đợi). */
async function abortSession(req, res, next) {
  try {
    const session = await loadOwnedSession(req);
    if (session.status === "active" && await sessionModel.markAborted(session.id)) {
      await drive.abortResumableSession(session.drive_session_uri);
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}

module.exports = {
  createOriginalSession,
  getSession,
  putChunk,
  abortSession,
  CHUNK_ALIGNMENT,
  RECOMMENDED_CHUNK_BYTES,
  MAX_CHUNK_BYTES,
};
