const path = require("node:path");
const sharp = require("sharp");
const albumModel = require("../models/albumModel");
const photoModel = require("../models/photoModel");
const sceneModel = require("../models/sceneModel");
const burstClusterModel = require("../models/burstClusterModel");
const redis = require("../config/redis");
const pool = require("../config/db");
const {
  resolveSizePreset,
  resizeToLongEdge,
  sourceFileIdForSize,
} = require("../services/thumbnailService");
const { setImageResourcePolicy } = require("../utils/imageHeaders");
const { saveCrops, enqueueFaceIndex } = require("../services/faceIndexQueue");
const {
  uploadJpeg,
  uploadThumbnailJpeg,
  renameFile,
  deleteFile,
  downloadFileStream,
  downloadFileBuffer,
} = require("../services/googleDriveService");

const ADMIN_THUMBNAIL_CACHE_TTL_SECONDS = 60 * 60 * 24 * 7;

function badRequest(message, code = "INVALID_PHOTO") {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = code;
  return error;
}

function parseOptionalInteger(value, fieldName, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === "" || value === null) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw badRequest(`${fieldName} không hợp lệ`);
  }
  return parsed;
}

function parseCapturedAt(value) {
  if (value === undefined || value === "" || value === null) return null;
  if (Number.isNaN(Date.parse(value))) {
    throw badRequest("captured_at phải là ngày ISO hợp lệ");
  }
  return new Date(value).toISOString();
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseClientUploadId(value) {
  if (value === undefined || value === "" || value === null) return null;
  if (!UUID_PATTERN.test(value)) throw badRequest("client_upload_id không hợp lệ");
  return value.toLowerCase();
}

// Vị trí vùng cắt khuôn mặt, chuẩn hoá theo kích thước ảnh. Vùng cắt quanh mặt sát mép ảnh
// được phép tràn ra ngoài [0, 1] một chút.
function parseFaceCropRegions(value, cropCount) {
  let regions;
  try {
    regions = JSON.parse(value ?? "[]");
  } catch {
    throw badRequest("face_crop_regions không hợp lệ");
  }
  const inRange = (n, min, max) => typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
  const valid = Array.isArray(regions)
    && regions.length === cropCount
    && regions.every((r) => r && inRange(r.x, -1, 2) && inRange(r.y, -1, 2) && inRange(r.w, 0.0001, 3) && inRange(r.h, 0.0001, 3));
  if (!valid) throw badRequest("face_crop_regions không khớp với face_crops");
  return regions.map(({ x, y, w, h }) => ({ x, y, w, h }));
}

// Kích thước hiển thị (đã xoay theo EXIF Orientation) — hệ toạ độ của bbox khuôn mặt.
async function getDisplaySize(buffer) {
  const metadata = await sharp(buffer).metadata();
  const swapsAxes = metadata.orientation >= 5 && metadata.orientation <= 8;
  return {
    width: swapsAxes ? metadata.height : metadata.width,
    height: swapsAxes ? metadata.width : metadata.height,
  };
}

function getBaseFilename(file, requestedName) {
  const uploadedName = path.basename(file.originalname.replaceAll("\\", "/"));
  const baseName = (requestedName
    ? path.basename(String(requestedName).replaceAll("\\", "/"))
    : path.basename(uploadedName, path.extname(uploadedName))
  ).trim();
  if (!baseName || baseName === "." || baseName === ".." || /[\u0000-\u001f]/.test(baseName) || baseName.length > 255) {
    throw badRequest("original_base_filename không hợp lệ");
  }
  return baseName;
}

// --- Sprint 1 – Image Engine: metadata file gốc + EXIF gửi kèm khi upload ---

// Định dạng file gốc chấp nhận: JPG và RAW các hãng (khớp RAW_EXTENSIONS ở FE
// src/lib/photoFormats.ts). File gốc không được upload — chỉ lưu thông tin để nhận diện.
const ORIGINAL_FORMATS = new Set([
  "jpg", "jpeg", "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "raf", "rw2", "orf",
  "pef", "dng", "3fr", "iiq", "mos", "kdc", "dcr", "mrw", "x3f", "raw", "srw",
]);
const SOURCE_KINDS = new Set(["jpeg", "raw_preview", "raw_decoded"]);
const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/;
// Lệch giờ giữa các máy ảnh thực tế chỉ vài phút tới vài giờ (quên chỉnh giờ, sai múi giờ) —
// chặn ở 7 ngày để bắt lỗi nhập nhầm đơn vị.
const MAX_CAMERA_OFFSET_SECONDS = 7 * 24 * 60 * 60;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

function hasJpegSignature(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}

function parseOptionalText(value, fieldName, maxLength = 120) {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/[\u0000-\u001f]/g, "").trim();
  if (!text) return null;
  if (text.length > maxLength) throw badRequest(`${fieldName} quá dài`);
  return text;
}

function parseOptionalNumber(value, fieldName, minimum, maximum) {
  if (value === undefined || value === "" || value === null) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw badRequest(`${fieldName} không hợp lệ`);
  }
  return parsed;
}

function parseCameraOffset(value) {
  const offset = parseOptionalInteger(value, "camera_time_offset_seconds", -MAX_CAMERA_OFFSET_SECONDS, MAX_CAMERA_OFFSET_SECONDS);
  return offset ?? 0;
}

/** Thông tin file gốc trên máy PTG (RAW hoặc JPG). Thiếu hết -> ảnh upload kiểu cũ. */
function parseOriginalInfo(body) {
  const filename = parseOptionalText(body.original_filename, "original_filename", 255);
  const extension = filename ? path.extname(filename).slice(1).toLowerCase() : null;
  if (filename && !ORIGINAL_FORMATS.has(extension)) {
    throw badRequest("Định dạng file gốc không được hỗ trợ", "UNSUPPORTED_ORIGINAL_FORMAT");
  }
  const checksum = body.original_checksum ? String(body.original_checksum).toLowerCase() : null;
  if (checksum !== null && !CHECKSUM_PATTERN.test(checksum)) {
    throw badRequest("original_checksum phải là SHA-256 dạng hex");
  }
  const sourceKind = body.source_kind || null;
  if (sourceKind !== null && !SOURCE_KINDS.has(sourceKind)) {
    throw badRequest("source_kind không hợp lệ");
  }
  return {
    filename,
    format: extension === "jpeg" ? "jpg" : extension,
    sizeBytes: parseOptionalInteger(body.original_size_bytes, "original_size_bytes", 1),
    checksum,
    sourceKind,
  };
}

function parseCameraInfo(body, capturedAt) {
  return {
    make: parseOptionalText(body.camera_make, "camera_make"),
    model: parseOptionalText(body.camera_model, "camera_model"),
    serial: parseOptionalText(body.camera_serial, "camera_serial", 64),
    lensModel: parseOptionalText(body.lens_model, "lens_model"),
    focalLengthMm: parseOptionalNumber(body.focal_length_mm, "focal_length_mm", 0.1, 5000),
    fNumber: parseOptionalNumber(body.f_number, "f_number", 0.5, 128),
    exposureTimeS: parseOptionalNumber(body.exposure_time_s, "exposure_time_s", 0.000001, 3600),
    iso: parseOptionalInteger(body.iso, "iso", 1, 10_000_000),
    // Giờ gốc của máy ảnh; client cũ chỉ gửi captured_at -> coi đó là giờ gốc.
    exifCapturedAt: parseCapturedAt(body.exif_captured_at) ?? capturedAt,
    timeOffsetSeconds: parseCameraOffset(body.camera_time_offset_seconds),
  };
}

async function list(req, res, next) {
  try {
    const album = await albumModel.findByIdForPhotographer(
      req.params.albumId,
      req.photographer.photographerId
    );
    if (!album) {
      return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    }
    const photos = await photoModel.listByAlbumId(album.id);
    res.json({ photos });
  } catch (error) {
    next(error);
  }
}

async function upload(req, res, next) {
  let driveFile;
  let thumbnailDriveFile;
  try {
    const file = req.files?.file?.[0];
    if (!file) throw badRequest("Cần gửi một file JPG trong field 'file'");
    const extension = path.extname(file.originalname).toLowerCase();
    const isJpeg = extension === ".jpg" || extension === ".jpeg";
    if (!isJpeg || file.mimetype !== "image/jpeg" || !hasJpegSignature(file.buffer)) {
      throw badRequest("Chỉ chấp nhận file JPG/JPEG hợp lệ", "INVALID_JPEG_FILE");
    }

    const album = await albumModel.findByIdForPhotographer(
      req.params.albumId,
      req.photographer.photographerId
    );
    if (!album) {
      return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    }
    if (album.status !== "active" || album.is_locked) {
      throw badRequest("Album đã bị khóa hoặc lưu trữ", "ALBUM_NOT_ACTIVE");
    }

    // Trình duyệt thử lại sau khi mất mạng lúc chờ phản hồi: ảnh lần trước có thể đã tạo xong
    // — trả lại ảnh đó thay vì upload trùng.
    const clientUploadId = parseClientUploadId(req.body.client_upload_id);
    if (clientUploadId) {
      const existing = await photoModel.findByClientUploadId(album.id, clientUploadId);
      if (existing) return res.status(200).json({ photo: existing });
    }

    // Chống trùng theo nội dung: cùng checksum file gốc = PTG upload lại đúng ảnh đã có (chọn
    // lại thư mục, chạy Cull 2 lần...) — trả ảnh cũ, không tạo bản thứ hai trên Drive.
    const original = parseOriginalInfo(req.body);
    if (original.checksum) {
      const duplicate = await photoModel.findByChecksum(album.id, original.checksum);
      if (duplicate) return res.status(200).json({ photo: duplicate, duplicate: true });
    }

    const thumbnailFile = req.files?.thumbnail?.[0] ?? null;
    if (thumbnailFile && (!hasJpegSignature(thumbnailFile.buffer) || thumbnailFile.size > MAX_THUMBNAIL_BYTES)) {
      throw badRequest("Thumbnail phải là JPG hợp lệ, tối đa 2 MB", "INVALID_THUMBNAIL");
    }

    // L7 (FR-05, NFR-03) — album có người dưới 18 tuổi: KHÔNG dò mặt, không lưu vùng cắt khuôn
    // mặt, không trích embedding (tối thiểu hoá dữ liệu sinh trắc học theo Luật 91/2025/QH15).
    // Vùng cắt trình duyệt gửi kèm (nếu có) bị bỏ qua, chỉ tồn tại trong RAM của request này.
    const skipFaceIndex = album.is_minor_album === true;

    // Vùng cắt khuôn mặt lấy từ ảnh gốc (xem detectFacesInCrops). face_crops_provided=true
    // với 0 vùng cắt = client đã dò, ảnh không có mặt người.
    const cropFiles = req.files?.face_crops ?? [];
    const faceCropRegions = !skipFaceIndex && req.body.face_crops_provided === "true"
      ? parseFaceCropRegions(req.body.face_crop_regions, cropFiles.length)
      : null;

    const sharpnessScore = parseOptionalInteger(req.body.sharpness_score, "sharpness_score", 0, 100);
    const width = parseOptionalInteger(req.body.width, "width", 1);
    const height = parseOptionalInteger(req.body.height, "height", 1);
    const capturedAt = parseCapturedAt(req.body.captured_at);
    const camera = parseCameraInfo(req.body, capturedAt);
    const eyeStatus = req.body.eye_status || null;
    const cullingFlag = req.body.culling_flag || null;
    if (eyeStatus !== null && !["open", "squint", "closed"].includes(eyeStatus)) {
      throw badRequest("eye_status không hợp lệ");
    }
    if (cullingFlag !== null && !["green", "yellow", "red"].includes(cullingFlag)) {
      throw badRequest("culling_flag không hợp lệ");
    }

    // Bước 2.3 (nền) — scene_id/burst_cluster_id trỏ tới các row đã tạo trước qua
    // POST /:albumId/scenes và /:albumId/burst-clusters (AlbumCullPage gọi 2 API đó trước
    // khi upload). Xác thực chúng thuộc đúng album này trước khi gắn vào photo, tránh 1
    // photographer gắn nhầm/cố ý gắn scene của album khác.
    const sceneId = req.body.scene_id || null;
    const burstClusterId = req.body.burst_cluster_id || null;
    const isBestInCluster = req.body.is_best_in_cluster === "true" || req.body.is_best_in_cluster === true;

    if (sceneId) {
      const scene = await sceneModel.findByIdAndAlbum(sceneId, album.id);
      if (!scene) throw badRequest("scene_id không thuộc album này");
    }
    if (burstClusterId) {
      const cluster = await burstClusterModel.findByIdWithScene(burstClusterId);
      if (!cluster || (cluster.scene_album_id && cluster.scene_album_id !== album.id)) {
        throw badRequest("burst_cluster_id không thuộc album này");
      }
    }

    const displaySize = await getDisplaySize(file.buffer);
    const photographerId = req.photographer.photographerId;

    // Tên lưu trữ duy nhất trong album: 2 máy ảnh cùng đánh số IMG_0001 -> "IMG_0001 (2)". Tên
    // gốc vẫn giữ ở original_base_filename (danh sách tên file cho Lightroom cần tên thật).
    const originalBaseFilename = getBaseFilename(file, req.body.original_base_filename);
    const storedBaseFilename = await photoModel.nextFreeStoredBaseFilename(pool, album.id, originalBaseFilename);

    driveFile = await uploadJpeg(photographerId, album.drive_folder_id, {
      ...file,
      originalname: `${storedBaseFilename}.jpg`,
    });
    // Thumbnail là file riêng trên Drive; lỗi thì bỏ qua — /view?size=thumb tự thu nhỏ từ preview.
    if (thumbnailFile) {
      thumbnailDriveFile = await uploadThumbnailJpeg(photographerId, album.drive_folder_id, {
        ...thumbnailFile,
        originalname: `${storedBaseFilename}.jpg`,
      }).catch((thumbError) => {
        console.error("Không upload được thumbnail lên Drive:", thumbError.message);
        return null;
      });
    }
    let photo;
    try {
      photo = await photoModel.createPhoto({
        albumId: album.id,
        driveFileId: driveFile.id,
        originalBaseFilename,
        storedBaseFilename,
        onStoredNameChange: async (name) => {
          await renameFile(photographerId, driveFile.id, `${name}.jpg`);
          if (thumbnailDriveFile) await renameFile(photographerId, thumbnailDriveFile.id, `${name}.jpg`);
        },
        original,
        camera,
        thumbnailDriveFileId: thumbnailDriveFile?.id ?? null,
        width: width ?? displaySize.width,
        height: height ?? displaySize.height,
        fileSizeBytes: file.size,
        capturedAt,
        sharpnessScore,
        eyeStatus,
        cullingFlag,
        sceneId,
        burstClusterId,
        isBestInCluster,
        clientUploadId,
        faceIndexStatus: skipFaceIndex ? "skipped" : "pending",
      });
    } catch (insertError) {
      // 2 request chạy chồng nhau cùng client_upload_id (trình duyệt thử lại) hoặc cùng
      // checksum (cùng 1 file gốc): request kia đã tạo ảnh trước — xoá file vừa upload thừa
      // (khối catch ngoài), trả về ảnh đã có.
      let existing = null;
      let isDuplicate = false;
      if (insertError.code === "23505" && clientUploadId) {
        existing = await photoModel.findByClientUploadId(album.id, clientUploadId);
      }
      if (!existing && insertError.code === "23505" && original.checksum) {
        existing = await photoModel.findByChecksum(album.id, original.checksum);
        isDuplicate = existing !== null;
      }
      if (!existing) throw insertError;
      for (const orphan of [driveFile, thumbnailDriveFile]) {
        if (!orphan?.id) continue;
        await deleteFile(photographerId, orphan.id).catch((cleanupError) =>
          console.error("Không thể xoá file ảnh upload trùng trên Drive:", cleanupError.message)
        );
      }
      driveFile = null;
      thumbnailDriveFile = null;
      return res.status(200).json(isDuplicate ? { photo: existing, duplicate: true } : { photo: existing });
    }
    // Từ đây file Drive đã thuộc về 1 dòng photos — lỗi phía sau không được xoá nó.
    driveFile = null;
    thumbnailDriveFile = null;

    if (burstClusterId && isBestInCluster) {
      await burstClusterModel.setBestPhoto(burstClusterId, photo.id);
    }

    // Bước 3.2 — embedding khuôn mặt cho AI Face Search (Bước 3.3) trích NỀN sau khi trả lời
    // (faceIndexQueue.js), không bắt trình duyệt chờ. Vùng cắt ghi ra đĩa trước khi trả lời để
    // không mất nếu server tắt ngang; ghi lỗi thì hàng đợi dò mặt trên ảnh đã upload.
    if (skipFaceIndex) {
      return res.status(201).json({ photo });
    }
    if (faceCropRegions) {
      await saveCrops(
        photo.id,
        cropFiles.map((crop, index) => ({ buffer: crop.buffer, region: faceCropRegions[index] })),
        displaySize
      ).catch((cropError) => console.error(`Không lưu được vùng cắt khuôn mặt cho photo ${photo.id}:`, cropError.message));
    }
    enqueueFaceIndex({
      photoId: photo.id,
      photographerId,
      driveFileId: photo.drive_file_id,
      imageBuffer: faceCropRegions ? null : file.buffer,
    });

    res.status(201).json({ photo });
  } catch (error) {
    for (const orphan of [driveFile, thumbnailDriveFile]) {
      if (!orphan?.id) continue;
      try {
        await deleteFile(req.photographer.photographerId, orphan.id);
      } catch (cleanupError) {
        console.error("Không thể rollback file ảnh trên Drive:", cleanupError.message);
      }
    }
    next(error);
  }
}

// Bước 2.2 — trang Admin xem lại ghi chú khách hàng (AlbumAnnotationsPage.tsx) cần vẽ vị trí
// đã khoanh lên đúng ảnh gốc, nhưng Admin Portal trước giờ chưa từng có endpoint nào để tải
// lại ảnh đã upload (gallery hiện tại chỉ hiện được thumbnail blob URL tạo lúc upload, mất
// ngay khi tải lại trang) — thêm route xem ảnh gốc qua Drive, không watermark vì đây là ảnh
// PTG xem cho chính mình, khác endpoint /view có watermark của Client Portal.
async function view(req, res, next) {
  setImageResourcePolicy(res);
  try {
    const album = await albumModel.findByIdForPhotographer(
      req.params.albumId,
      req.photographer.photographerId
    );
    if (!album) {
      return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    }

    const photo = await photoModel.findByAlbumAndId(album.id, req.params.photoId);
    if (!photo) {
      return res.status(404).json({ error: "PHOTO_NOT_FOUND", message: "Không tìm thấy ảnh" });
    }

    // Bước hiệu năng — cùng cơ chế ?size= như Client Portal (thumbnailService.js), cache
    // trong Redis vì ảnh gốc không đổi sau upload nên TTL để dài hơn cache watermark.
    const sizePreset = resolveSizePreset(req.query.size);
    if (!sizePreset) {
      const stream = await downloadFileStream(req.photographer.photographerId, photo.drive_file_id);
      res.setHeader("Content-Type", "image/jpeg");
      stream.on("error", (err) => next(err));
      stream.pipe(res);
      return;
    }

    const cacheKey = `admin-thumb:${photo.id}:${req.query.size}`;
    const cached = await redis.get(cacheKey).catch(() => null);
    if (cached) {
      res.setHeader("Content-Type", "image/jpeg");
      return res.send(Buffer.from(cached, "base64"));
    }

    // size=thumb: tải thẳng thumbnail đã tách sẵn (vài chục KB) thay vì cả bản preview.
    const source = await downloadFileBuffer(
      req.photographer.photographerId,
      sourceFileIdForSize(photo, req.query.size)
    );
    const resized = await resizeToLongEdge(source, sizePreset.maxEdgePx, sizePreset.quality);
    redis
      .set(cacheKey, resized.toString("base64"), "EX", ADMIN_THUMBNAIL_CACHE_TTL_SECONDS)
      .catch((err) => console.error("Lỗi ghi cache thumbnail admin:", err.message));
    res.setHeader("Content-Type", "image/jpeg");
    res.send(resized);
  } catch (error) {
    next(error);
  }
}

async function findOwnedAlbum(req, res) {
  const album = await albumModel.findByIdForPhotographer(
    req.params.albumId,
    req.photographer.photographerId
  );
  if (!album) {
    res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    return null;
  }
  return album;
}

// Đồng bộ giờ nhiều máy ảnh — liệt kê các thân máy trong album kèm khoảng giờ chụp gốc.
async function listCameras(req, res, next) {
  try {
    const album = await findOwnedAlbum(req, res);
    if (!album) return;
    res.json({ cameras: await photoModel.listCameras(album.id) });
  } catch (error) {
    next(error);
  }
}

// PTG đặt độ lệch giờ cho 1 thân máy (VD máy phụ chạy chậm 2 phút): captured_at của mọi ảnh
// máy đó được tính lại từ giờ EXIF gốc — thứ tự ảnh trong album đổi theo ngay.
async function setCameraOffset(req, res, next) {
  try {
    const album = await findOwnedAlbum(req, res);
    if (!album) return;
    const cameraKey = typeof req.body?.camera_key === "string" ? req.body.camera_key : null;
    if (cameraKey === null || cameraKey.length > 400) throw badRequest("camera_key không hợp lệ");
    const offsetValue = req.body?.time_offset_seconds;
    if (offsetValue === undefined || offsetValue === null || offsetValue === "") {
      throw badRequest("Cần time_offset_seconds");
    }
    const offset = parseOptionalInteger(
      offsetValue,
      "time_offset_seconds",
      -MAX_CAMERA_OFFSET_SECONDS,
      MAX_CAMERA_OFFSET_SECONDS
    );
    const updated = await photoModel.setCameraTimeOffset(album.id, cameraKey, offset);
    if (updated === 0) {
      return res.status(404).json({ error: "CAMERA_NOT_FOUND", message: "Album không có ảnh của máy này" });
    }
    res.json({ updated, cameras: await photoModel.listCameras(album.id) });
  } catch (error) {
    next(error);
  }
}

module.exports = { list, upload, view, listCameras, setCameraOffset };
