// Đăng nhập Google cho nhiếp ảnh gia (OAuth 2.0 Authorization Code + PKCE).
//
// Security sprint — đã sửa:
//  1) OAuth client MỚI cho mỗi request (createOAuthClient): trước đây 1 client dùng chung bị
//     setCredentials() ghi đè — 2 người đăng nhập cùng lúc có thể nhận phiên của nhau.
//  2) `state` chống CSRF đăng nhập + PKCE (S256): kẻ tấn công không thể ép nạn nhân đăng nhập
//     vào tài khoản Google của kẻ tấn công, mã `code` bị lộ cũng không đổi được token.
//  3) Kiểm tra scope thực được cấp: Google cho bỏ tick quyền Drive ở màn hình đồng ý — khi đó
//     báo rõ thay vì tạo tài khoản rồi lỗi ở mọi thao tác Drive.
//  4) Chỉ nhận email đã xác minh.
//  5) Phiên PTG có role + jti + session_version (services/sessionTokens.js).
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { google } = require("googleapis");
const {
  createOAuthClient,
  GOOGLE_OAUTH_SCOPES,
  DRIVE_FILE_SCOPE,
  isGoogleOAuthConfigured,
} = require("../config/googleOAuth");
const { encrypt } = require("../utils/crypto");
const photographerModel = require("../models/photographerModel");
const {
  signPhotographerSession,
  sessionCookieOptions,
  verifyPhotographerSession,
  revokeSession,
  bumpSessionVersion,
  SESSION_TTL_SECONDS,
} = require("../services/sessionTokens");

const FLOW_COOKIE = "oauth_flow";
const FLOW_TTL_SECONDS = 10 * 60;

function flowCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    // lax: cookie vẫn được gửi khi Google redirect (top-level GET) về callback.
    sameSite: "lax",
    path: "/api/auth",
    maxAge: FLOW_TTL_SECONDS * 1000,
  };
}

function redirectToLoginWithError(res, code) {
  const url = new URL("/admin/login", process.env.CLIENT_URL);
  url.searchParams.set("error", code);
  res.redirect(url.toString());
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// Bước 1: PTG bấm "Đăng nhập bằng Google" -> redirect sang màn hình đồng ý của Google
async function googleLogin(req, res, next) {
  try {
    if (!isGoogleOAuthConfigured) {
      return res.status(500).json({
        error: "Google OAuth chưa được cấu hình",
        detail: "Hãy điền GOOGLE_CLIENT_ID và GOOGLE_CLIENT_SECRET trong file .env",
      });
    }
    const client = createOAuthClient();
    const state = crypto.randomBytes(32).toString("base64url");
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
    // state + code_verifier nằm trong cookie httpOnly, ký bằng JWT_SECRET (không sửa được).
    const flowToken = jwt.sign({ state, cv: codeVerifier }, process.env.JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: FLOW_TTL_SECONDS,
    });
    res.cookie(FLOW_COOKIE, flowToken, flowCookieOptions());

    const url = client.generateAuthUrl({
      access_type: "offline", // bắt buộc để nhận được refresh_token
      prompt: "consent", // bắt buộc để Google luôn trả refresh_token, kể cả các lần đăng nhập sau
      scope: GOOGLE_OAUTH_SCOPES,
      include_granted_scopes: true,
      state,
      code_challenge_method: "S256",
      code_challenge: codeChallenge,
    });
    res.redirect(url);
  } catch (error) {
    next(error);
  }
}

// Bước 2: Google gọi lại endpoint này kèm ?code=...&state=...
async function googleCallback(req, res) {
  const { code, state, error: googleError } = req.query;
  const flowToken = req.cookies?.[FLOW_COOKIE];
  res.clearCookie(FLOW_COOKIE, { ...flowCookieOptions(), maxAge: undefined });

  if (googleError) return redirectToLoginWithError(res, googleError === "access_denied" ? "access_denied" : "oauth_failed");
  if (!code) return redirectToLoginWithError(res, "missing_code");

  let flow;
  try {
    flow = jwt.verify(flowToken ?? "", process.env.JWT_SECRET, { algorithms: ["HS256"] });
  } catch {
    // Không có cookie (mở callback trực tiếp / bị dụ bấm link) hoặc hết 10 phút.
    return redirectToLoginWithError(res, "invalid_state");
  }
  if (!safeEqual(flow.state, state)) return redirectToLoginWithError(res, "invalid_state");

  try {
    const client = createOAuthClient();
    const { tokens } = await client.getToken({ code, codeVerifier: flow.cv });
    const granted = String(tokens.scope ?? "").split(/\s+/);
    if (!granted.includes(DRIVE_FILE_SCOPE)) {
      return redirectToLoginWithError(res, "drive_scope_missing");
    }
    client.setCredentials(tokens);

    const oauth2 = google.oauth2({ version: "v2", auth: client });
    const { data: profile } = await oauth2.userinfo.get();
    if (!profile?.id || !profile.email || profile.verified_email === false) {
      return redirectToLoginWithError(res, "email_not_verified");
    }

    let photographer = await photographerModel.findByGoogleId(profile.id);

    if (!tokens.refresh_token && !photographer) {
      // Trường hợp hiếm: PTG đăng nhập lần đầu mà Google không trả refresh_token.
      // Thường do trình duyệt cache lại consent cũ - yêu cầu thử lại.
      return redirectToLoginWithError(res, "missing_refresh_token");
    }

    if (!photographer) {
      photographer = await photographerModel.createPhotographer({
        googleId: profile.id,
        email: profile.email,
        displayName: profile.name,
        encryptedRefreshToken: encrypt(tokens.refresh_token),
      });
    } else if (tokens.refresh_token) {
      // Có refresh_token mới -> cập nhật (VD: PTG từng thu hồi quyền rồi đăng nhập lại)
      await photographerModel.updateRefreshToken(photographer.id, encrypt(tokens.refresh_token));
    }

    res.cookie("session_token", signPhotographerSession(photographer), {
      ...sessionCookieOptions(),
      maxAge: SESSION_TTL_SECONDS * 1000,
    });
    res.redirect(new URL("/admin/dashboard", process.env.CLIENT_URL).toString());
  } catch (err) {
    if (process.env.NODE_ENV === "production") console.error("Lỗi Google OAuth callback");
    else console.error("Lỗi Google OAuth callback:", err.message);
    redirectToLoginWithError(res, "oauth_failed");
  }
}

// Trả thông tin PTG đang đăng nhập (yêu cầu qua middleware requireAuth trước)
async function me(req, res, next) {
  try {
    const photographer = await photographerModel.findById(req.photographer.photographerId);
    if (!photographer) {
      return res.status(404).json({ error: "Không tìm thấy nhiếp ảnh gia" });
    }
    res.json({
      photographer: {
        id: photographer.id,
        email: photographer.email,
        display_name: photographer.display_name,
      },
    });
  } catch (error) {
    next(error);
  }
}

/** Đăng xuất thiết bị này: xoá cookie + thu hồi token phía server. */
async function logout(req, res, next) {
  try {
    const token = req.cookies?.session_token;
    const payload = token ? await verifyPhotographerSession(token) : null;
    if (payload) {
      if (payload.jti) await revokeSession(payload);
      else await bumpSessionVersion(payload.photographerId);
    }
    res.clearCookie("session_token", sessionCookieOptions());
    res.json({ message: "Đã đăng xuất" });
  } catch (error) {
    next(error);
  }
}

/** Đăng xuất mọi thiết bị (VD nghi bị lộ phiên). */
async function logoutAll(req, res, next) {
  try {
    await bumpSessionVersion(req.photographer.photographerId);
    res.clearCookie("session_token", sessionCookieOptions());
    res.json({ message: "Đã đăng xuất khỏi mọi thiết bị" });
  } catch (error) {
    next(error);
  }
}

module.exports = { googleLogin, googleCallback, me, logout, logoutAll };
