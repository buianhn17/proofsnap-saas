// Sprint 4 — PTG quản lý Client Gallery: link mời cá nhân, nhóm chọn ảnh, branding.
const sharp = require("sharp");
const albumModel = require("../models/albumModel");
const inviteModel = require("../models/inviteModel");
const groupModel = require("../models/selectionGroupModel");
const brandingModel = require("../models/brandingModel");
const { sanitizePermissionOverrides } = require("../services/clientPermissions");

function httpError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

async function ownedAlbum(req) {
  const album = await albumModel.findByIdForPhotographer(req.params.albumId, req.photographer.photographerId);
  if (!album) throw httpError(404, "ALBUM_NOT_FOUND", "Không tìm thấy album");
  return album;
}

function optionalText(value, field, max) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > max) throw httpError(400, "INVALID_INVITE", `${field} không hợp lệ`);
  return value.trim() || null;
}

function optionalPhone(value) {
  const phone = optionalText(value, "client_phone", 25);
  if (phone && !/^[+0-9 ()-]{8,25}$/.test(phone)) throw httpError(400, "INVALID_INVITE", "Số điện thoại không hợp lệ");
  return phone;
}

function optionalPositiveInt(value, field) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100_000) throw httpError(400, "INVALID_INVITE", `${field} phải là số nguyên dương`);
  return n;
}

function optionalFutureDate(value, field) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw httpError(400, "INVALID_INVITE", `${field} không hợp lệ`);
  return new Date(time).toISOString();
}

async function validGroupId(value, albumId) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const group = typeof value === "string" ? await groupModel.findByIdForAlbum(value, albumId).catch(() => null) : null;
  if (!group) throw httpError(400, "INVALID_INVITE", "Nhóm không thuộc album này");
  return group.id;
}

async function parseInviteBody(body, albumId, { requireLabel }) {
  const label = optionalText(body.label, "label", 120);
  if (requireLabel && !label) throw httpError(400, "INVALID_INVITE", "Cần đặt tên cho link mời (VD: Cô dâu, Gia đình nhà trai)");
  return {
    label: label ?? undefined,
    clientName: optionalText(body.client_name, "client_name", 120),
    clientPhone: optionalPhone(body.client_phone),
    groupId: await validGroupId(body.group_id, albumId),
    permissions: body.permissions === undefined ? undefined : sanitizePermissionOverrides(body.permissions),
    expiresAt: optionalFutureDate(body.expires_at, "expires_at"),
    maxUses: optionalPositiveInt(body.max_uses, "max_uses"),
  };
}

// --- Link mời ---

async function listInvites(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    res.json({ invites: await inviteModel.listForAlbum(album.id) });
  } catch (error) {
    next(error);
  }
}

async function createInvite(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const fields = await parseInviteBody(req.body || {}, album.id, { requireLabel: true });
    if (fields.expiresAt && Date.parse(fields.expiresAt) <= Date.now()) {
      throw httpError(400, "INVALID_INVITE", "Hạn dùng phải ở tương lai");
    }
    const invite = await inviteModel.createInvite({
      albumId: album.id,
      label: fields.label,
      clientName: fields.clientName ?? null,
      clientPhone: fields.clientPhone ?? null,
      groupId: fields.groupId ?? null,
      permissions: fields.permissions ?? {},
      expiresAt: fields.expiresAt ?? null,
      maxUses: fields.maxUses ?? null,
    });
    res.status(201).json({ invite });
  } catch (error) {
    next(error);
  }
}

async function updateInvite(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const fields = await parseInviteBody(req.body || {}, album.id, { requireLabel: false });
    const invite = await inviteModel.updateInvite(req.params.inviteId, album.id, fields);
    if (!invite) throw httpError(404, "INVITE_NOT_FOUND", "Không tìm thấy link mời");
    res.json({ invite });
  } catch (error) {
    next(error);
  }
}

async function revokeInvite(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const invite = await inviteModel.revokeInvite(req.params.inviteId, album.id);
    if (!invite) throw httpError(404, "INVITE_NOT_FOUND", "Không tìm thấy link mời");
    res.json({ invite });
  } catch (error) {
    next(error);
  }
}

async function removeInvite(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    if (!(await inviteModel.removeInvite(req.params.inviteId, album.id))) {
      throw httpError(404, "INVITE_NOT_FOUND", "Không tìm thấy link mời");
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}

// --- Nhóm chọn ảnh ---

function parseGroupBody(body, { requireName }) {
  const name = body.name === undefined ? undefined : typeof body.name === "string" ? body.name.trim() : "";
  if ((requireName || name !== undefined) && (!name || name.length > 80)) {
    throw httpError(400, "INVALID_GROUP", "Tên nhóm phải từ 1 đến 80 ký tự");
  }
  let maxSelectablePhotos;
  if (body.max_selectable_photos !== undefined) {
    maxSelectablePhotos = body.max_selectable_photos === null || body.max_selectable_photos === ""
      ? null
      : Number(body.max_selectable_photos);
    if (maxSelectablePhotos !== null && (!Number.isInteger(maxSelectablePhotos) || maxSelectablePhotos < 1)) {
      throw httpError(400, "INVALID_GROUP", "Hạn mức ảnh của nhóm phải là số nguyên dương");
    }
  }
  return { name, maxSelectablePhotos };
}

async function listGroups(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    res.json({ groups: await groupModel.listForAlbum(album.id) });
  } catch (error) {
    next(error);
  }
}

async function createGroup(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const fields = parseGroupBody(req.body || {}, { requireName: true });
    try {
      const group = await groupModel.createGroup({
        albumId: album.id,
        name: fields.name,
        maxSelectablePhotos: fields.maxSelectablePhotos ?? null,
      });
      res.status(201).json({ group });
    } catch (error) {
      if (error.code === "23505") throw httpError(409, "GROUP_EXISTS", "Album đã có nhóm trùng tên");
      throw error;
    }
  } catch (error) {
    next(error);
  }
}

async function updateGroup(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    const group = await groupModel.updateGroup(req.params.groupId, album.id, parseGroupBody(req.body || {}, { requireName: false }));
    if (!group) throw httpError(404, "GROUP_NOT_FOUND", "Không tìm thấy nhóm");
    res.json({ group });
  } catch (error) {
    if (error.code === "23505") return next(httpError(409, "GROUP_EXISTS", "Album đã có nhóm trùng tên"));
    next(error);
  }
}

async function removeGroup(req, res, next) {
  try {
    const album = await ownedAlbum(req);
    if (!(await groupModel.removeGroup(req.params.groupId, album.id))) {
      throw httpError(404, "GROUP_NOT_FOUND", "Không tìm thấy nhóm");
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}

// --- Branding ---

const LOGO_MAX_BYTES = 2 * 1024 * 1024;
const LOGO_MAX_EDGE_PX = 512;
const LOGO_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);

function serializeBranding(row) {
  return {
    brand_name: row.brand_name,
    accent_color: row.brand_accent_color,
    website: row.brand_website,
    contact_phone: row.brand_contact_phone,
    welcome_message: row.brand_welcome_message,
    hide_platform: row.brand_hide_platform,
    has_logo: row.has_logo,
    updated_at: row.brand_updated_at,
    display_name: row.display_name,
  };
}

async function getBranding(req, res, next) {
  try {
    res.json({ branding: serializeBranding(await brandingModel.getBranding(req.photographer.photographerId)) });
  } catch (error) {
    next(error);
  }
}

async function updateBranding(req, res, next) {
  try {
    const body = req.body || {};
    const text = (value, field, max) => {
      if (value === undefined) return undefined;
      if (value === null || value === "") return null;
      if (typeof value !== "string" || value.trim().length > max) throw httpError(400, "INVALID_BRANDING", `${field} không hợp lệ`);
      return value.trim();
    };
    const accentColor = text(body.accent_color, "accent_color", 7);
    if (accentColor && !/^#[0-9a-fA-F]{6}$/.test(accentColor)) {
      throw httpError(400, "INVALID_BRANDING", "Màu nhấn phải dạng #RRGGBB");
    }
    const website = text(body.website, "website", 200);
    if (website) {
      let url;
      try {
        url = new URL(website);
      } catch {
        url = null;
      }
      if (!url || !["http:", "https:"].includes(url.protocol)) {
        throw httpError(400, "INVALID_BRANDING", "Website phải là địa chỉ http(s) hợp lệ");
      }
    }
    const contactPhone = text(body.contact_phone, "contact_phone", 25);
    if (contactPhone && !/^[+0-9 ().-]{6,25}$/.test(contactPhone)) {
      throw httpError(400, "INVALID_BRANDING", "Số điện thoại liên hệ không hợp lệ");
    }
    if (body.hide_platform !== undefined && typeof body.hide_platform !== "boolean") {
      throw httpError(400, "INVALID_BRANDING", "hide_platform phải là true/false");
    }
    const row = await brandingModel.updateBranding(req.photographer.photographerId, {
      brandName: text(body.brand_name, "brand_name", 80),
      accentColor: accentColor === undefined ? undefined : accentColor?.toLowerCase() ?? null,
      website,
      contactPhone,
      welcomeMessage: text(body.welcome_message, "welcome_message", 1000),
      hidePlatform: body.hide_platform,
    });
    res.json({ branding: serializeBranding(row) });
  } catch (error) {
    next(error);
  }
}

/** PUT /api/branding/logo — body là ảnh thô (PNG/JPEG/WebP). Chuẩn hoá thành PNG ≤ 512px,
 * bỏ metadata — không lưu nguyên file người dùng gửi. */
async function uploadLogo(req, res, next) {
  try {
    const mime = String(req.get("content-type") ?? "").split(";")[0].trim();
    if (!LOGO_MIME.has(mime) || !Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw httpError(400, "INVALID_LOGO", "Logo phải là ảnh PNG, JPG hoặc WebP");
    }
    if (req.body.length > LOGO_MAX_BYTES) throw httpError(413, "FILE_TOO_LARGE", "Logo tối đa 2 MB");
    let png;
    try {
      png = await sharp(req.body)
        .rotate()
        .resize({ width: LOGO_MAX_EDGE_PX, height: LOGO_MAX_EDGE_PX, fit: "inside", withoutEnlargement: true })
        .png({ compressionLevel: 9 })
        .toBuffer();
    } catch {
      throw httpError(400, "INVALID_LOGO", "Không đọc được file logo");
    }
    await brandingModel.setLogo(req.photographer.photographerId, png, "image/png");
    res.json({ branding: serializeBranding(await brandingModel.getBranding(req.photographer.photographerId)) });
  } catch (error) {
    next(error);
  }
}

async function removeLogo(req, res, next) {
  try {
    await brandingModel.setLogo(req.photographer.photographerId, null, null);
    res.json({ branding: serializeBranding(await brandingModel.getBranding(req.photographer.photographerId)) });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  listInvites,
  createInvite,
  updateInvite,
  revokeInvite,
  removeInvite,
  listGroups,
  createGroup,
  updateGroup,
  removeGroup,
  getBranding,
  updateBranding,
  uploadLogo,
  removeLogo,
  serializeBranding,
};
