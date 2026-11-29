// Sprint 4 — Client Gallery phía khách: branding (công khai, hiện cả ở trang nhập PIN), link
// mời cá nhân (vào thẳng album không cần PIN), tải file theo quyền (preview / JPG / RAW).
const jwt = require("jsonwebtoken");
const pool = require("../config/db");
const albumModel = require("../models/albumModel");
const photoModel = require("../models/photoModel");
const clientModel = require("../models/clientModel");
const inviteModel = require("../models/inviteModel");
const brandingModel = require("../models/brandingModel");
const selectionGroupModel = require("../models/selectionGroupModel");
const { resolvePermissions } = require("../services/clientPermissions");
const { downloadFileStream } = require("../services/googleDriveService");
const { streamFilesAsZip, zipEntryName, attachmentHeader } = require("../services/zipStreamService");
const { setImageResourcePolicy } = require("../utils/imageHeaders");
const { ensureDeviceKey } = require("../services/clientIdentity");

function httpError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

// --- Branding ---

function publicBranding(album, row) {
  if (!row) return null;
  return {
    album_id: album.id,
    album_name: album.name,
    brand_name: row.brand_name || row.display_name || null,
    accent_color: row.brand_accent_color,
    website: row.brand_website,
    contact_phone: row.brand_contact_phone,
    // Lời chào riêng của album ưu tiên hơn lời chào chung của PTG.
    welcome_message: album.welcome_message || row.brand_welcome_message || null,
    hide_platform: row.brand_hide_platform === true,
    logo_url: row.has_logo
      ? `/api/public/albums/${album.id}/branding/logo?v=${new Date(row.brand_updated_at ?? 0).getTime()}`
      : null,
  };
}

/** GET /api/public/albums/:albumId/branding — không cần phiên (trang nhập PIN cũng dùng). */
async function getBranding(req, res, next) {
  try {
    const album = await albumModel.findPublicById(req.params.albumId);
    if (!album || album.status !== "active") throw httpError(404, "ALBUM_NOT_FOUND", "Không tìm thấy album");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({ branding: publicBranding(album, await brandingModel.getBranding(album.photographer_id)) });
  } catch (error) {
    next(error);
  }
}

async function getLogo(req, res, next) {
  setImageResourcePolicy(res);
  try {
    const album = await albumModel.findPublicById(req.params.albumId);
    if (!album || album.status !== "active") throw httpError(404, "ALBUM_NOT_FOUND", "Không tìm thấy album");
    const logo = await brandingModel.getLogo(album.photographer_id);
    if (!logo) throw httpError(404, "LOGO_NOT_FOUND", "Nhiếp ảnh gia chưa đặt logo");
    res.setHeader("Content-Type", logo.brand_logo_mime);
    // URL có ?v=<thời điểm cập nhật> nên cache dài được.
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(logo.brand_logo);
  } catch (error) {
    next(error);
  }
}

// --- Link mời cá nhân ---

function inviteState(invite) {
  if (!invite) return "not_found";
  if (invite.revoked_at) return "revoked";
  if (invite.expires_at && new Date(invite.expires_at) <= new Date()) return "expired";
  if (invite.max_uses !== null && invite.use_count >= invite.max_uses) return "used_up";
  return "ok";
}

const INVITE_ERRORS = {
  not_found: [404, "INVITE_NOT_FOUND", "Link mời không tồn tại hoặc đã bị xoá."],
  revoked: [410, "INVITE_REVOKED", "Link mời này đã bị nhiếp ảnh gia thu hồi."],
  expired: [410, "INVITE_EXPIRED", "Link mời đã hết hạn."],
  used_up: [410, "INVITE_USED_UP", "Link mời đã dùng hết số lần cho phép."],
};

async function loadInvite(token) {
  const invite = await inviteModel.findByToken(token);
  const state = inviteState(invite);
  if (state !== "ok") throw httpError(...INVITE_ERRORS[state]);
  const album = await albumModel.findPublicById(invite.album_id);
  if (!album || album.status !== "active") throw httpError(404, "ALBUM_NOT_FOUND", "Album không còn hoạt động");
  return { invite, album };
}

/** GET /api/public/invites/:token — thông tin hiển thị trước khi khách bấm "Vào album". */
async function getInvite(req, res, next) {
  try {
    const { invite, album } = await loadInvite(req.params.token);
    res.json({
      album: { id: album.id, name: album.name, is_locked: album.is_locked },
      invite: {
        label: invite.label,
        client_name: invite.client_name,
        needs_identity: !(invite.client_name && invite.client_phone),
      },
      branding: publicBranding(album, await brandingModel.getBranding(album.photographer_id)),
    });
  } catch (error) {
    next(error);
  }
}

/** POST /api/public/invites/:token/accept — tạo phiên khách (cookie) không cần PIN. */
async function acceptInvite(req, res, next) {
  try {
    const { invite, album } = await loadInvite(req.params.token);
    const body = req.body || {};
    const db = await pool.connect();
    let name;
    let phone;
    try {
      await db.query("BEGIN");
      const activeAlbum = await db.query("SELECT status FROM albums WHERE id = $1 FOR SHARE", [album.id]);
      if (activeAlbum.rows[0]?.status !== "active") {
        throw httpError(404, "ALBUM_NOT_FOUND", "Album không còn hoạt động");
      }
      const consumed = await inviteModel.consumeInvite(invite.id, db);
      if (!consumed) {
        const state = inviteState(await inviteModel.findById(invite.id, db));
        throw httpError(...(INVITE_ERRORS[state] ?? INVITE_ERRORS.used_up));
      }
      name = (consumed.client_name ?? (typeof body.name === "string" ? body.name : "")).trim();
      phone = (consumed.client_phone ?? (typeof body.phone === "string" ? body.phone : "")).trim();
      if (name.length < 1 || name.length > 120) throw httpError(400, "INVALID_CLIENT_NAME", "Vui lòng nhập họ tên");
      if (!/^[+0-9 ()-]{8,25}$/.test(phone)) throw httpError(400, "INVALID_CLIENT_PHONE", "Số điện thoại không hợp lệ");

      const account = await clientModel.findOrCreateClientAccount({ name, phone }, db);
      const device = ensureDeviceKey(req, res, album.id);
      const client = await clientModel.findOrCreateClient({
        albumId: album.id,
        clientAccountId: account.id,
        groupId: consumed.group_id,
        inviteId: consumed.id,
        accessKeyHash: device.hash,
        rebindDevice: Boolean(consumed.client_phone),
      }, db);
      if (!client) throw httpError(403, "DEVICE_NOT_VERIFIED", "Danh tính chưa được xác thực trên thiết bị này");
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      db.release();
    }

    const token = jwt.sign(
      { role: "client", albumId: album.id, clientName: name, clientPhone: phone, inviteId: invite.id },
      process.env.JWT_SECRET,
      { expiresIn: "12h" }
    );
    res.cookie("client_session_token", token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 12 * 60 * 60 * 1000,
    });
    res.json({ album_id: album.id, client: { name, phone } });
  } catch (error) {
    next(error);
  }
}

// --- Nhóm + quyền của khách hiện tại ---

/** Khách hiện tại (không tạo mới) + nhóm đang áp dụng (null = chọn cá nhân). Thiết bị chưa
 * xác thực danh tính: không đọc được dữ liệu của khách (như khách mới). */
async function currentClientAndGroup(req) {
  const { album } = req.clientAccess;
  if (req.clientAccess.identityVerified === false) return { client: null, groupId: null };
  const account = await clientModel.findClientAccountByPhone(req.client.clientPhone);
  const client = account ? await clientModel.findClient({ albumId: album.id, clientAccountId: account.id }) : null;
  const groupId = album.selection_mode === "group" ? client?.group_id ?? null : null;
  return { client, groupId };
}

/** Khách hiện tại, tạo nếu chưa có. Nhóm được gắn khi chấp nhận link mời. */
async function ensureClient(req) {
  const { album } = req.clientAccess;
  if (req.clientAccess.identityVerified === false) {
    throw httpError(403, "DEVICE_NOT_VERIFIED", "Danh tính chưa được xác thực trên thiết bị này");
  }
  const account = await clientModel.findOrCreateClientAccount({
    name: req.client.clientName,
    phone: req.client.clientPhone,
  });
  const client = await clientModel.findOrCreateClient({
    albumId: album.id,
    clientAccountId: account.id,
    accessKeyHash: req.clientAccess.deviceKeyHash,
  });
  if (!client) throw httpError(403, "DEVICE_NOT_VERIFIED", "Danh tính chưa được xác thực trên thiết bị này");
  const groupId = album.selection_mode === "group" ? client.group_id ?? null : null;
  return { client, groupId };
}

// --- Tải file theo quyền ---

const KIND_COLUMN = { preview: "drive_file_id", jpg: "original_jpg_drive_file_id", raw: "raw_drive_file_id" };

function assertKindAllowed(permissions, kind) {
  if (!KIND_COLUMN[kind]) throw httpError(400, "INVALID_DOWNLOAD_KIND", "kind phải là preview, jpg hoặc raw");
  if (!permissions.downloads.unlocked) {
    throw httpError(403, "DOWNLOAD_LOCKED", "Nhiếp ảnh gia chưa mở khoá tải ảnh cho album này");
  }
  if (!permissions.downloads[kind]) throw httpError(403, "PERMISSION_DENIED", "Bạn chưa được cấp quyền tải loại ảnh này");
}

/** Id ảnh khách được tải theo phạm vi: null = cả album. */
async function scopedPhotoIds(req) {
  if (req.clientAccess.permissions.download_scope === "all") return null;
  const { client, groupId } = await currentClientAndGroup(req);
  return client || groupId ? clientModel.listSelectedPhotoIds(client?.id ?? null, groupId) : [];
}

/** GET /:albumId/files/:photoId?kind=preview|jpg|raw — tải 1 file (không watermark). */
async function downloadFile(req, res, next) {
  setImageResourcePolicy(res);
  try {
    const kind = req.query.kind ?? "preview";
    assertKindAllowed(req.clientAccess.permissions, kind);
    const allowedIds = await scopedPhotoIds(req);
    if (allowedIds && !allowedIds.includes(req.params.photoId)) {
      throw httpError(403, "PERMISSION_DENIED", "Bạn chỉ được tải ảnh mình đã chọn");
    }
    const [photo] = await photoModel.listForZip(req.clientAccess.album.id, { kind, photoIds: [req.params.photoId] });
    if (!photo) throw httpError(404, "FILE_NOT_AVAILABLE", "Ảnh này chưa có loại file đã chọn");
    const stream = await downloadFileStream(req.clientAccess.album.photographer_id, photo.zip_drive_file_id);
    res.setHeader("Content-Type", kind === "raw" ? "application/octet-stream" : "image/jpeg");
    res.setHeader("Content-Disposition", attachmentHeader(zipEntryName(photo, kind)));
    res.setHeader("Cache-Control", "private, max-age=3600");
    stream.on("error", (err) => res.destroy(err));
    stream.pipe(res);
  } catch (error) {
    next(error);
  }
}

/** GET /:albumId/files-zip?kind=preview|jpg|raw — ZIP streaming theo quyền + phạm vi. */
async function downloadFilesZip(req, res, next) {
  try {
    const kind = req.query.kind ?? "preview";
    assertKindAllowed(req.clientAccess.permissions, kind);
    const allowedIds = await scopedPhotoIds(req);
    if (allowedIds && allowedIds.length === 0) {
      throw httpError(404, "NO_FILES_FOR_ZIP", "Bạn chưa chọn ảnh nào để tải");
    }
    const { album } = req.clientAccess;
    const photos = await photoModel.listForZip(album.id, { kind, photoIds: allowedIds });
    if (photos.length === 0) throw httpError(404, "NO_FILES_FOR_ZIP", "Không có file nào thuộc loại đã chọn");
    const label = { preview: "anh", jpg: "JPG goc", raw: "RAW" }[kind];
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", attachmentHeader(`${album.name} - ${label}.zip`));
    await streamFilesAsZip(
      res,
      album.photographer_id,
      photos.map((photo) => ({ driveFileId: photo.zip_drive_file_id, name: zipEntryName(photo, kind) }))
    );
  } catch (error) {
    if (res.headersSent) return res.destroy(error);
    next(error);
  }
}

/** Quyền + nhóm của khách hiện tại — gộp vào GET album. */
async function describeAccess(req) {
  const { album, invite, permissions } = req.clientAccess;
  const { groupId } = await currentClientAndGroup(req);
  const groupName = groupId ? (await selectionGroupModel.findById(groupId))?.name ?? null : null;
  return {
    permissions,
    album_type: album.album_type,
    selection_mode: album.selection_mode,
    group: groupId ? { id: groupId, name: groupName } : null,
    invite: invite ? { label: invite.label } : null,
    identity_verified: req.clientAccess.identityVerified !== false,
  };
}

module.exports = {
  getBranding,
  getLogo,
  getInvite,
  acceptInvite,
  downloadFile,
  downloadFilesZip,
  currentClientAndGroup,
  ensureClient,
  describeAccess,
  publicBranding,
  resolvePermissions,
};
