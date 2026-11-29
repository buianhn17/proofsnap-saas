const {
  checkPhotographerDrive,
  setupPhotographerDrive,
  getStorageQuota,
  getAccessToken,
} = require("../services/googleDriveService");

async function status(req, res, next) {
  try {
    const result = await checkPhotographerDrive(req.photographer.photographerId);
    // Sprint 3 — kèm dung lượng Drive; lỗi riêng phần này không làm hỏng cả trạng thái kết nối.
    const quota = await getStorageQuota(req.photographer.photographerId).catch((error) => {
      console.error("Không đọc được dung lượng Drive:", error.message);
      return null;
    });
    res.json({ ...result, quota });
  } catch (error) {
    next(error);
  }
}

async function setup(req, res, next) {
  try {
    const result = await setupPhotographerDrive(req.photographer.photographerId);
    res.status(201).json({
      message: "Đã kết nối và khởi tạo thư mục LensProof trên Google Drive",
      ...result,
    });
  } catch (error) {
    next(error);
  }
}

/** Sprint 3 — dung lượng Drive (FE kiểm tra trước khi upload lô ảnh lớn). */
async function quota(req, res, next) {
  try {
    res.json({ quota: await getStorageQuota(req.photographer.photographerId) });
  } catch (error) {
    next(error);
  }
}

/**
 * Sprint 3 — cấu hình + access token ngắn hạn cho Google Picker ở trình duyệt (chọn ảnh có sẵn
 * trên Drive để import). Token mang đúng scope drive.file của PTG; file PTG chọn trong Picker
 * được cấp quyền cho app, nhờ đó BE tải được về (driveImportController.js).
 */
async function pickerToken(req, res, next) {
  try {
    const apiKey = process.env.GOOGLE_PICKER_API_KEY;
    const appId = process.env.GOOGLE_CLOUD_PROJECT_NUMBER;
    if (!apiKey || !appId) {
      return res.status(503).json({
        error: "DRIVE_PICKER_NOT_CONFIGURED",
        message: "Máy chủ chưa cấu hình Google Picker (GOOGLE_PICKER_API_KEY, GOOGLE_CLOUD_PROJECT_NUMBER).",
      });
    }
    const { token, expiresAt } = await getAccessToken(req.photographer.photographerId);
    res.setHeader("Cache-Control", "no-store");
    res.json({ access_token: token, expires_at: expiresAt, api_key: apiKey, app_id: appId });
  } catch (error) {
    next(error);
  }
}

module.exports = { status, setup, quota, pickerToken };
