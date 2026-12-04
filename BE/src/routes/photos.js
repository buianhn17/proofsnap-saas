const express = require("express");
const { registerUuidParams } = require("../middlewares/validateUuidParams");
const multer = require("multer");
const photoController = require("../controllers/photoController");
const photoNotesController = require("../controllers/photoNotesController");
const driveImportController = require("../controllers/driveImportController");
const uploadSessionController = require("../controllers/uploadSessionController");
const albumZipController = require("../controllers/albumZipController");
const postProductionController = require("../controllers/postProductionController");
const { MAX_VERSION_BYTES } = require("../services/versionService");

// Sprint 5 — 1 file JPG đã chỉnh sửa (kiểm tra chữ ký JPEG ở versionService).
const { bufferedUpload, limitMultipartBody, MAX_PHOTO_BODY_BYTES, MAX_VERSION_BODY_BYTES } = require("../middlewares/uploadLimits");
const uploadVersionFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VERSION_BYTES, files: 1, fields: 4, parts: 5, fieldSize: 8 * 1024, fieldArrayIndexLimit: 0 },
  streamHandler: limitMultipartBody(MAX_VERSION_BODY_BYTES),
});
const { requireAuth } = require("../middlewares/authMiddleware");
const { rateLimit, photographerKey } = require("../middlewares/rateLimit");

// Security sprint — chặn 1 phiên bị lộ dùng để spam Drive của PTG.
const uploadLimit = rateLimit({ name: "photo-upload", windowSeconds: 600, max: 1500, key: photographerKey });

const router = express.Router({ mergeParams: true });
// L4 — ID sai định dạng trả 404 JSON thay vì lỗi 22P02 (500) từ PostgreSQL.
registerUuidParams(router, ["photoId", "versionId"]);
// Vùng cắt khuôn mặt tối đa mỗi ảnh (ảnh tập thể cả khối) — khớp MAX_FACE_CROPS ở FE
// (src/lib/upload/uploadPrep.worker.ts).
const MAX_FACE_CROPS = 150;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: MAX_FACE_CROPS + 2, fields: 40, fieldSize: 64 * 1024, fieldArrayIndexLimit: 0 },
  streamHandler: limitMultipartBody(MAX_PHOTO_BODY_BYTES),
  fileFilter: (req, file, callback) => {
    const extension = file.originalname.toLowerCase();
    if (file.mimetype !== "image/jpeg" || !(extension.endsWith(".jpg") || extension.endsWith(".jpeg"))) {
      return callback(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "file"));
    }
    callback(null, true);
  },
});

/**
 * @swagger
 * /api/albums/{albumId}/photos:
 *   get:
 *     summary: Liệt kê ảnh đã upload trong album
 *     tags: [Photos]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Danh sách ảnh
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 *   post:
 *     summary: Upload một ảnh JPG đã được xử lý lên Google Drive
 *     tags: [Photos]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             $ref: '#/components/schemas/UploadPhotoRequest'
 *     responses:
 *       200:
 *         description: |
 *           Ảnh đã có sẵn — trình duyệt gửi lại cùng client_upload_id, hoặc cùng
 *           original_checksum với 1 ảnh trong album (khi đó trả thêm duplicate = true)
 *       201:
 *         description: |
 *           Ảnh đã upload và lưu metadata. stored_base_filename khác original_base_filename
 *           khi album đã có ảnh trùng tên (VD 2 máy ảnh cùng đánh số IMG_0001)
 *       400:
 *         description: File hoặc metadata không hợp lệ
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 *       413:
 *         description: File vượt quá 25 MB
 */
router
  .route("/")
  .get(requireAuth, photoController.list)
  .post(
    requireAuth,
    uploadLimit,
    bufferedUpload(upload.fields([
      { name: "file", maxCount: 1 },
      // Image Engine — thumbnail ~480px tạo sẵn ở trình duyệt, lưu thành file Drive riêng.
      { name: "thumbnail", maxCount: 1 },
      { name: "face_crops", maxCount: MAX_FACE_CROPS },
    ]), photoController.upload)
  );

/**
 * @swagger
 * /api/albums/{albumId}/photos/import-drive:
 *   post:
 *     summary: Import 1 ảnh có sẵn trên Google Drive (PTG đã chọn qua Google Picker)
 *     description: |
 *       BE tải file về, tạo preview + thumbnail theo preset nén của album. Idempotent theo
 *       client_upload_id và theo id file Drive nguồn (import lại trả ảnh cũ, duplicate = true).
 *     tags: [Photos]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [drive_file_id]
 *             properties:
 *               drive_file_id: { type: string }
 *               client_upload_id: { type: string, format: uuid }
 *               tz_offset_minutes: { type: integer, description: "new Date().getTimezoneOffset() của trình duyệt" }
 *     responses:
 *       200: { description: Ảnh đã có (duplicate) }
 *       201: { description: Đã import }
 *       415: { description: Không phải JPG/PNG/WebP/TIFF }
 *       507: { description: Drive hết dung lượng (DRIVE_QUOTA_EXCEEDED) }
 */
router.post("/import-drive", requireAuth, uploadLimit, driveImportController.importFromDrive);

/**
 * @swagger
 * /api/albums/{albumId}/photos/download-zip:
 *   get:
 *     summary: PTG tải ZIP ảnh trong album (streaming) theo loại file
 *     tags: [Photos]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: query
 *         name: kind
 *         schema: { type: string, enum: [preview, jpg, raw], default: preview }
 *       - in: query
 *         name: scope
 *         schema: { type: string, enum: [all, selected], default: all }
 *     responses:
 *       200: { description: File ZIP (stream) }
 *       404: { description: Không có ảnh nào thuộc loại file đã chọn }
 */
router.get("/download-zip", requireAuth, albumZipController.downloadAlbumZip);

/**
 * @swagger
 * /api/albums/{albumId}/photos/{photoId}/originals:
 *   post:
 *     summary: Tạo (hoặc tiếp tục) phiên upload resumable file gốc JPG/RAW của 1 ảnh
 *     description: Chỉ khi storage_policy của album cho phép loại file đó. Gửi chunk qua PUT /api/upload-sessions/{sessionId}.
 *     tags: [Photos]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [kind, filename, size_bytes]
 *             properties:
 *               kind: { type: string, enum: [jpg, raw] }
 *               filename: { type: string }
 *               size_bytes: { type: integer }
 *     responses:
 *       200: { description: Phiên đang chạy (tiếp tục) hoặc file gốc đã có }
 *       201: { description: Đã tạo phiên mới }
 *       409: { description: storage_policy không lưu loại file này }
 */
router.post("/:photoId/originals", requireAuth, uploadSessionController.createOriginalSession);

/**
 * @swagger
 * /api/albums/{albumId}/photos/{photoId}/versions:
 *   post:
 *     summary: PTG nộp 1 bản chỉnh sửa (JPG, tối đa 80 MB) thành phiên bản mới của ảnh
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file: { type: string, format: binary }
 *               note: { type: string }
 *               match_method: { type: string, enum: [manual, filename, capture_time] }
 *     responses:
 *       200: { description: Đã có phiên bản trùng nội dung (duplicate) }
 *       201: { description: Đã tạo phiên bản }
 * /api/albums/{albumId}/photos/{photoId}/versions/{versionId}/view:
 *   get:
 *     summary: Xem 1 phiên bản (size=thumb|preview, không truyền = bản đầy đủ)
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: versionId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Ảnh JPEG }
 */
router.post("/:photoId/versions", requireAuth, uploadLimit, bufferedUpload(uploadVersionFile.single("file"), postProductionController.uploadVersion));
router.get("/:photoId/versions/:versionId/view", requireAuth, postProductionController.viewVersion);

/**
 * @swagger
 * /api/albums/{albumId}/photos/{photoId}/view:
 *   get:
 *     summary: Xem ảnh gốc (không watermark) đã upload — dùng bởi Admin Portal
 *     tags: [Photos]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Dữ liệu ảnh JPEG
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy ảnh hoặc album
 */
router.get("/:photoId/view", requireAuth, photoController.view);

/**
 * @swagger
 * /api/albums/{albumId}/photos/{photoId}/notes:
 *   post:
 *     summary: Thêm ghi chú nội bộ hoặc phản hồi gửi khách cho 1 ảnh (trang Yêu cầu chỉnh sửa)
 *     tags: [Photos]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       201:
 *         description: Ghi chú đã tạo
 *       400:
 *         description: note_text không hợp lệ
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy ảnh hoặc album
 */
router.post("/:photoId/notes", requireAuth, photoNotesController.addNote);

/**
 * @swagger
 * /api/albums/{albumId}/photos/{photoId}/complete-edits:
 *   post:
 *     summary: Đánh dấu toàn bộ yêu cầu chỉnh sửa của 1 ảnh là đã xử lý ("Hoàn tất chỉnh sửa")
 *     tags: [Photos]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Số lượng annotation vừa được đánh dấu hoàn tất
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy ảnh hoặc album
 */
router.post("/:photoId/complete-edits", requireAuth, photoNotesController.completeEdits);

module.exports = router;
