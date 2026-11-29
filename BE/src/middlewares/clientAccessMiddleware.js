// Sprint 4 — sau requireClientAuth: nạp album + link mời của phiên, tính quyền hiệu lực
// (clientPermissions.js) vào req.clientAccess. Link mời bị thu hồi -> phiên hết hiệu lực
// NGAY (không chờ cookie 12h hết hạn). requirePermission chặn từng hành động theo quyền.
const albumModel = require("../models/albumModel");
const inviteModel = require("../models/inviteModel");
const clientModel = require("../models/clientModel");
const { pinVersion, ensureDeviceKey, hashesEqual } = require("../services/clientIdentity");
const { resolvePermissions } = require("../services/clientPermissions");

async function attachClientAccess(req, res, next) {
  try {
    const album = await albumModel.findPublicById(req.params.albumId);
    if (!album || album.status !== "active") {
      return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    }
    let invite = null;
    if (req.client?.inviteId) {
      invite = await inviteModel.findById(req.client.inviteId);
      if (!invite || invite.revoked_at || invite.album_id !== album.id) {
        res.clearCookie("client_session_token");
        return res.status(401).json({
          error: "INVITE_REVOKED",
          message: "Link mời này đã bị nhiếp ảnh gia thu hồi. Liên hệ nhiếp ảnh gia để nhận link mới.",
        });
      }
    }
    // Security sprint — PTG đổi/tắt PIN: phiên vào bằng PIN cũ hết hiệu lực (token cũ không có
    // pv thì tự hết hạn sau tối đa 12 giờ như trước).
    if (!invite && req.client?.pv !== undefined && req.client.pv !== pinVersion(album)) {
      res.clearCookie("client_session_token");
      return res.status(401).json({
        error: "PIN_CHANGED",
        message: "Mã PIN của album đã thay đổi. Vui lòng nhập mã PIN mới.",
      });
    }

    // Khoá thiết bị: danh tính (SĐT) đã gắn với thiết bị khác thì thiết bị này chỉ được xem.
    const device = ensureDeviceKey(req, res, album.id);
    let identityVerified = true;
    if (req.client?.clientPhone) {
      const account = await clientModel.findClientAccountByPhone(req.client.clientPhone);
      const existing = account ? await clientModel.findClient({ albumId: album.id, clientAccountId: account.id }) : null;
      if (existing) {
        if (!existing.access_key_hash) {
          await clientModel.claimAccessKey(existing.id, device.hash);
          const reread = await clientModel.findClient({ albumId: album.id, clientAccountId: account.id });
          identityVerified = hashesEqual(reread?.access_key_hash, device.hash);
        } else {
          identityVerified = hashesEqual(existing.access_key_hash, device.hash);
        }
      }
    }

    req.clientAccess = {
      album,
      invite,
      permissions: resolvePermissions(album, invite),
      deviceKeyHash: device.hash,
      identityVerified,
    };
    next();
  } catch (error) {
    next(error);
  }
}

const DENIED_MESSAGE = {
  can_select: "Album này không cho phép chọn ảnh.",
  can_comment: "Album này không cho phép ghi chú chỉnh sửa.",
  can_face_search: "Album này không bật tìm ảnh bằng khuôn mặt.",
  download: "Bạn chưa được cấp quyền tải loại ảnh này.",
};

/** check: (permissions, req) => boolean */
function requirePermission(check, messageKey) {
  return (req, res, next) => {
    const permissions = req.clientAccess?.permissions;
    if (!permissions || !check(permissions, req)) {
      return res.status(403).json({ error: "PERMISSION_DENIED", message: DENIED_MESSAGE[messageKey] ?? DENIED_MESSAGE.download });
    }
    next();
  };
}

/** Chặn thao tác trên dữ liệu cá nhân của khách khi danh tính chưa xác thực trên thiết bị này. */
function requireVerifiedIdentity(req, res, next) {
  if (req.clientAccess?.identityVerified === false) {
    return res.status(403).json({
      error: "DEVICE_NOT_VERIFIED",
      message:
        "Số điện thoại này đã được dùng trên một thiết bị khác. Bạn vẫn xem được ảnh; để chọn ảnh hay ghi chú, hãy mở link mời cá nhân hoặc nhờ nhiếp ảnh gia cho phép thiết bị mới.",
    });
  }
  next();
}

module.exports = { attachClientAccess, requirePermission, requireVerifiedIdentity };
