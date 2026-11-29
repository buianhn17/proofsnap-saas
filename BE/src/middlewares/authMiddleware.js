const { verifyPhotographerSession } = require("../services/sessionTokens");

async function requireAuth(req, res, next) {
  const token = req.cookies?.session_token;
  if (!token) {
    return res.status(401).json({ error: "Chưa đăng nhập" });
  }
  try {
    const payload = await verifyPhotographerSession(token);
    if (!payload) {
      return res.status(401).json({ error: "Phiên đăng nhập không hợp lệ hoặc đã hết hạn" });
    }
    req.photographer = payload; // { photographerId, email, role, sv, jti, exp }
    next();
  } catch (error) {
    next(error);
  }
}

module.exports = { requireAuth };
