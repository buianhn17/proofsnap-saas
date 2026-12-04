// Phiên đăng nhập của PTG (JWT trong cookie httpOnly session_token).
//  - role = "photographer": token khách (role "client") dùng chung JWT_SECRET không còn lọt
//    qua requireAuth của trang quản trị.
//  - Chỉ chấp nhận HS256 (chặn đổi thuật toán).
//  - jti + danh sách thu hồi trong PostgreSQL: "Đăng xuất" vô hiệu hoá ĐÚNG token đó phía server
//    (trước đây chỉ xoá cookie — ai đã sao được token vẫn dùng tiếp tới 7 ngày).
//  - sv (session_version): "Đăng xuất mọi thiết bị" tăng số này -> mọi token cũ hết hiệu lực.
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const pool = require("../config/db");
const redis = require("../config/redis");

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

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

// Redis retains the revocations written by older deployments until their original TTL.
async function wasRevokedBeforeMigration(jti) {
  if (!jti || redis.status !== "ready") return false;
  try {
    return (await redis.exists(`revoked_session:${jti}`)) === 1;
  } catch {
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
  const { rows: [session] } = await pool.query(
    `SELECT session_version,
            EXISTS (SELECT 1 FROM revoked_photographer_sessions WHERE jti = $2 AND expires_at > now()) AS revoked
       FROM photographers WHERE id = $1`,
    [payload.photographerId, payload.jti ?? null]
  );
  if (!session || (payload.sv ?? 1) !== session.session_version || session.revoked) return null;
  if (await wasRevokedBeforeMigration(payload.jti)) return null;
  return payload;
}

/** Đăng xuất thiết bị hiện tại: thu hồi đúng token này tới khi nó tự hết hạn. */
async function revokeSession(payload) {
  if (!payload?.jti || !payload.exp) return;
  if (payload.exp <= Math.floor(Date.now() / 1000)) return;
  await pool.query(
    `INSERT INTO revoked_photographer_sessions (jti, expires_at)
     VALUES ($1, to_timestamp($2)) ON CONFLICT (jti) DO NOTHING`,
    [payload.jti, payload.exp]
  );
}

async function purgeExpiredRevocations() {
  await pool.query("DELETE FROM revoked_photographer_sessions WHERE expires_at <= now()");
}

/** Đăng xuất mọi thiết bị. */
async function bumpSessionVersion(photographerId) {
  const result = await pool.query(
    "UPDATE photographers SET session_version = session_version + 1, updated_at = now() WHERE id = $1 RETURNING session_version",
    [photographerId]
  );
  return result.rows[0]?.session_version ?? null;
}

module.exports = {
  signPhotographerSession,
  sessionCookieOptions,
  verifyPhotographerSession,
  revokeSession,
  purgeExpiredRevocations,
  bumpSessionVersion,
  SESSION_TTL_SECONDS,
};
