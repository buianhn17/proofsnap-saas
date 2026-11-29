const express = require("express");
const driveController = require("../controllers/driveController");
const { requireAuth } = require("../middlewares/authMiddleware");

const router = express.Router();

/**
 * @swagger
 * /api/drive/status:
 *   get:
 *     summary: Kiểm tra kết nối Google Drive của photographer
 *     tags: [Google Drive]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: Kết nối Drive hợp lệ
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy photographer
 *       500:
 *         description: Không thể kết nối Google Drive
 */
router.get("/status", requireAuth, driveController.status);

/**
 * @swagger
 * /api/drive/setup:
 *   post:
 *     summary: Tạo hoặc tìm thư mục LensProof và Albums trên Google Drive
 *     tags: [Google Drive]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       201:
 *         description: Đã khởi tạo thư mục Drive
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy photographer
 *       500:
 *         description: Không thể khởi tạo thư mục Drive
 */
router.post("/setup", requireAuth, driveController.setup);

/**
 * @swagger
 * /api/drive/quota:
 *   get:
 *     summary: Dung lượng Google Drive của photographer (limit/usage/free, byte)
 *     tags: [Google Drive]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: "{ quota: { limit_bytes, usage_bytes, free_bytes, ... } } — limit_bytes null = không giới hạn"
 *       401:
 *         description: Chưa đăng nhập hoặc quyền Drive bị thu hồi (DRIVE_AUTH_REVOKED)
 */
router.get("/quota", requireAuth, driveController.quota);

/**
 * @swagger
 * /api/drive/picker-token:
 *   get:
 *     summary: Access token ngắn hạn + API key cho Google Picker (import ảnh từ Drive)
 *     tags: [Google Drive]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: "{ access_token, expires_at, api_key, app_id }"
 *       503:
 *         description: Máy chủ chưa cấu hình Google Picker
 */
router.get("/picker-token", requireAuth, driveController.pickerToken);

module.exports = router;
