// Sprint 5 — Post-production phía PTG: phiên bản ảnh (nộp, xem, xoá), giao việc cho editor,
// bàn giao ảnh hoàn thiện + lịch sử.
const albumModel = require("../models/albumModel");
const photoModel = require("../models/photoModel");
const clientModel = require("../models/clientModel");
const versionModel = require("../models/photoVersionModel");
const taskModel = require("../models/editTaskModel");
const deliveryModel = require("../models/deliveryModel");
const drive = require("../services/googleDriveService");
const { createVersionFromUpload, versionFileForSize, cleanup } = require("../services/versionService");
const { setImageResourcePolicy } = require("../utils/imageHeaders");

const TASK_STATUSES = ["todo", "in_progress", "review", "done", "cancelled"];

function httpError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

async function ownedAlbum(req) {
  const album = await albumModel.findByIdForPhotographer(req.params.albumId, req.photographer.photographerId);
  if (!album) throw httpError(404, "ALBUM_NOT_FOUND", "Không tìm thấy album");
  return album;
}

async function albumPhoto(album, photoId) {
  const photo = await photoModel.findByAlbumAndId(album.id, photoId);
  if (!photo) throw httpError(404, "PHOTO_NOT_FOUND", "Không tìm thấy ảnh");
  return photo;
}

function text(value, field, max, { required = false } = {}) {
  if (value === undefined) {
    if (required) throw httpError(400, "INVALID_INPUT", `Thiếu ${field}`);
    return undefined;
  }
  if (value === null || value === "") {
    if (required) throw httpError(400, "INVALID_INPUT", `Thiếu ${field}`);
    return null;
  }
  if (typeof value !== "string" || value.trim().length > max) throw httpError(400, "INVALID_INPUT", `${field} không hợp lệ`);
  return value.trim();
}

function optionalDate(value, field) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw httpError(400, "INVALID_INPUT", `${field} không hợp lệ`);
  return new Date(time).toISOString();
}

/** Dùng chung cho PTG + editor: stream 1 file Drive của phiên bản (không watermark). */
async function streamDriveFile(res, photographerId, fileId, { filename, cacheControl = "private, max-age=3600" } = {}) {
  const stream = await drive.downloadFileStream(photographerId, fileId);
  res.setHeader("Content-Type", "image/jpeg");
  res.setHeader("Cache-Control", cacheControl);
  if (filename) res.setHeader("Content-Disposition", `inline; filename="${filename.replace(/[^\w .()-]/g, "_")}"`);
  stream.on("error", (err) => res.destroy(err));
  stream.pipe(res);
}

// --- Phiên bản ---

async function listVersions(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    res.json({ versions: await versionModel.listForAlbum(album.id) });
  } catch (error) {
    next(error);
  }
}

async function uploadVersion(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const photo = await albumPhoto(album, req.params.photoId);
    const { version, duplicate } = await createVersionFromUpload({
      album,
      photo,
      file: req.file,
      uploadedBy: "photographer",
      uploaderName: "Nhiếp ảnh gia",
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
    const album = await ownedAlbum(req);
    const version = await versionModel.findForAlbum(req.params.versionId, album.id);
    if (!version || version.photo_id !== req.params.photoId) throw httpError(404, "VERSION_NOT_FOUND", "Không tìm thấy phiên bản");
    await streamDriveFile(res, album.photographer_id, versionFileForSize(version, req.query.size));
  } catch (error) {
    next(error);
  }
}

async function listVersionReviews(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const version = await versionModel.findForAlbum(req.params.versionId, album.id);
    if (!version) throw httpError(404, "VERSION_NOT_FOUND", "Không tìm thấy phiên bản");
    res.json({ reviews: await versionModel.listReviews(version.id) });
  } catch (error) {
    next(error);
  }
}

async function removeVersion(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const removed = await versionModel.removeVersion(req.params.versionId, album.id);
    if (!removed) throw httpError(404, "VERSION_NOT_FOUND", "Không tìm thấy phiên bản");
    await cleanup(album.photographer_id, [
      { id: removed.drive_file_id },
      { id: removed.preview_drive_file_id },
      { id: removed.thumbnail_drive_file_id },
    ]);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}

// --- Giao việc hậu kỳ ---

async function resolveTaskPhotoIds(album, body) {
  if (Array.isArray(body.photo_ids)) {
    if (body.photo_ids.length === 0 || body.photo_ids.length > 5000) {
      throw httpError(400, "INVALID_INPUT", "Cần chọn từ 1 đến 5000 ảnh");
    }
    return body.photo_ids.filter((id) => typeof id === "string");
  }
  // Mặc định: mọi ảnh khách đã chọn — đúng luồng proofing -> hậu kỳ.
  const scope = body.photo_scope ?? "selected";
  if (scope === "all") return (await photoModel.listByAlbumId(album.id)).map((p) => p.id);
  if (scope === "selected") {
    const selections = await clientModel.listSelectionsForAlbum(album.id);
    return [...new Set(selections.map((s) => s.photo_id))];
  }
  throw httpError(400, "INVALID_INPUT", "photo_scope phải là selected hoặc all");
}

async function listTasks(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    res.json({ tasks: await taskModel.listForAlbum(album.id) });
  } catch (error) {
    next(error);
  }
}

async function createTask(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const body = req.body || {};
    const photoIds = await resolveTaskPhotoIds(album, body);
    if (photoIds.length === 0) throw httpError(400, "NO_PHOTOS_FOR_TASK", "Chưa có ảnh nào để giao (khách chưa chọn ảnh?)");
    const task = await taskModel.createTask({
      albumId: album.id,
      title: text(body.title, "title", 160, { required: true }),
      assigneeName: text(body.assignee_name, "assignee_name", 120, { required: true }),
      assigneeContact: text(body.assignee_contact, "assignee_contact", 160) ?? null,
      instructions: text(body.instructions, "instructions", 4000) ?? null,
      dueAt: optionalDate(body.due_at, "due_at") ?? null,
      photoIds,
    });
    const [withCounts] = (await taskModel.listForAlbum(album.id)).filter((t) => t.id === task.id);
    res.status(201).json({ task: { ...withCounts, token: task.token } });
  } catch (error) {
    next(error);
  }
}

async function updateTask(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const body = req.body || {};
    if (body.status !== undefined && !TASK_STATUSES.includes(body.status)) {
      throw httpError(400, "INVALID_INPUT", "status không hợp lệ");
    }
    const task = await taskModel.updateTask(req.params.taskId, album.id, {
      title: text(body.title, "title", 160),
      assigneeName: text(body.assignee_name, "assignee_name", 120),
      assigneeContact: text(body.assignee_contact, "assignee_contact", 160),
      instructions: text(body.instructions, "instructions", 4000),
      dueAt: optionalDate(body.due_at, "due_at"),
      status: body.status,
    });
    if (!task) throw httpError(404, "TASK_NOT_FOUND", "Không tìm thấy công việc");
    res.json({ task });
  } catch (error) {
    next(error);
  }
}

async function removeTask(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    if (!(await taskModel.removeTask(req.params.taskId, album.id))) {
      throw httpError(404, "TASK_NOT_FOUND", "Không tìm thấy công việc");
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}

async function listTaskPhotos(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const task = await taskModel.findByIdForAlbum(req.params.taskId, album.id);
    if (!task) throw httpError(404, "TASK_NOT_FOUND", "Không tìm thấy công việc");
    res.json({ task, photos: await taskModel.listTaskPhotos(task.id) });
  } catch (error) {
    next(error);
  }
}

// --- Bàn giao ---

async function listDeliveries(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    res.json(await deliveryModel.listForAlbum(album.id));
  } catch (error) {
    next(error);
  }
}

async function createDelivery(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const body = req.body || {};
    const policy = body.policy ?? "approved";
    if (!["approved", "latest"].includes(policy)) throw httpError(400, "INVALID_INPUT", "policy phải là approved hoặc latest");
    const photoIds = Array.isArray(body.photo_ids) ? body.photo_ids.filter((id) => typeof id === "string") : null;
    const delivery = await deliveryModel.createDelivery({
      albumId: album.id,
      title: text(body.title, "title", 160) || `Bàn giao ${new Date().toLocaleDateString("vi-VN")}`,
      note: text(body.note, "note", 2000) ?? null,
      photoIds,
      policy,
      unlockDownloads: body.unlock_downloads !== false,
    });
    res.status(201).json({ delivery });
  } catch (error) {
    next(error);
  }
}

async function listDeliveryItems(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    res.json({ items: await deliveryModel.listItems(req.params.deliveryId, album.id) });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  listVersions,
  uploadVersion,
  viewVersion,
  listVersionReviews,
  removeVersion,
  listTasks,
  createTask,
  updateTask,
  removeTask,
  listTaskPhotos,
  listDeliveries,
  createDelivery,
  listDeliveryItems,
  streamDriveFile,
};
