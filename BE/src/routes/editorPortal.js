const express = require("express");
const multer = require("multer");
const { registerUuidParams } = require("../middlewares/validateUuidParams");
const controller = require("../controllers/editorPortalController");
const { MAX_VERSION_BYTES } = require("../services/versionService");
const { rateLimit } = require("../middlewares/rateLimit");

const editorLimit = rateLimit({ name: "editor", windowSeconds: 600, max: 600 });
const editorUploadLimit = rateLimit({ name: "editor-upload", windowSeconds: 600, max: 300 });

const router = express.Router();
registerUuidParams(router, ["photoId", "versionId"]);
const { bufferedUpload, limitMultipartBody, MAX_VERSION_BODY_BYTES } = require("../middlewares/uploadLimits");
const uploadVersionFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VERSION_BYTES, files: 1, fields: 4, parts: 5, fieldSize: 8 * 1024, fieldArrayIndexLimit: 0 },
  streamHandler: limitMultipartBody(MAX_VERSION_BODY_BYTES),
});

/**
 * @swagger
 * /api/public/edit-tasks/{token}:
 *   get:
 *     summary: Cổng editor — công việc hậu kỳ, danh sách ảnh, phiên bản đã nộp, nhận xét của khách
 *     tags: [Editor Portal]
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: "{ task, album, photos }" }
 *       404: { description: Link không tồn tại }
 *       410: { description: Công việc đã bị huỷ }
 * /api/public/edit-tasks/{token}/sources.zip:
 *   get:
 *     summary: ZIP file gốc của toàn bộ ảnh trong công việc (kind=preview|jpg|raw)
 *     tags: [Editor Portal]
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: File ZIP }
 * /api/public/edit-tasks/{token}/photos/{photoId}/source:
 *   get:
 *     summary: Tải file gốc 1 ảnh (kind=preview|jpg|raw)
 *     tags: [Editor Portal]
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: photoId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: File ảnh }
 * /api/public/edit-tasks/{token}/photos/{photoId}/versions:
 *   post:
 *     summary: Editor nộp bản chỉnh sửa (JPG ≤ 80 MB) cho 1 ảnh
 *     tags: [Editor Portal]
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string }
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
 *             properties:
 *               file: { type: string, format: binary }
 *               note: { type: string }
 *               match_method: { type: string, enum: [manual, filename, capture_time] }
 *     responses:
 *       201: { description: Đã tạo phiên bản }
 *       409: { description: Công việc đã hoàn thành }
 * /api/public/edit-tasks/{token}/submit:
 *   post:
 *     summary: Editor báo đã xong (trạng thái review, chờ PTG duyệt)
 *     tags: [Editor Portal]
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: "{ status: review }" }
 */
router.use(editorLimit, (_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});
router.get("/:token", controller.getTask);
router.get("/:token/sources.zip", controller.downloadSourcesZip);
router.get("/:token/photos/:photoId/source", controller.downloadSource);
router.post("/:token/photos/:photoId/versions", editorUploadLimit, controller.authorizeVersionUpload,
  bufferedUpload(uploadVersionFile.single("file"), controller.uploadVersion));
router.get("/:token/photos/:photoId/versions/:versionId/view", controller.viewVersion);
router.post("/:token/submit", controller.submitTask);

module.exports = router;
