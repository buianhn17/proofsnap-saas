const express = require("express");
const controller = require("../controllers/clientGalleryController");
const { rateLimit } = require("../middlewares/rateLimit");

// Chặn dò token link mời.
const inviteLimit = rateLimit({ name: "invite", windowSeconds: 600, max: 60 });

const router = express.Router();

/**
 * @swagger
 * /api/public/invites/{token}:
 *   get:
 *     summary: Thông tin link mời cá nhân (album, branding, có cần khách nhập tên/SĐT không)
 *     tags: [Client Portal]
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: "{ album, invite: { label, needs_identity }, branding }" }
 *       404: { description: Link không tồn tại }
 *       410: { description: Link đã bị thu hồi / hết hạn / hết lượt dùng }
 * /api/public/invites/{token}/accept:
 *   post:
 *     summary: Vào album bằng link mời (không cần PIN) — đặt cookie phiên khách
 *     tags: [Client Portal]
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string, description: "Bắt buộc nếu link không gắn sẵn tên" }
 *               phone: { type: string, description: "Bắt buộc nếu link không gắn sẵn SĐT" }
 *     responses:
 *       200: { description: "{ album_id, client }" }
 *       410: { description: Link không còn dùng được }
 */
router.get("/:token", inviteLimit, controller.getInvite);
router.post("/:token/accept", inviteLimit, controller.acceptInvite);

module.exports = router;
