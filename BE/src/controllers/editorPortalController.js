// Sprint 5 — cổng làm việc của editor hậu kỳ (link riêng /e/:token, không cần tài khoản):
// xem danh sách ảnh được giao + nhận xét của khách, tải file gốc (JPG/RAW/preview), nộp bản
// chỉnh sửa cho từng ảnh, báo "đã xong" để PTG duyệt.
const albumModel = require("../models/albumModel");
const photoModel = require("../models/photoModel");
const taskModel = require("../models/editTaskModel");
const versionModel = require("../models/photoVersionModel");
const { createVersionFromUpload, versionFileForSize } = require("../services/versionService");
const { streamFilesAsZip, zipEntryName, attachmentHeader } = require("../services/zipStreamService");
const { streamDriveFile } = require("./postProductionController");
const drive = require("../services/googleDriveService");
const { setImageResourcePolicy } = require("../utils/imageHeaders");

function httpError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

/** Công việc + album của token. writable: còn được nộp bản chỉnh sửa (chưa xong/huỷ). */
async function loadTask(req, { writable = false } = {}) {
  const task = await taskModel.findByToken(req.params.token);
  if (writable || !task || task.status === "cancelled") taskModel.assertWritableTask(task);
  const album = await albumModel.findPublicById(task.album_id);
  if (album?.status !== "active") throw httpError(404, "ALBUM_NOT_FOUND", "Album không còn hoạt động");
  return { task, album };
}

async function taskPhoto(task, album, photoId) {
  if (!(await taskModel.hasPhoto(task.id, photoId))) throw httpError(404, "PHOTO_NOT_IN_TASK", "Ảnh không thuộc công việc này");
  const photo = await photoModel.findByAlbumAndId(album.id, photoId);
  if (!photo) throw httpError(404, "PHOTO_NOT_IN_TASK", "Ảnh không thuộc công việc này");
  return photo;
}

async function getTask(req, res, next) {
  try {
    const { task, album } = await loadTask(req);
    res.json({
      task: {
        id: task.id,
        title: task.title,
        assignee_name: task.assignee_name,
        instructions: task.instructions,
        due_at: task.due_at,
        status: task.status,
      },
      album: { id: album.id, name: album.name },
      photos: await taskModel.listTaskPhotos(task.id),
    });
  } catch (error) {
    next(error);
  }
}

const SOURCE_COLUMN = { preview: "drive_file_id", jpg: "original_jpg_drive_file_id", raw: "raw_drive_file_id" };

/** GET /e/:token/photos/:photoId/source?kind=preview|jpg|raw — file gốc để chỉnh sửa. */
async function downloadSource(req, res, next) {
  setImageResourcePolicy(res);
  try {
    const { task, album } = await loadTask(req);
    const photo = await taskPhoto(task, album, req.params.photoId);
    const kind = req.query.kind ?? "preview";
    if (!SOURCE_COLUMN[kind]) throw httpError(400, "INVALID_INPUT", "kind phải là preview, jpg hoặc raw");
    const fileId = photo?.[SOURCE_COLUMN[kind]];
    if (!fileId) throw httpError(404, "FILE_NOT_AVAILABLE", "Album không lưu loại file gốc này");
    const stream = await drive.downloadFileStream(album.photographer_id, fileId);
    res.setHeader("Content-Type", kind === "raw" ? "application/octet-stream" : "image/jpeg");
    res.setHeader("Content-Disposition", attachmentHeader(zipEntryName({ ...photo, download_base_filename: photo.stored_base_filename }, kind)));
    stream.on("error", (err) => res.destroy(err));
    stream.pipe(res);
  } catch (error) {
    next(error);
  }
}

/** GET /e/:token/sources.zip?kind= — ZIP toàn bộ file gốc của công việc. */
async function downloadSourcesZip(req, res, next) {
  try {
    const { task, album } = await loadTask(req);
    const kind = req.query.kind ?? "preview";
    if (!SOURCE_COLUMN[kind]) throw httpError(400, "INVALID_INPUT", "kind phải là preview, jpg hoặc raw");
    const photoIds = (await taskModel.listTaskPhotos(task.id)).map((p) => p.id);
    const photos = await photoModel.listForZip(album.id, { kind, photoIds });
    if (photos.length === 0) throw httpError(404, "NO_FILES_FOR_ZIP", "Không có file gốc loại này");
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", attachmentHeader(`${task.title} - ${kind.toUpperCase()}.zip`));
    await streamFilesAsZip(
      res,
      album.photographer_id,
      photos.map((photo) => ({ driveFileId: photo.zip_drive_file_id, name: zipEntryName(photo, kind) }))
    );
  } catch (error) {
    if (res.headersSent) return res.destroy(error);
    next(error);
  }
}

async function authorizeVersionUpload(req, _res, next) {
  try {
    const { task, album } = await loadTask(req, { writable: true });
    await taskPhoto(task, album, req.params.photoId);
    next();
  } catch (error) {
    next(error);
  }
}

async function uploadVersion(req, res, next) {
  try {
    const { task, album } = await loadTask(req, { writable: true });
    const photo = await taskPhoto(task, album, req.params.photoId);
    const { version, duplicate } = await createVersionFromUpload({
      album,
      photo,
      file: req.file,
      uploadedBy: "editor",
      uploaderName: task.assignee_name,
      taskId: task.id,
      note: req.body?.note ?? null,
      matchMethod: req.body?.match_method || null,
    });
    res.status(duplicate ? 200 : 201).json({ version, duplicate });
  } catch (error) {
    next(error);
  }
}

async function viewVersion(req, res, next) {
  setImageResourcePolicy(res);
  try {
    const { task, album } = await loadTask(req);
    await taskPhoto(task, album, req.params.photoId);
    const version = await versionModel.findForAlbum(req.params.versionId, album.id);
    if (!version || version.task_id !== task.id || version.photo_id !== req.params.photoId) throw httpError(404, "VERSION_NOT_FOUND", "Không tìm thấy phiên bản");
    await streamDriveFile(res, album.photographer_id, versionFileForSize(version, req.query.size), { cacheControl: "private, no-store" });
  } catch (error) {
    next(error);
  }
}

/** POST /e/:token/submit — editor báo đã xong, chờ PTG duyệt. */
async function submitTask(req, res, next) {
  try {
    const { task, album } = await loadTask(req, { writable: true });
    await taskModel.withWritableTask(task.id, album.id, (db) => taskModel.setStatus(task.id, "review", db));
    res.json({ status: "review" });
  } catch (error) {
    next(error);
  }
}

module.exports = { getTask, downloadSource, downloadSourcesZip, authorizeVersionUpload, uploadVersion, viewVersion, submitTask };
