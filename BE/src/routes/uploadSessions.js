const express = require("express");
const { registerUuidParams } = require("../middlewares/validateUuidParams");
const { requireAuth } = require("../middlewares/authMiddleware");
const controller = require("../controllers/uploadSessionController");
const { bufferedUpload } = require("../middlewares/uploadLimits");
const { rateLimit, photographerKey } = require("../middlewares/rateLimit");

const chunkLimit = rateLimit({ name: "upload-chunk", windowSeconds: 600, max: 6000, key: photographerKey });

const router = express.Router();
registerUuidParams(router, ["sessionId"]);

// Body của PUT là dữ liệu nhị phân thô của 1 chunk (tối đa 32 MiB).
const rawChunk = express.raw({ type: "application/octet-stream", limit: controller.MAX_CHUNK_BYTES });

/**
 * @swagger
 * /api/upload-sessions/{sessionId}:
 *   get:
 *     summary: Trạng thái phiên upload resumable (Drive đã nhận bao nhiêu byte)
 *     tags: [Upload]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200: { description: "{ session: { received_bytes, total_bytes, status } }" }
 *       404: { description: Không tìm thấy phiên }
 *   put:
 *     summary: Gửi 1 chunk (Content-Range bytes START-END/TOTAL, bội số 256 KiB trừ chunk cuối)
 *     tags: [Upload]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/octet-stream:
 *           schema: { type: string, format: binary }
 *     responses:
 *       200: { description: Đã nhận chunk — status completed khi đủ file }
 *       409: { description: Lệch vị trí — gửi tiếp từ session.received_bytes }
 *       410: { description: Phiên hết hạn — tạo phiên mới }
 *   delete:
 *     summary: Huỷ phiên upload
 *     tags: [Upload]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       204: { description: Đã huỷ }
 */
router
  .route("/:sessionId")
  .get(requireAuth, controller.getSession)
  .put(requireAuth, chunkLimit, bufferedUpload(rawChunk, controller.putChunk))
  .delete(requireAuth, controller.abortSession);

module.exports = router;
