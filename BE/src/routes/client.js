const express = require("express");
const { registerUuidParams } = require("../middlewares/validateUuidParams");
const multer = require("multer");
const clientController = require("../controllers/clientController");
const { requireClientAuth: verifyClientSession } = require("../middlewares/clientAuthMiddleware");
const {
  attachClientAccess,
  requirePermission,
  requireVerifiedIdentity: verifiedIdentity,
} = require("../middlewares/clientAccessMiddleware");
const clientGalleryController = require("../controllers/clientGalleryController");
const clientEditsController = require("../controllers/clientEditsController");
const privacyController = require("../controllers/privacyController");
const { rateLimit, concurrencyLimit, clientKey } = require("../middlewares/rateLimit");
const { limitMultipartBody, MAX_SELFIE_BODY_BYTES } = require("../middlewares/uploadLimits");

// Security sprint — trần riêng cho thao tác nhạy cảm / tốn tài nguyên của khách.
const pinLimit = rateLimit({ name: "pin-ip", windowSeconds: 60, max: 30 });
const selectLimit = rateLimit({ name: "select", windowSeconds: 60, max: 240, key: clientKey });
const writeLimit = rateLimit({ name: "client-write", windowSeconds: 600, max: 120, key: clientKey });
const faceSearchLimit = rateLimit({ name: "face-search", windowSeconds: 600, max: 20, key: clientKey });
const faceSearchIpLimit = rateLimit({ name: "face-search-ip", windowSeconds: 600, max: 60 });
// Dò mặt selfie chạy ONNX trên CPU: tối đa 2 lượt cùng lúc mỗi tiến trình, 6 lượt chờ.
const faceSearchSlots = concurrencyLimit({
  max: 2,
  maxQueue: 6,
  code: "FACE_SEARCH_BUSY",
  message: "Hệ thống tìm khuôn mặt đang bận, vui lòng thử lại sau vài giây.",
});
const eraseLimit = rateLimit({ name: "erase", windowSeconds: 3600, max: 5, key: clientKey });
const { setImageResourcePolicy } = require("../utils/imageHeaders");

// Sprint 4 — mọi route của khách: xác thực phiên + nạp quyền hiệu lực (album + link mời).
const requireClientAuth = [verifyClientSession, attachClientAccess];
// Header CORP phải có cả trên response lỗi của endpoint ảnh (COEP — xem imageHeaders.js).
const imagePolicy = (req, res, next) => {
  setImageResourcePolicy(res);
  next();
};
const canSelect = requirePermission((p) => p.can_select, "can_select");
const canComment = requirePermission((p) => p.can_comment, "can_comment");
const canFaceSearch = requirePermission((p) => p.face_search_configured, "can_face_search");
const canDownloadFinal = requirePermission((p) => p.downloads.final, "download");
const { enforceAlbumNotExpired } = require("../middlewares/albumDeadlineMiddleware");

const router = express.Router();
// L4 — ID sai định dạng trả 404 JSON thay vì lỗi 22P02 (500) từ PostgreSQL.
registerUuidParams(router, ["albumId", "photoId", "versionId"]);

// Bước 3.3 — upload ảnh selfie khách để tìm ảnh. Giới hạn nhỏ hơn ảnh gốc PTG upload (đủ
// cho 1 khuôn mặt rõ nét, không cần ảnh chụp studio full-res).
const uploadSelfie = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 0, parts: 1 },
  streamHandler: limitMultipartBody(MAX_SELFIE_BODY_BYTES),
  fileFilter: (req, file, callback) => {
    const extension = file.originalname.toLowerCase();
    if (
      file.mimetype !== "image/jpeg" ||
      !(extension.endsWith(".jpg") || extension.endsWith(".jpeg"))
    ) {
      return callback(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "file"));
    }
    callback(null, true);
  },
});

/**
 * @swagger
 * /api/public/albums/{albumId}/verify-pin:
 *   post:
 *     summary: Xác thực PIN và tạo phiên khách hàng cho album
 *     tags: [Client Portal]
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ClientAccessRequest'
 *     responses:
 *       200:
 *         description: Truy cập album thành công và set client cookie
 *       401:
 *         description: PIN không đúng
 *       404:
 *         description: Không tìm thấy album
 *       423:
 *         description: Album đã bị khóa
 *       429:
 *         description: TOO_MANY_PIN_ATTEMPTS — sai PIN 10 lần, khoá 15 phút theo album + IP (header Retry-After)
 */
router.post("/:albumId/verify-pin", pinLimit, clientController.verifyPin);

/**
 * @swagger
 * /api/public/albums/{albumId}:
 *   get:
 *     summary: Lấy thông tin album sau khi client xác thực PIN
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Thông tin album an toàn cho client
 *       401:
 *         description: Client chưa xác thực
 *       403:
 *         description: Phiên không thuộc album
 *       404:
 *         description: Không tìm thấy album
 */
router.get("/:albumId", requireClientAuth, clientController.getAlbum);

/**
 * @swagger
 * /api/public/albums/{albumId}/photos:
 *   get:
 *     summary: Liệt kê ảnh trong album cho client (không kèm trường nội bộ của PTG)
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Danh sách ảnh an toàn cho client
 *       401:
 *         description: Client chưa xác thực
 *       403:
 *         description: Phiên không thuộc album
 *       404:
 *         description: Không tìm thấy album
 */
router.get("/:albumId/photos", requireClientAuth, clientController.listPhotos);

/**
 * @swagger
 * /api/public/albums/{albumId}/photos/{photoId}/view:
 *   get:
 *     summary: Xem 1 ảnh trong album qua proxy backend (có watermark động nếu album bật watermark)
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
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
 *       403:
 *         description: Phiên không thuộc album
 *       404:
 *         description: Không tìm thấy ảnh hoặc album
 */
router.get("/:albumId/photos/:photoId/view", requireClientAuth, clientController.viewPhoto);

/**
 * @swagger
 * /api/public/albums/{albumId}/photos/{photoId}/select:
 *   post:
 *     summary: Toggle thả tim/bỏ thả tim 1 ảnh trong album
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Trạng thái thả tim sau khi toggle, kèm selected_count và max_selectable_photos
 *       409:
 *         description: SELECTION_LIMIT_REACHED — đã chọn đủ max_selectable_photos ảnh (FR-07)
 *       401:
 *         description: Client chưa xác thực
 *       403:
 *         description: Phiên không thuộc album, hoặc đã hết hạn/bị khóa (Bước 2.1)
 *       404:
 *         description: Không tìm thấy ảnh hoặc album
 */
router.post(
  "/:albumId/photos/:photoId/select",
  requireClientAuth,
  verifiedIdentity,
  canSelect,
  selectLimit,
  enforceAlbumNotExpired,
  clientController.toggleSelection
);

/**
 * @swagger
 * /api/public/albums/{albumId}/complete:
 *   post:
 *     summary: Khách xác nhận hoàn tất chọn ảnh (mục 5.2) — khoá thả tim/ghi chú tới khi mở lại
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: Đã hoàn tất }
 *       403: { description: Album đã hết hạn hoặc bị khoá }
 *       409: { description: NO_SELECTION — chưa chọn ảnh nào }
 */
router.post("/:albumId/complete", requireClientAuth, verifiedIdentity, canSelect, enforceAlbumNotExpired, clientController.completeSelection);

/**
 * @swagger
 * /api/public/albums/{albumId}/complete/reopen:
 *   post:
 *     summary: Khách mở lại lựa chọn để sửa (chỉ khi album chưa hết hạn/khoá)
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: Đã mở lại }
 *       403: { description: Album đã hết hạn hoặc bị khoá }
 */
router.post("/:albumId/complete/reopen", requireClientAuth, verifiedIdentity, canSelect, enforceAlbumNotExpired, clientController.reopenSelection);

/**
 * @swagger
 * /api/public/albums/{albumId}/photos/{photoId}/annotations:
 *   post:
 *     summary: Khách vẽ ghi chú khoanh vùng lên 1 ảnh (Bước 2.2)
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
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
 *         description: Dữ liệu ghi chú không hợp lệ
 *       401:
 *         description: Client chưa xác thực
 *       403:
 *         description: Phiên không thuộc album, hoặc đã hết hạn/bị khóa
 *       404:
 *         description: Không tìm thấy ảnh hoặc album
 *   get:
 *     summary: Liệt kê ghi chú của chính khách đang đăng nhập trên 1 ảnh
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Danh sách ghi chú của khách trên ảnh này
 *       401:
 *         description: Client chưa xác thực
 *       403:
 *         description: Phiên không thuộc album
 *       404:
 *         description: Không tìm thấy ảnh hoặc album
 */
router.post(
  "/:albumId/photos/:photoId/annotations",
  requireClientAuth,
  verifiedIdentity,
  canComment,
  writeLimit,
  enforceAlbumNotExpired,
  clientController.createAnnotation
);
router.get(
  "/:albumId/photos/:photoId/annotations",
  requireClientAuth,
  verifiedIdentity,
  clientController.listAnnotationsForPhoto
);

/**
 * @swagger
 * /api/public/albums/{albumId}/face-search/consent:
 *   get:
 *     summary: Trạng thái đồng ý AI Face Search của khách đang đăng nhập (Bước 3.1)
 *     tags: [Client Portal - Face Search]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: feature_available=false nếu album/khách bị đánh dấu vị thành niên
 *       401:
 *         description: Client chưa xác thực
 *       403:
 *         description: Phiên không thuộc album này
 *       404:
 *         description: Không tìm thấy album
 *   post:
 *     summary: Ghi nhận đồng ý xử lý dữ liệu khuôn mặt (Bước 3.1) — bắt buộc trước khi upload selfie
 *     tags: [Client Portal - Face Search]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [agree]
 *             properties:
 *               agree: { type: boolean, description: "Bắt buộc = true, không được tick sẵn phía FE" }
 *     responses:
 *       200:
 *         description: Đã ghi nhận đồng ý
 *       400:
 *         description: agree không phải true
 *       403:
 *         description: Vị thành niên (tính năng bị khóa) hoặc phiên không thuộc album này
 *       404:
 *         description: Không tìm thấy album
 */
router.get(
  "/:albumId/face-search/consent",
  requireClientAuth,
  verifiedIdentity,
  clientController.getFaceSearchConsentStatus
);
router.post(
  "/:albumId/face-search/consent",
  requireClientAuth,
  verifiedIdentity,
  canFaceSearch,
  clientController.giveFaceSearchConsent
);

/**
 * @swagger
 * /api/public/albums/{albumId}/face-search/consent/revoke:
 *   post:
 *     summary: Rút lại đồng ý xử lý dữ liệu khuôn mặt của khách (xóa mốc đồng ý)
 *     tags: [Client Portal - Face Search]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Đã rút lại đồng ý (idempotent — không lỗi nếu chưa từng đồng ý)
 *       401:
 *         description: Client chưa xác thực
 *       403:
 *         description: Phiên không thuộc album này
 *       404:
 *         description: Không tìm thấy album
 */
router.post(
  "/:albumId/face-search/consent/revoke",
  requireClientAuth,
  verifiedIdentity,
  clientController.revokeFaceSearchConsent
);

/**
 * @swagger
 * /api/public/albums/{albumId}/face-search:
 *   post:
 *     summary: Upload ảnh selfie, tìm ảnh trong album có khuôn mặt khớp (Bước 3.3)
 *     tags: [Client Portal - Face Search]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file: { type: string, format: binary, description: "Ảnh selfie JPG/JPEG tối đa 8 MB" }
 *     responses:
 *       200:
 *         description: Danh sách ảnh khớp (kèm similarity), có thể rỗng
 *       400:
 *         description: Thiếu file, sai định dạng, hoặc không phát hiện được khuôn mặt
 *       403:
 *         description: Chưa đồng ý (CONSENT_REQUIRED), vị thành niên, hoặc phiên không thuộc album này
 *       404:
 *         description: Không tìm thấy album
 */
router.post(
  "/:albumId/face-search",
  requireClientAuth,
  verifiedIdentity,
  canFaceSearch,
  faceSearchIpLimit,
  faceSearchLimit,
  faceSearchSlots,
  uploadSelfie.single("file"),
  clientController.searchByFace
);

/**
 * @swagger
 * /api/public/albums/{albumId}/download-zip:
 *   get:
 *     summary: Tải ZIP ảnh hoàn thiện (Bước 4.2) — cần album đã "mở khóa tải"
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: File .zip (application/zip)
 *       401:
 *         description: Client chưa xác thực
 *       403:
 *         description: Phiên không thuộc album này, hoặc chưa mở khóa tải (ZIP_NOT_UNLOCKED)
 *       404:
 *         description: Không tìm thấy album, hoặc chưa có ảnh nào được chọn (NO_SELECTED_PHOTOS)
 */
router.get("/:albumId/download-zip", imagePolicy, requireClientAuth, canDownloadFinal, clientController.downloadZip);

/**
 * @swagger
 * /api/public/albums/{albumId}/downloads:
 *   get:
 *     summary: Danh sách ảnh hoàn thiện tải được từng tấm (lưu vào Thư viện ảnh trên mobile)
 *     description: >
 *       Cùng tập ảnh với download-zip. mode = "zip_only" khi PTG đã upload ZIP hậu kỳ riêng —
 *       khi đó không có bản tải từng tấm, FE phải dùng download-zip.
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: "{ mode: 'per_photo' | 'zip_only', photos: [{ id, filename }] }"
 *       403:
 *         description: Phiên không thuộc album này, hoặc chưa mở khóa tải (ZIP_NOT_UNLOCKED)
 */
router.get("/:albumId/downloads", requireClientAuth, canDownloadFinal, clientController.listDownloadablePhotos);

/**
 * @swagger
 * /api/public/albums/{albumId}/photos/{photoId}/download:
 *   get:
 *     summary: Tải 1 ảnh hoàn thiện không watermark (cần album đã mở khóa tải)
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: quality
 *         schema:
 *           type: string
 *           enum: [original, optimized]
 *     responses:
 *       200:
 *         description: Dữ liệu ảnh JPEG
 *       403:
 *         description: Phiên không thuộc album này, hoặc chưa mở khóa tải (ZIP_NOT_UNLOCKED)
 *       404:
 *         description: Ảnh không thuộc tập ảnh hoàn thiện của album
 *       409:
 *         description: Album chỉ hỗ trợ tải ZIP (ZIP_ONLY)
 */
router.get(
  "/:albumId/photos/:photoId/download",
  imagePolicy,
  requireClientAuth,
  canDownloadFinal,
  clientController.downloadPhoto
);

/**
 * @swagger
 * /api/public/client/logout:
 *   post:
 *     summary: Đăng xuất phiên Client Portal
 *     tags: [Client Portal]
 *     responses:
 *       200:
 *         description: Đã đăng xuất
 */
router.post("/client/logout", clientController.logout);

/**
 * @swagger
 * /api/public/albums/{albumId}/me/data:
 *   get:
 *     summary: Khách xem toàn bộ dữ liệu của chính mình trong album (lựa chọn, ghi chú, đồng ý tìm khuôn mặt...)
 *     tags: [Client Portal - Privacy]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: Dữ liệu cá nhân của khách }
 *       403: { description: Thiết bị chưa xác thực danh tính (DEVICE_NOT_VERIFIED) }
 * /api/public/albums/{albumId}/me/erase:
 *   post:
 *     summary: Khách xoá dữ liệu của mình trong album (không hoàn tác) — body { confirm true }
 *     tags: [Client Portal - Privacy]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: "{ erased: số bản ghi đã xoá theo loại }" }
 *       400: { description: Thiếu xác nhận }
 */
router.get("/:albumId/me/data", requireClientAuth, verifiedIdentity, writeLimit, privacyController.exportMyData);
router.post("/:albumId/me/erase", requireClientAuth, verifiedIdentity, eraseLimit, privacyController.eraseMyData);

/**
 * @swagger
 * /api/public/albums/{albumId}/branding:
 *   get:
 *     summary: Branding của nhiếp ảnh gia cho album (không cần phiên — dùng cả ở trang nhập PIN)
 *     tags: [Client Portal]
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: "{ branding: { brand_name, accent_color, logo_url, welcome_message, ... } }" }
 */
router.get("/:albumId/branding", clientGalleryController.getBranding);
router.get("/:albumId/branding/logo", clientGalleryController.getLogo);

/**
 * @swagger
 * /api/public/albums/{albumId}/files/{photoId}:
 *   get:
 *     summary: Tải 1 file theo quyền (preview / JPG gốc / RAW), không watermark
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: kind
 *         schema: { type: string, enum: [preview, jpg, raw] }
 *     responses:
 *       200: { description: File ảnh }
 *       403: { description: Chưa mở khoá tải / không có quyền / ảnh ngoài phạm vi được tải }
 * /api/public/albums/{albumId}/files-zip:
 *   get:
 *     summary: ZIP streaming các file khách được tải (theo quyền + phạm vi)
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: query
 *         name: kind
 *         schema: { type: string, enum: [preview, jpg, raw] }
 *     responses:
 *       200: { description: File ZIP }
 */
router.get("/:albumId/files/:photoId", imagePolicy, requireClientAuth, clientGalleryController.downloadFile);
router.get("/:albumId/files-zip", requireClientAuth, clientGalleryController.downloadFilesZip);

// Sprint 5 — khách xem & duyệt bản chỉnh sửa. Duyệt cần quyền chọn ảnh hoặc ghi chú (album
// "giao ảnh"/"sự kiện" mặc định chỉ xem).
const canReview = requirePermission((p) => p.can_select || p.can_comment, "can_comment");

/**
 * @swagger
 * /api/public/albums/{albumId}/edits:
 *   get:
 *     summary: Bản chỉnh sửa mới nhất của từng ảnh + lịch sử duyệt
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: "{ edits }" }
 * /api/public/albums/{albumId}/photos/{photoId}/versions/{versionId}/view:
 *   get:
 *     summary: Xem bản chỉnh sửa (size=thumb|preview), có watermark nếu album bật
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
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
 * /api/public/albums/{albumId}/versions/{versionId}/review:
 *   post:
 *     summary: Duyệt (approved) hoặc yêu cầu sửa tiếp (changes_requested + comment bắt buộc)
 *     tags: [Client Portal]
 *     security:
 *       - clientCookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: versionId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       201: { description: "{ review, review_status }" }
 */
router.get("/:albumId/edits", requireClientAuth, clientEditsController.listEdits);
router.get("/:albumId/photos/:photoId/versions/:versionId/view", imagePolicy, requireClientAuth, clientEditsController.viewVersion);
router.post("/:albumId/versions/:versionId/review", requireClientAuth, verifiedIdentity, canReview, writeLimit, clientEditsController.reviewVersion);

module.exports = router;