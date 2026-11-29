const express = require("express");
const authController = require("../controllers/authController");
const { requireAuth } = require("../middlewares/authMiddleware");
const { rateLimit } = require("../middlewares/rateLimit");

const oauthLimit = rateLimit({ name: "oauth", windowSeconds: 600, max: 30 });

const router = express.Router();

/**
 * @swagger
 * /api/auth/google:
 *   get:
 *     summary: Bắt đầu luồng đăng nhập Google OAuth cho nhiếp ảnh gia
 *     tags: [Auth]
 *     responses:
 *       302:
 *         description: Redirect sang màn hình đồng ý của Google
 */
router.get("/google", oauthLimit, authController.googleLogin);

/**
 * @swagger
 * /api/auth/google/callback:
 *   get:
 *     summary: Google gọi lại endpoint này sau khi PTG đồng ý cấp quyền
 *     tags: [Auth]
 *     parameters:
 *       - in: query
 *         name: code
 *         schema:
 *           type: string
 *         required: true
 *     responses:
 *       302:
 *         description: Set cookie session rồi redirect về FE (/admin/albums khi thành công, /admin/login?error=... khi thất bại)
 */
router.get("/google/callback", oauthLimit, authController.googleCallback);

/**
 * @swagger
 * /api/auth/me:
 *   get:
 *     summary: Lấy thông tin nhiếp ảnh gia đang đăng nhập
 *     tags: [Auth]
 *     responses:
 *       200:
 *         description: Thông tin PTG
 *       401:
 *         description: Chưa đăng nhập
 *     security:
 *       - cookieAuth: []
 */
router.get("/me", requireAuth, authController.me);

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     summary: Đăng xuất, xóa cookie session
 *     tags: [Auth]
 *     responses:
 *       200:
 *         description: Đã đăng xuất
 *     security:
 *       - cookieAuth: []
 */
router.post("/logout", authController.logout);

/**
 * @swagger
 * /api/auth/logout-all:
 *   post:
 *     summary: Đăng xuất khỏi MỌI thiết bị (mọi phiên cũ của photographer hết hiệu lực ngay)
 *     tags: [Auth]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: Đã đăng xuất mọi thiết bị
 *       401:
 *         description: Chưa đăng nhập
 */
router.post("/logout-all", requireAuth, authController.logoutAll);

module.exports = router;
