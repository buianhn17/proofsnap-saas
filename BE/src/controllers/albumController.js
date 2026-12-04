const path = require("node:path");
const { open } = require("node:fs/promises");
const bcrypt = require("bcryptjs");
const albumModel = require("../models/albumModel");
const { ALBUM_TYPES, sanitizePermissionOverrides } = require("../services/clientPermissions");
const photoModel = require("../models/photoModel");
const { requeueAlbumFaceIndex } = require("../services/faceIndexQueue");
const {
  createAlbumFolder,
  deleteFolder,
  uploadZipFile,
  deleteFile,
} = require("../services/googleDriveService");

const ALLOWED_UPDATE_FIELDS = new Set([
  "name",
  "pin_enabled",
  "max_selectable_photos",
  "selection_deadline",
  "watermark_enabled",
  "compression_preset_id",
  "is_minor_album",
  "is_locked",
  "status",
  // Bước 4.2 — "mở khóa tải" ZIP cho khách. zip_drive_file_id KHÔNG nằm trong whitelist này
  // (chỉ set được qua uploadZip() bên dưới, phải đi kèm 1 file .zip thật upload lên Drive).
  "download_zip_unlocked",
  "cover_photo_id",
  "storage_policy",
  // Sprint 4 — loại album, quyền khách, chọn cá nhân/nhóm, lời chào.
  "album_type",
  "client_permissions",
  "selection_mode",
  "welcome_message",
]);

function badAlbumField(message, code) {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = code;
  return error;
}

function validateAlbumType(value) {
  if (!ALBUM_TYPES.includes(value)) throw badAlbumField("album_type phải là proofing, delivery hoặc event", "INVALID_ALBUM_TYPE");
  return value;
}

function validateSelectionMode(value) {
  if (!["individual", "group"].includes(value)) {
    throw badAlbumField("selection_mode phải là individual hoặc group", "INVALID_SELECTION_MODE");
  }
  return value;
}

function validateWelcomeMessage(value) {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > 1000) {
    throw badAlbumField("Lời chào tối đa 1000 ký tự", "INVALID_WELCOME_MESSAGE");
  }
  return value.trim() || null;
}

// Sprint 3 — chính sách lưu trữ: preview + thumbnail luôn lưu; thêm file gốc JPG và/hoặc RAW.
const STORAGE_POLICIES = new Set(["preview_only", "preview_jpg", "preview_raw", "preview_jpg_raw"]);

function validateStoragePolicy(value) {
  if (!STORAGE_POLICIES.has(value)) {
    const error = new Error("storage_policy phải là preview_only, preview_jpg, preview_raw hoặc preview_jpg_raw");
    error.statusCode = 400;
    error.code = "INVALID_STORAGE_POLICY";
    throw error;
  }
  return value;
}

function getPhotographerId(req) {
  return req.photographer.photographerId;
}

function validateName(name) {
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 160) {
    const error = new Error("Tên album phải từ 1 đến 160 ký tự");
    error.statusCode = 400;
    error.code = "INVALID_ALBUM_NAME";
    throw error;
  }
  return name.trim();
}

function validateOptionalInteger(value, fieldName) {
  if (value === null || value === undefined) return value;
  if (!Number.isInteger(value) || value < 1) {
    const error = new Error(`${fieldName} phải là số nguyên dương hoặc null`);
    error.statusCode = 400;
    error.code = "INVALID_ALBUM_VALUE";
    throw error;
  }
  return value;
}

function validateDeadline(value) {
  if (value === null || value === undefined) return value;
  if (Number.isNaN(Date.parse(value))) {
    const error = new Error("selection_deadline phải là ngày ISO hợp lệ hoặc null");
    error.statusCode = 400;
    error.code = "INVALID_SELECTION_DEADLINE";
    throw error;
  }
  return new Date(value).toISOString();
}

// Hạn chót nằm trong quá khứ sẽ khoá album ngay khi tạo — gần như chắc chắn là nhập nhầm
// (VD chọn nhầm năm). Muốn đóng album sớm thì dùng công tắc "Khoá album".
function assertFutureDeadline(iso) {
  if (iso && Date.parse(iso) <= Date.now()) {
    const error = new Error("Hạn chót chọn ảnh phải ở thời điểm trong tương lai");
    error.statusCode = 400;
    error.code = "DEADLINE_IN_PAST";
    throw error;
  }
}

function validatePreset(value) {
  if (!Number.isInteger(value) || value < 1 || value > 4) {
    const error = new Error("compression_preset_id phải là một trong các giá trị 1, 2, 3, 4");
    error.statusCode = 400;
    error.code = "INVALID_COMPRESSION_PRESET";
    throw error;
  }
  return value;
}

function validateBoolean(value, fieldName) {
  if (typeof value !== "boolean") {
    const error = new Error(`${fieldName} phải là boolean`);
    error.statusCode = 400;
    error.code = "INVALID_ALBUM_VALUE";
    throw error;
  }
  return value;
}

async function list(req, res, next) {
  try {
    const albums = await albumModel.listByPhotographerId(getPhotographerId(req));
    res.json({ albums });
  } catch (error) {
    next(error);
  }
}

async function getOne(req, res, next) {
  try {
    const album = await albumModel.findByIdForPhotographer(
      req.params.albumId,
      getPhotographerId(req)
    );
    if (!album) {
      return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    }
    res.json({ album });
  } catch (error) {
    next(error);
  }
}

async function create(req, res, next) {
  let driveFolder;
  try {
    const body = req.body || {};
    const pinEnabled = body.pin_enabled !== false;
    if (pinEnabled && (typeof body.pin !== "string" || !/^\d{4,12}$/.test(body.pin))) {
      const error = new Error("PIN phải là chuỗi số từ 4 đến 12 ký tự");
      error.statusCode = 400;
      error.code = "INVALID_ALBUM_PIN";
      throw error;
    }

    const name = validateName(body.name);
    const compressionPresetId = body.compression_preset_id ?? 2;
    validatePreset(compressionPresetId);
    const maxSelectablePhotos = validateOptionalInteger(
      body.max_selectable_photos,
      "max_selectable_photos"
    );
    const selectionDeadline = validateDeadline(body.selection_deadline);
    assertFutureDeadline(selectionDeadline);
    const watermarkEnabled = body.watermark_enabled !== false;
    const isMinorAlbum = body.is_minor_album === true;
    const storagePolicy = validateStoragePolicy(body.storage_policy ?? "preview_only");
    const albumType = validateAlbumType(body.album_type ?? "proofing");
    const clientPermissions = sanitizePermissionOverrides(body.client_permissions);
    const selectionMode = validateSelectionMode(body.selection_mode ?? "individual");
    const welcomeMessage = validateWelcomeMessage(body.welcome_message ?? null);
    const photographerId = getPhotographerId(req);

    driveFolder = await createAlbumFolder(photographerId, name);
    const album = await albumModel.createAlbum({
      photographerId,
      name,
      driveFolderId: driveFolder.id,
      pinEnabled,
      pinHash: pinEnabled ? await bcrypt.hash(body.pin, 12) : null,
      maxSelectablePhotos,
      selectionDeadline,
      watermarkEnabled,
      compressionPresetId,
      isMinorAlbum,
      storagePolicy,
      albumType,
      clientPermissions,
      selectionMode,
      welcomeMessage,
    });

    res.status(201).json({ album });
  } catch (error) {
    if (driveFolder?.id) {
      try {
        await deleteFolder(getPhotographerId(req), driveFolder.id);
      } catch (cleanupError) {
        console.error("Không thể rollback folder album trên Drive:", cleanupError.message);
      }
    }
    next(error);
  }
}

async function update(req, res, next) {
  try {
    const photographerId = getPhotographerId(req);
    const current = await albumModel.findByIdForPhotographer(req.params.albumId, photographerId);
    if (!current) {
      return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    }

    const body = req.body || {};
    const fields = {};
    for (const [key, value] of Object.entries(body)) {
      if (!ALLOWED_UPDATE_FIELDS.has(key)) continue;
      fields[key] = value;
    }

    if (fields.name !== undefined) fields.name = validateName(fields.name);
    if (fields.pin_enabled !== undefined) {
      validateBoolean(fields.pin_enabled, "pin_enabled");
      if (!fields.pin_enabled) fields.pin_hash = null;
    }
    if (body.pin !== undefined) {
      if (typeof body.pin !== "string" || !/^\d{4,12}$/.test(body.pin)) {
        const error = new Error("PIN phải là chuỗi số từ 4 đến 12 ký tự");
        error.statusCode = 400;
        error.code = "INVALID_ALBUM_PIN";
        throw error;
      }
      fields.pin_enabled = true;
      fields.pin_hash = await bcrypt.hash(body.pin, 12);
    }
    if (fields.pin_enabled === true && !fields.pin_hash && !current.pin_enabled) {
      const error = new Error("Cần cung cấp PIN khi bật bảo vệ album");
      error.statusCode = 400;
      error.code = "ALBUM_PIN_REQUIRED";
      throw error;
    }
    if (fields.max_selectable_photos !== undefined) {
      fields.max_selectable_photos = validateOptionalInteger(
        fields.max_selectable_photos,
        "max_selectable_photos"
      );
    }
    if (fields.selection_deadline !== undefined) {
      fields.selection_deadline = validateDeadline(fields.selection_deadline);
      // Chỉ kiểm tra khi PTG ĐỔI hạn chót — form sửa album luôn gửi lại hạn cũ (có thể đã qua).
      const currentIso = current.selection_deadline ? new Date(current.selection_deadline).toISOString() : null;
      if (fields.selection_deadline !== currentIso) assertFutureDeadline(fields.selection_deadline);
    }
    if (fields.compression_preset_id !== undefined) {
      fields.compression_preset_id = validatePreset(fields.compression_preset_id);
    }
    if (fields.storage_policy !== undefined) {
      fields.storage_policy = validateStoragePolicy(fields.storage_policy);
    }
    if (fields.album_type !== undefined) fields.album_type = validateAlbumType(fields.album_type);
    if (fields.client_permissions !== undefined) {
      fields.client_permissions = JSON.stringify(sanitizePermissionOverrides(fields.client_permissions));
    }
    if (fields.selection_mode !== undefined) fields.selection_mode = validateSelectionMode(fields.selection_mode);
    if (fields.welcome_message !== undefined) fields.welcome_message = validateWelcomeMessage(fields.welcome_message);
    for (const key of ["watermark_enabled", "is_minor_album", "is_locked", "download_zip_unlocked"]) {
      if (fields[key] !== undefined) validateBoolean(fields[key], key);
    }
    if (fields.status !== undefined && !["active", "archived"].includes(fields.status)) {
      const error = new Error("status chỉ được là active hoặc archived");
      error.statusCode = 400;
      error.code = "INVALID_ALBUM_STATUS";
      throw error;
    }
    if (fields.cover_photo_id !== undefined && fields.cover_photo_id !== null) {
      const photo = await photoModel.findByAlbumAndId(current.id, fields.cover_photo_id);
      if (!photo) {
        const error = new Error("Ảnh được chọn làm đại diện không thuộc album này");
        error.statusCode = 400;
        error.code = "INVALID_COVER_PHOTO";
        throw error;
      }
    }
    delete fields.pin;

    const album = await albumModel.updateAlbum(req.params.albumId, photographerId, fields);

    // L7 — đổi cờ "album có người dưới 18 tuổi": bật thì xoá ngay embedding khuôn mặt đã trích
    // (tối thiểu hoá dữ liệu sinh trắc học), tắt thì đưa ảnh đã bỏ qua vào hàng đợi trích lại.
    if (album && fields.is_minor_album !== undefined && fields.is_minor_album !== current.is_minor_album) {
      if (fields.is_minor_album) {
        await photoModel.skipFaceIndexForAlbum(album.id);
      } else {
        await requeueAlbumFaceIndex(album.id);
      }
    }
    res.json({ album });
  } catch (error) {
    next(error);
  }
}

async function authorizeZipUpload(req, res, next) {
  try {
    const album = await albumModel.findByIdForPhotographer(req.params.albumId, getPhotographerId(req));
    if (!album) return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    req.zipAlbum = album;
    next();
  } catch (error) {
    next(error);
  }
}

// Bước 4.2 — PTG upload 1 file .zip ảnh đã hậu kỳ (retouch xong ở Lightroom/Photoshop theo
// đúng chuỗi tên file từ Bước 4.1), lưu lên Drive và gắn vào album làm nguồn ZIP ưu tiên khi
// khách tải (xem clientController.downloadZip). Album CHƯA làm bước hậu kỳ riêng thì bỏ qua
// endpoint này — khách vẫn tải được ZIP tự nén từ ảnh gốc đã chọn khi PTG mở khóa tải.
async function uploadZip(req, res, next) {
  let driveFile;
  const cancellation = new AbortController();
  const abortUpload = () => cancellation.abort();
  res.once("close", abortUpload);
  try {
    if (!req.file) {
      const error = new Error("Cần gửi một file .zip trong field 'file'");
      error.statusCode = 400;
      error.code = "MISSING_ZIP_FILE";
      throw error;
    }
    const isZip = path.extname(req.file.originalname).toLowerCase() === ".zip";
    const signature = Buffer.alloc(4);
    const handle = await open(req.file.path, "r");
    try {
      await handle.read(signature, 0, signature.length, 0);
    } finally {
      await handle.close();
    }
    const hasZipSignature = ["504b0304", "504b0506", "504b0708"].includes(signature.toString("hex"));
    if (!isZip || !hasZipSignature) {
      const error = new Error("Chỉ chấp nhận file .zip hợp lệ");
      error.statusCode = 400;
      error.code = "INVALID_ZIP_FILE";
      throw error;
    }

    const photographerId = getPhotographerId(req);
    const album = req.zipAlbum;
    driveFile = await uploadZipFile(photographerId, album.drive_folder_id, req.file, { signal: cancellation.signal });
    const updated = await albumModel.updateAlbum(album.id, photographerId, {
      zip_drive_file_id: driveFile.id,
    });

    // Dọn file .zip cũ trên Drive nếu PTG re-upload bản mới — best-effort, không chặn
    // response nếu xóa lỗi (ví dụ file cũ đã bị xóa tay từ trước).
    if (album.zip_drive_file_id && album.zip_drive_file_id !== driveFile.id) {
      try {
        await deleteFile(photographerId, album.zip_drive_file_id);
      } catch (cleanupError) {
        console.error("Không thể xóa file .zip cũ trên Drive:", cleanupError.message);
      }
    }

    res.status(201).json({ album: updated });
  } catch (error) {
    if (driveFile?.id) {
      try {
        await deleteFile(getPhotographerId(req), driveFile.id);
      } catch (cleanupError) {
        console.error("Không thể rollback file .zip trên Drive:", cleanupError.message);
      }
    }
    next(error);
  } finally {
    res.off("close", abortUpload);
  }
}

async function archive(req, res, next) {
  try {
    const album = await albumModel.archiveAlbum(req.params.albumId, getPhotographerId(req));
    if (!album) {
      return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    }
    res.json({ message: "Đã lưu trữ album", album });
  } catch (error) {
    next(error);
  }
}

module.exports = { list, getOne, create, update, archive, authorizeZipUpload, uploadZip };
