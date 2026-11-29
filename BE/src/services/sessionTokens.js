// Phiên đăng nhập của PTG (JWT trong cookie httpOnly session_token).
//  - role = "photographer": token khách (role "client") dùng chung JWT_SECRET không còn lọt
//    qua requireAuth của trang quản trị.
//  - Chỉ chấp nhận HS256 (chặn đổi thuật toán).
//  - jti + danh sách thu hồi trong Redis: "Đăng xuất" vô hiệu hoá ĐÚNG token đó phía server
//    (trước đây chỉ xoá cookie — ai đã sao được token vẫn dùng tiếp tới 7 ngày).
//  - sv (session_version): "Đăng xuất mọi thiết bị" tăng số này -> mọi token cũ hết hiệu lực.
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const pool = require("../config/db");
const redis = require("../config/redis");

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const VERSION_CACHE_MS = 30_000;
const versionCache = new Map();

function signPhotographerSession(photographer) {
  return jwt.sign(
    {
      photographerId: photographer.id,
      email: photographer.email,
      role: "photographer",
      sv: photographer.session_version ?? 1,
    },
    process.env.JWT_SECRET,
    { algorithm: "HS256", expiresIn: SESSION_TTL_SECONDS, jwtid: crypto.randomUUID() }
  );
}

function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
  };
}

async function currentSessionVersion(photographerId) {
  const cached = versionCache.get(photographerId);
  if (cached && Date.now() - cached.at < VERSION_CACHE_MS) return cached.version;
  const result = await pool.query("SELECT session_version FROM photographers WHERE id = $1", [photographerId]);
  const version = result.rows[0]?.session_version ?? null;
  versionCache.set(photographerId, { version, at: Date.now() });
  return version;
}

async function isRevoked(jti) {
  if (!jti) return false;
  try {
    return (await redis.exists(`revoked_session:${jti}`)) === 1;
  } catch (error) {
    // Redis lỗi: không chặn cả trang quản trị; "đăng xuất mọi thiết bị" (sv) vẫn có hiệu lực.
    console.error("Không kiểm tra được danh sách phiên đã thu hồi:", error.message);
    return false;
  }
}

/**
 * Xác thực token phiên PTG. Trả payload hoặc null.
 * Token cũ (trước đợt sửa này) không có role/sv: coi như role photographer, sv = 1.
 */
async function verifyPhotographerSession(token) {
  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
  } catch {
    return null;
  }
  if (!payload.photographerId || (payload.role && payload.role !== "photographer")) return null;
  const version = await currentSessionVersion(payload.photographerId);
  if (version === null || (payload.sv ?? 1) !== version) return null;
  if (await isRevoked(payload.jti)) return null;
  return payload;
}

/** Đăng xuất thiết bị hiện tại: thu hồi đúng token này tới khi nó tự hết hạn. */
async function revokeSession(payload) {
  if (!payload?.jti || !payload.exp) return;
  const ttl = payload.exp - Math.floor(Date.now() / 1000);
  if (ttl > 0) await redis.set(`revoked_session:${payload.jti}`, "1", "EX", ttl).catch(() => {});
}

/** Đăng xuất mọi thiết bị. */
async function bumpSessionVersion(photographerId) {
  const result = await pool.query(
    "UPDATE photographers SET session_version = session_version + 1, updated_at = now() WHERE id = $1 RETURNING session_version",
    [photographerId]
  );
  versionCache.delete(photographerId);
  return result.rows[0]?.session_version ?? null;
}

module.exports = {
  signPhotographerSession,
  sessionCookieOptions,
  verifyPhotographerSession,
  revokeSession,
  bumpSessionVersion,
  SESSION_TTL_SECONDS,
};
