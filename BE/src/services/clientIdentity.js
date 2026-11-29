// Security sprint — xác thực khách trên Client Portal.
//
// Vấn đề cũ: danh tính khách = SĐT do chính khách nhập. Ai có PIN album cũng nhập SĐT của người
// khác để xem/sửa lựa chọn, ghi chú, gửi/mở lại lựa chọn, dùng đồng ý tìm khuôn mặt của họ.
//
// Sửa:
//  1) Khoá thiết bị: thiết bị đầu tiên dùng 1 SĐT trong album nhận 1 khoá ngẫu nhiên (cookie
//     httpOnly, 180 ngày); DB chỉ lưu SHA-256 của khoá (clients.access_key_hash). Thiết bị khác
//     nhập cùng SĐT chỉ được XEM ảnh, không đụng dữ liệu cá nhân, cho tới khi PTG "cho phép
//     thiết bị mới" hoặc khách vào bằng link mời gắn sẵn SĐT (PTG đã xác nhận danh tính).
//  2) PIN version: token khách mang dấu của PIN hiện tại — PTG đổi/tắt PIN thì mọi phiên vào
//     bằng PIN cũ hết hiệu lực ngay (trước đây vẫn dùng được thêm tới 12 giờ).
const crypto = require("node:crypto");

const DEVICE_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEVICE_COOKIE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Dấu của PIN hiện tại (không lộ gì về PIN — băm lại bcrypt hash). */
function pinVersion(album) {
  if (!album.pin_enabled || !album.pin_hash) return "nopin";
  return sha256(`pin:${album.pin_hash}`).slice(0, 16);
}

function deviceCookieName(albumId) {
  // Tên cookie theo album: 1 thiết bị có thể là khách của nhiều album khác nhau.
  return `lp_dk_${String(albumId).replace(/-/g, "")}`;
}

function deviceCookieOptions(albumId) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: `/api/public`,
    maxAge: DEVICE_COOKIE_MAX_AGE_MS,
  };
}

/** Khoá thiết bị của request; chưa có (hoặc sai định dạng) thì tạo mới và đặt cookie. */
function ensureDeviceKey(req, res, albumId) {
  const name = deviceCookieName(albumId);
  let key = req.cookies?.[name];
  if (!DEVICE_KEY_PATTERN.test(key ?? "")) {
    key = crypto.randomBytes(32).toString("base64url");
    res.cookie(name, key, deviceCookieOptions(albumId));
  }
  return { key, hash: sha256(key) };
}

function hashesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

module.exports = { pinVersion, ensureDeviceKey, hashesEqual, deviceCookieName, sha256 };
