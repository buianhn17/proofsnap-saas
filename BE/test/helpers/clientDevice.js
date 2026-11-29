// Trình duyệt thật giữ cookie khoá thiết bị (lp_dk_<album>) giữa các request; supertest thì
// không. Test tự ký JWT khách dùng khoá CỐ ĐỊNH theo SĐT để mỗi "khách" là 1 thiết bị ổn định.
const crypto = require("node:crypto");
const { deviceCookieName } = require("../../src/services/clientIdentity");

function deviceKeyFor(phone) {
  return crypto.createHash("sha256").update(`test-device:${phone}`).digest("base64url");
}

function deviceCookie(albumId, phone) {
  return `${deviceCookieName(albumId)}=${deviceKeyFor(phone)}`;
}

/** Cookie phiên + cookie thiết bị từ response (đăng nhập bằng link mời). */
function cookiesFrom(res) {
  return res.headers["set-cookie"]
    .filter((c) => c.startsWith("client_session_token=") || c.startsWith("lp_dk_"))
    .map((c) => c.split(";")[0])
    .join("; ");
}

module.exports = { deviceKeyFor, deviceCookie, cookiesFrom };
