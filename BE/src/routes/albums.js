const express = require("express");
const { registerUuidParams } = require("../middlewares/validateUuidParams");
const multer = require("multer");
const albumController = require("../controllers/albumController");
const selectionController = require("../controllers/selectionController");
const annotationController = require("../controllers/annotationController");
const sceneController = require("../controllers/sceneController");
const burstClusterController = require("../controllers/burstClusterController");
const filenameExportController = require("../controllers/filenameExportController");
const photoController = require("../controllers/photoController");
const galleryAdminController = require("../controllers/galleryAdminController");
const postProductionController = require("../controllers/postProductionController");
const { requireAuth } = require("../middlewares/authMiddleware");

const router = express.Router();
// L4 — ID sai định dạng trả 404 JSON thay vì lỗi 22P02 (500) từ PostgreSQL.
registerUuidParams(router, ["albumId", "annotationId", "inviteId", "groupId", "versionId", "taskId", "deliveryId"]);

// Bước 4.2 — upload file .zip ảnh đã hậu kỳ (tùy chọn, xem albumController.uploadZip).
const uploadZipMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    const extension = file.originalname.toLowerCase();
    if (!extension.endsWith(".zip")) {
      return callback(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "file"));
    }
    callback(null, true);
  },
});

/**
 * @swagger
 * /api/albums:
 *   get:
 *     summary: Liệt kê album của photographer hiện tại
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: Danh sách album
 *       401:
 *         description: Chưa đăng nhập
 *   post:
 *     summary: Tạo album và folder tương ứng trên Google Drive
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateAlbumRequest'
 *     responses:
 *       201:
 *         description: Album đã được tạo
 *       400:
 *         description: Dữ liệu album không hợp lệ
 *       401:
 *         description: Chưa đăng nhập
 *       500:
 *         description: Không thể tạo album hoặc folder Drive
 */
router.route("/").get(requireAuth, albumController.list).post(requireAuth, albumController.create);

/**
 * @swagger
 * /api/albums/{albumId}:
 *   get:
 *     summary: Lấy chi tiết một album của photographer hiện tại
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Chi tiết album
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 *   patch:
 *     summary: Cập nhật cấu hình album
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateAlbumRequest'
 *     responses:
 *       200:
 *         description: Album đã được cập nhật
 *       400:
 *         description: Dữ liệu album không hợp lệ
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 *   delete:
 *     summary: Lưu trữ album (không xóa dữ liệu Drive)
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Album đã được lưu trữ
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 */
router
  .route("/:albumId")
  .get(requireAuth, albumController.getOne)
  .patch(requireAuth, albumController.update)
  .delete(requireAuth, albumController.archive);

/**
 * @swagger
 * /api/albums/{albumId}/selections:
 *   get:
 *     summary: Xem danh sách khách đã thả tim ảnh nào trong album
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Danh sách lượt thả tim (kèm tên/SĐT khách)
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 */
router.get("/:albumId/selections", requireAuth, selectionController.listForAlbum);

/**
 * @swagger
 * /api/albums/{albumId}/annotations:
 *   get:
 *     summary: Xem toàn bộ ghi chú khoanh vùng của khách trong album (Bước 2.2)
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Danh sách ghi chú (kèm tên/SĐT khách, vị trí, nét vẽ)
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 */
router.get("/:albumId/annotations", requireAuth, annotationController.listForAlbum);

/**
 * @swagger
 * /api/albums/{albumId}/annotations/{annotationId}:
 *   patch:
 *     summary: Đánh dấu 1 yêu cầu chỉnh sửa của khách là đã xử lý (done) hoặc mở lại (pending)
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: annotationId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Annotation đã cập nhật trạng thái
 *       400:
 *         description: status không hợp lệ
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy annotation
 */
router.patch(
  "/:albumId/annotations/:annotationId",
  requireAuth,
  annotationController.updateStatus
);

/**
 * @swagger
 * /api/albums/{albumId}/scenes:
 *   post:
 *     summary: Tạo hàng loạt scene (buổi chụp) cho album — dùng bởi luồng upload sau AI Culling
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       201:
 *         description: Danh sách scene đã tạo (đúng thứ tự gửi lên)
 *       400:
 *         description: Dữ liệu scene không hợp lệ
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 */
router.post("/:albumId/scenes", requireAuth, sceneController.create);

/**
 * @swagger
 * /api/albums/{albumId}/burst-clusters:
 *   post:
 *     summary: Tạo hàng loạt burst cluster cho album — dùng bởi luồng upload sau AI Culling
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       201:
 *         description: Danh sách burst cluster đã tạo (đúng thứ tự gửi lên)
 *       400:
 *         description: Dữ liệu burst cluster không hợp lệ
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 */
router.post("/:albumId/burst-clusters", requireAuth, burstClusterController.create);

/**
 * @swagger
 * /api/albums/{albumId}/filename-export:
 *   post:
 *     summary: Tổng hợp ảnh đã chọn/có ghi chú + sinh chuỗi tên file cho Lightroom/Photoshop (Bước 4.1)
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Danh sách ảnh kèm ghi chú, filename_list, search_string (dán được vào Lightroom)
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 */
router.post("/:albumId/filename-export", requireAuth, filenameExportController.generate);

/**
 * @swagger
 * /api/albums/{albumId}/cameras:
 *   get:
 *     summary: Các thân máy ảnh trong album (đồng bộ giờ nhiều máy ảnh)
 *     description: |
 *       Gom ảnh theo hãng + model + số serial thân máy (đọc từ EXIF lúc upload). Mỗi máy kèm số
 *       ảnh, khoảng giờ chụp gốc theo đồng hồ máy và độ lệch giờ đang áp dụng.
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200:
 *         description: Danh sách máy ảnh
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 *   patch:
 *     summary: Đặt độ lệch giờ cho 1 thân máy
 *     description: |
 *       captured_at của mọi ảnh máy đó = giờ EXIF gốc + time_offset_seconds (tính lại từ giờ
 *       gốc, chỉnh nhiều lần không cộng dồn). Thứ tự ảnh trong album đổi theo ngay.
 *     tags: [Albums]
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
 *             required: [camera_key, time_offset_seconds]
 *             properties:
 *               camera_key: { type: string, example: "Canon|Canon EOS R6|012345678901" }
 *               time_offset_seconds: { type: integer, example: -125, description: "Âm = máy chạy nhanh" }
 *     responses:
 *       200:
 *         description: Đã cập nhật, trả lại danh sách máy ảnh
 *       400:
 *         description: Dữ liệu không hợp lệ (độ lệch tối đa ±7 ngày)
 *       404:
 *         description: Không tìm thấy album hoặc album không có ảnh của máy này
 */
router
  .route("/:albumId/cameras")
  .get(requireAuth, photoController.listCameras)
  .patch(requireAuth, photoController.setCameraOffset);

/**
 * @swagger
 * /api/albums/{albumId}/zip-upload:
 *   post:
 *     summary: Upload file .zip ảnh đã hậu kỳ, dùng làm nguồn ZIP cho khách tải (Bước 4.2, tùy chọn)
 *     tags: [Albums]
 *     security:
 *       - cookieAuth: []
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
 *               file: { type: string, format: binary, description: "File .zip tối đa 2 GB" }
 *     responses:
 *       201:
 *         description: Album đã gắn zip_drive_file_id mới
 *       400:
 *         description: Thiếu file hoặc không phải .zip hợp lệ
 *       401:
 *         description: Chưa đăng nhập
 *       404:
 *         description: Không tìm thấy album
 */
router.post(
  "/:albumId/zip-upload",
  requireAuth,
  uploadZipMiddleware.single("file"),
  albumController.uploadZip
);

/**
 * @swagger
 * /api/albums/{albumId}/invites:
 *   get:
 *     summary: Danh sách link mời cá nhân của album (kèm token để copy lại link)
 *     tags: [Client Gallery]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: "{ invites }" }
 *   post:
 *     summary: Tạo link mời (label, client_name/phone gắn sẵn, group_id, permissions ghi đè, expires_at, max_uses)
 *     tags: [Client Gallery]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       201: { description: "{ invite: { token, ... } }" }
 *       400: { description: Dữ liệu không hợp lệ }
 * /api/albums/{albumId}/invites/{inviteId}:
 *   patch:
 *     summary: Sửa link mời
 *     tags: [Client Gallery]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: inviteId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200: { description: "{ invite }" }
 *   delete:
 *     summary: Xoá link mời
 *     tags: [Client Gallery]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: inviteId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       204: { description: Đã xoá }
 * /api/albums/{albumId}/invites/{inviteId}/revoke:
 *   post:
 *     summary: Thu hồi link mời — phiên khách đang dùng link này mất hiệu lực ngay
 *     tags: [Client Gallery]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: inviteId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200: { description: "{ invite }" }
 */
router.get("/:albumId/invites", requireAuth, galleryAdminController.listInvites);
router.post("/:albumId/invites", requireAuth, galleryAdminController.createInvite);
router.patch("/:albumId/invites/:inviteId", requireAuth, galleryAdminController.updateInvite);
router.post("/:albumId/invites/:inviteId/revoke", requireAuth, galleryAdminController.revokeInvite);
router.delete("/:albumId/invites/:inviteId", requireAuth, galleryAdminController.removeInvite);

/**
 * @swagger
 * /api/albums/{albumId}/selection-groups:
 *   get:
 *     summary: Nhóm chọn ảnh chung của album (kèm số thành viên, số ảnh đã chọn)
 *     tags: [Client Gallery]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: "{ groups }" }
 *   post:
 *     summary: Tạo nhóm (name, max_selectable_photos riêng của nhóm)
 *     tags: [Client Gallery]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       201: { description: "{ group }" }
 *       409: { description: Trùng tên nhóm }
 * /api/albums/{albumId}/selection-groups/{groupId}:
 *   patch:
 *     summary: Sửa nhóm
 *     tags: [Client Gallery]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200: { description: "{ group }" }
 *   delete:
 *     summary: Xoá nhóm (thành viên trở về chọn cá nhân)
 *     tags: [Client Gallery]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: groupId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       204: { description: Đã xoá }
 */
router.get("/:albumId/selection-groups", requireAuth, galleryAdminController.listGroups);
router.post("/:albumId/selection-groups", requireAuth, galleryAdminController.createGroup);
router.patch("/:albumId/selection-groups/:groupId", requireAuth, galleryAdminController.updateGroup);
router.delete("/:albumId/selection-groups/:groupId", requireAuth, galleryAdminController.removeGroup);

// --- Sprint 5: Post-production ---

/**
 * @swagger
 * /api/albums/{albumId}/versions:
 *   get:
 *     summary: Mọi phiên bản hậu kỳ trong album (mới nhất trước), kèm nhận xét duyệt gần nhất
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: "{ versions }" }
 * /api/albums/{albumId}/versions/{versionId}:
 *   delete:
 *     summary: Xoá 1 phiên bản (kèm file trên Drive)
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: versionId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       204: { description: Đã xoá }
 * /api/albums/{albumId}/versions/{versionId}/reviews:
 *   get:
 *     summary: Lịch sử khách duyệt / yêu cầu sửa của 1 phiên bản
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: versionId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200: { description: "{ reviews }" }
 */
router.get("/:albumId/versions", requireAuth, postProductionController.listVersions);
router.delete("/:albumId/versions/:versionId", requireAuth, postProductionController.removeVersion);
router.get("/:albumId/versions/:versionId/reviews", requireAuth, postProductionController.listVersionReviews);

/**
 * @swagger
 * /api/albums/{albumId}/edit-tasks:
 *   get:
 *     summary: Công việc hậu kỳ đã giao (kèm link cho editor, số ảnh, số ảnh đã nộp)
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: "{ tasks }" }
 *   post:
 *     summary: Giao việc hậu kỳ (title, assignee_name, assignee_contact, instructions, due_at, photo_ids | photo_scope selected/all)
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       201: { description: "{ task: { token, ... } }" }
 * /api/albums/{albumId}/edit-tasks/{taskId}:
 *   patch:
 *     summary: Sửa công việc / đổi trạng thái (todo, in_progress, review, done, cancelled)
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: taskId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200: { description: "{ task }" }
 *   delete:
 *     summary: Xoá công việc (phiên bản đã nộp vẫn giữ)
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: taskId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       204: { description: Đã xoá }
 * /api/albums/{albumId}/edit-tasks/{taskId}/photos:
 *   get:
 *     summary: Ảnh của công việc kèm phiên bản editor đã nộp
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: taskId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200: { description: "{ task, photos }" }
 */
router.get("/:albumId/edit-tasks", requireAuth, postProductionController.listTasks);
router.post("/:albumId/edit-tasks", requireAuth, postProductionController.createTask);
router.patch("/:albumId/edit-tasks/:taskId", requireAuth, postProductionController.updateTask);
router.delete("/:albumId/edit-tasks/:taskId", requireAuth, postProductionController.removeTask);
router.get("/:albumId/edit-tasks/:taskId/photos", requireAuth, postProductionController.listTaskPhotos);

/**
 * @swagger
 * /api/albums/{albumId}/deliveries:
 *   get:
 *     summary: Lịch sử bàn giao (các đợt + lượt khách tải ảnh hoàn thiện)
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       200: { description: "{ deliveries, downloads }" }
 *   post:
 *     summary: Bàn giao — chốt bản final cho từng ảnh (policy approved = bản khách đã duyệt, latest = bản mới nhất)
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *     responses:
 *       201: { description: "{ delivery, warning? }" }
 * /api/albums/{albumId}/deliveries/{deliveryId}/items:
 *   get:
 *     summary: Ảnh + phiên bản trong 1 đợt bàn giao
 *     tags: [Post-production]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/AlbumId'
 *       - in: path
 *         name: deliveryId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200: { description: "{ items }" }
 */
router.get("/:albumId/deliveries", requireAuth, postProductionController.listDeliveries);
router.post("/:albumId/deliveries", requireAuth, postProductionController.createDelivery);
router.get("/:albumId/deliveries/:deliveryId/items", requireAuth, postProductionController.listDeliveryItems);

module.exports = router;
