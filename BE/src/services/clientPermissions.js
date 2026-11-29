// Sprint 4 — quyền của khách trên Client Portal. 3 tầng, tầng sau ghi đè tầng trước:
//   1) mặc định theo loại album (album_type)
//   2) albums.client_permissions — PTG chỉnh riêng cho album
//   3) album_invites.permissions — PTG chỉnh riêng cho 1 link mời (VD cô dâu được tải RAW,
//      khách mời thì không)
// Quyền tải còn bị chặn bởi 2 điều kiện ngoài: PTG chưa "mở khoá tải" (download_zip_unlocked)
// thì không tải gì được; album không lưu loại file đó (storage_policy) thì không có gì để tải.

const ALBUM_TYPES = ["proofing", "delivery", "event"];

const BOOLEAN_KEYS = [
  "can_select", // thả tim / chọn ảnh
  "can_comment", // khoanh vùng + ghi chú chỉnh sửa
  "can_face_search", // tìm ảnh bằng khuôn mặt
  "download_preview", // JPG đã nén (bản xem), không watermark
  "download_jpg", // JPG gốc
  "download_raw", // RAW gốc
  "download_final", // bản hậu kỳ (Sprint 5)
];
const SCOPE_VALUES = ["selected", "all"];

const TYPE_DEFAULTS = {
  // Album chọn ảnh: khách chọn + ghi chú, chỉ tải bản hoàn thiện của ảnh mình đã chọn.
  proofing: {
    can_select: true,
    can_comment: true,
    can_face_search: true,
    download_preview: false,
    download_jpg: false,
    download_raw: false,
    download_final: true,
    download_scope: "selected",
  },
  // Album giao ảnh: không chọn nữa, tải toàn bộ.
  delivery: {
    can_select: false,
    can_comment: false,
    can_face_search: true,
    download_preview: true,
    download_jpg: true,
    download_raw: false,
    download_final: true,
    download_scope: "all",
  },
  // Album sự kiện: nhiều khách, tìm ảnh của mình bằng khuôn mặt, tim = "yêu thích", tải preview.
  event: {
    can_select: true,
    can_comment: false,
    can_face_search: true,
    download_preview: true,
    download_jpg: false,
    download_raw: false,
    download_final: false,
    download_scope: "all",
  },
};

const PERMISSION_KEYS = [...BOOLEAN_KEYS, "download_scope"];

function permissionError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = "INVALID_PERMISSIONS";
  return error;
}

/**
 * Chuẩn hoá object ghi đè quyền từ request: chỉ nhận key đã biết, đúng kiểu. null/undefined
 * ở 1 key = bỏ ghi đè (dùng giá trị tầng dưới).
 */
function sanitizePermissionOverrides(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw permissionError("permissions phải là object");
  const result = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!PERMISSION_KEYS.includes(key)) throw permissionError(`Quyền không tồn tại: ${key}`);
    if (raw === null || raw === undefined) continue;
    if (key === "download_scope") {
      if (!SCOPE_VALUES.includes(raw)) throw permissionError("download_scope phải là selected hoặc all");
    } else if (typeof raw !== "boolean") {
      throw permissionError(`${key} phải là true/false`);
    }
    result[key] = raw;
  }
  return result;
}

function pickKnown(object) {
  const result = {};
  for (const key of PERMISSION_KEYS) if (object && object[key] !== undefined) result[key] = object[key];
  return result;
}

/** Quyền hiệu lực của 1 khách. */
function resolvePermissions(album, invite = null) {
  const base = TYPE_DEFAULTS[album.album_type] ?? TYPE_DEFAULTS.proofing;
  const permissions = { ...base, ...pickKnown(album.client_permissions), ...pickKnown(invite?.permissions) };
  const policy = album.storage_policy ?? "preview_only";
  const storesJpg = policy === "preview_jpg" || policy === "preview_jpg_raw";
  const storesRaw = policy === "preview_raw" || policy === "preview_jpg_raw";
  const unlocked = album.download_zip_unlocked === true;
  return {
    ...permissions,
    // Quyền tải THỰC SỰ dùng được ngay lúc này (FE dùng để hiện/ẩn nút).
    downloads: {
      unlocked,
      preview: unlocked && permissions.download_preview,
      jpg: unlocked && permissions.download_jpg && storesJpg,
      raw: unlocked && permissions.download_raw && storesRaw,
      final: unlocked && permissions.download_final,
      scope: permissions.download_scope,
    },
    // Album vị thành niên tắt tìm khuôn mặt tuyệt đối (L7), bất kể quyền. Giữ riêng quyền PTG cấu
    // hình để route chỉ chặn theo cấu hình — lý do vị thành niên do controller trả mã lỗi riêng.
    can_face_search: permissions.can_face_search && album.is_minor_album !== true,
    face_search_configured: permissions.can_face_search,
  };
}

module.exports = {
  ALBUM_TYPES,
  PERMISSION_KEYS,
  TYPE_DEFAULTS,
  sanitizePermissionOverrides,
  resolvePermissions,
};
