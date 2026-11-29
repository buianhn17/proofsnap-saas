const express = require("express");
const { requireAuth } = require("../middlewares/authMiddleware");
const controller = require("../controllers/galleryAdminController");
const { rateLimit, photographerKey } = require("../middlewares/rateLimit");

const logoLimit = rateLimit({ name: "logo", windowSeconds: 600, max: 30, key: photographerKey });

const router = express.Router();
const rawLogo = express.raw({ type: ["image/png", "image/jpeg", "image/webp"], limit: "2mb" });

/**
 * @swagger
 * /api/branding:
 *   get:
 *     summary: Branding Client Portal của photographer
 *     tags: [Branding]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200: { description: "{ branding }" }
 *   put:
 *     summary: Cập nhật branding (tên, màu nhấn #RRGGBB, website, SĐT, lời chào, ẩn chữ LensProof)
 *     tags: [Branding]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200: { description: "{ branding }" }
 *       400: { description: Dữ liệu không hợp lệ }
 * /api/branding/logo:
 *   put:
 *     summary: Tải logo (body là ảnh PNG/JPEG/WebP thô, tối đa 2 MB) — lưu thành PNG ≤ 512px
 *     tags: [Branding]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200: { description: "{ branding }" }
 *   delete:
 *     summary: Xoá logo
 *     tags: [Branding]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200: { description: "{ branding }" }
 */
router.get("/", requireAuth, controller.getBranding);
router.put("/", requireAuth, controller.updateBranding);
router.put("/logo", requireAuth, logoLimit, rawLogo, controller.uploadLogo);
router.delete("/logo", requireAuth, controller.removeLogo);

module.exports = router;
