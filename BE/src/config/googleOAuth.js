const { google } = require("googleapis");

const requiredOAuthConfig = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REDIRECT_URI",
];
const missingOAuthConfig = requiredOAuthConfig.filter((key) => !process.env[key]);
const isGoogleOAuthConfigured = missingOAuthConfig.length === 0;

if (missingOAuthConfig.length > 0) {
  console.warn(
    `Google OAuth chưa được cấu hình đầy đủ: thiếu ${missingOAuthConfig.join(", ")}`
  );
}

/**
 * OAuth2 client MỚI cho mỗi lượt đăng nhập. Trước đây dùng 1 client chung cho cả server rồi
 * gọi setCredentials(tokens) lên nó: 2 PTG đăng nhập cùng lúc có thể đọc userinfo bằng token
 * của nhau -> nhận phiên của TÀI KHOẢN NGƯỜI KHÁC. Client riêng thì không chia sẻ trạng thái.
 */
function createOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}

const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

// Dùng drive.file thay vì drive đầy đủ: chỉ truy cập file/folder do chính app
// tạo ra trên Drive của PTG, không đụng tới các file khác đã có sẵn — an toàn
// hơn cho dữ liệu cá nhân của PTG mà vẫn đủ quyền cho tính năng tạo album/upload.
const GOOGLE_OAUTH_SCOPES = ["openid", "email", "profile", DRIVE_FILE_SCOPE];

module.exports = { createOAuthClient, GOOGLE_OAUTH_SCOPES, DRIVE_FILE_SCOPE, isGoogleOAuthConfigured };
