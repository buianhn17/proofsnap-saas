// Security sprint — header bảo mật cho mọi response của API (không thêm dependency helmet).
// Ảnh /view, /download... đã có Cross-Origin-Resource-Policy riêng (utils/imageHeaders.js).
function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  // API chỉ trả JSON/ảnh/file — không cần chạy script hay bị nhúng khung. Swagger UI cần script
  // nên bỏ qua đường dẫn tài liệu.
  if (!req.path.startsWith("/api-docs")) {
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  }
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
}

module.exports = { securityHeaders };
