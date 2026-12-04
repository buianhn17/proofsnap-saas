// Sprint 3 — chuẩn hoá lỗi Google Drive thành mã lỗi ổn định cho FE (hàng đợi upload dựa vào
// mã này để quyết định: tự thử lại, tạm dừng cả hàng đợi, hay báo lỗi từng ảnh).
//
//   DRIVE_QUOTA_EXCEEDED  507  Drive của PTG hết dung lượng — dừng hàng đợi, không thử lại.
//   DRIVE_AUTH_REVOKED    424  PTG thu hồi quyền / refresh token hết hạn — cần đăng nhập lại.
//   DRIVE_SCOPE_REQUIRED  403  Thiếu quyền drive.file.
//   DRIVE_FORBIDDEN       403  Không có quyền với file (file import chưa được cấp qua Picker...).
//   DRIVE_NOT_FOUND       404  File/thư mục đã bị xoá trên Drive.
//   DRIVE_RATE_LIMITED    429  Google giới hạn tốc độ — thử lại sau Retry-After.
//   DRIVE_UNAVAILABLE     503  Lỗi 5xx / mạng tới Google — thử lại.

const NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET"]);

function driveReasons(err) {
  const reasons = [];
  const push = (value) => value && reasons.push(String(value));
  if (Array.isArray(err?.errors)) for (const item of err.errors) push(item?.reason);
  const data = err?.response?.data;
  if (data && typeof data === "object") {
    if (Array.isArray(data.error?.errors)) for (const item of data.error.errors) push(item?.reason);
    if (Array.isArray(data.error?.details)) for (const item of data.error.details) push(item?.reason);
    push(typeof data.error === "string" ? data.error : data.error?.status);
  }
  push(err?.driveReason);
  return reasons;
}

function driveStatus(err) {
  if (Number.isInteger(err?.driveStatus)) return err.driveStatus;
  if (Number.isInteger(err?.response?.status)) return err.response.status;
  if (Number.isInteger(err?.status)) return err.status;
  // GaxiosError: code là số HTTP status dạng number hoặc chuỗi.
  if (err?.code !== undefined && /^\d{3}$/.test(String(err.code))) return Number(err.code);
  return null;
}

function retryAfterSeconds(err) {
  const header = err?.response?.headers?.["retry-after"] ?? err?.response?.headers?.get?.("retry-after");
  const parsed = Number(header);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 300) : null;
}

/** Lỗi có đến từ Google (Gaxios / lời gọi Drive tự viết) không. */
function looksLikeDriveError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.isDriveError) return true;
  if (err.name === "GaxiosError") return true;
  const url = err.config?.url ?? err.response?.config?.url ?? "";
  try {
    const host = new URL(url).hostname;
    return host === "googleapis.com" || host.endsWith(".googleapis.com");
  } catch {
    return false;
  }
}

/**
 * Phân loại lỗi Drive. null nếu không phải lỗi Drive (để errorMiddleware xử lý như cũ).
 * @returns {{ statusCode: number, code: string, message: string, retryable: boolean, retryAfterSeconds: number | null } | null}
 */
function classifyDriveError(err) {
  const reasons = [...driveReasons(err), ...driveReasons(err?.cause)];
  const message = String(err?.message ?? "");
  const status = driveStatus(err) ?? driveStatus(err?.cause);
  const isInvalidGrant = reasons.includes("invalid_grant") || message.includes("invalid_grant");
  const isNetwork = NETWORK_CODES.has(err?.code) || NETWORK_CODES.has(err?.cause?.code);

  if (!looksLikeDriveError(err) && !looksLikeDriveError(err?.cause) && !isInvalidGrant) return null;

  if (isInvalidGrant || status === 401) {
    // 424 chứ không phải 401: lỗi nằm ở quyền Drive của PTG, không phải phiên của người gọi —
    // Client Portal coi 401 là "phiên khách hết hạn" và sẽ đá khách ra oan.
    return {
      statusCode: 424,
      code: "DRIVE_AUTH_REVOKED",
      message: "Quyền truy cập Google Drive đã hết hạn hoặc bị thu hồi. Hãy đăng nhập Google lại.",
      retryable: false,
      retryAfterSeconds: null,
    };
  }
  if (reasons.some((reason) => reason === "storageQuotaExceeded" || reason === "STORAGE_QUOTA_EXCEEDED") || (reasons.includes("quotaExceeded") && status === 403)) {
    return {
      statusCode: 507,
      code: "DRIVE_QUOTA_EXCEEDED",
      message: "Google Drive đã hết dung lượng. Giải phóng dung lượng hoặc nâng cấp gói Google One rồi thử lại.",
      retryable: false,
      retryAfterSeconds: null,
    };
  }
  if (
    status === 429 ||
    reasons.some((reason) => ["rateLimitExceeded", "userRateLimitExceeded", "sharingRateLimitExceeded"].includes(reason))
  ) {
    return {
      statusCode: 429,
      code: "DRIVE_RATE_LIMITED",
      message: "Google Drive đang giới hạn tốc độ. Hệ thống sẽ tự thử lại.",
      retryable: true,
      retryAfterSeconds: retryAfterSeconds(err) ?? 10,
    };
  }
  if (status === 403 && message.toLowerCase().includes("insufficient authentication scopes")) {
    return {
      statusCode: 403,
      code: "DRIVE_SCOPE_REQUIRED",
      message: "Google Drive chưa được cấp quyền đầy đủ. Hãy đăng nhập Google lại để cấp quyền Drive.",
      retryable: false,
      retryAfterSeconds: null,
    };
  }
  if (status === 403) {
    return {
      statusCode: 403,
      code: "DRIVE_FORBIDDEN",
      message: "LensProof không có quyền với file này trên Google Drive.",
      retryable: false,
      retryAfterSeconds: null,
    };
  }
  if (status === 404) {
    return {
      statusCode: 404,
      code: "DRIVE_NOT_FOUND",
      message: "Không tìm thấy file hoặc thư mục trên Google Drive (có thể đã bị xoá).",
      retryable: false,
      retryAfterSeconds: null,
    };
  }
  if (isNetwork || status === null || status >= 500 || status === 408) {
    return {
      statusCode: 503,
      code: "DRIVE_UNAVAILABLE",
      message: "Không kết nối được Google Drive. Hệ thống sẽ tự thử lại.",
      retryable: true,
      retryAfterSeconds: retryAfterSeconds(err) ?? 5,
    };
  }
  return {
    statusCode: 502,
    code: "DRIVE_ERROR",
    message: `Google Drive trả lỗi${status ? ` ${status}` : ""}.`,
    retryable: false,
    retryAfterSeconds: null,
  };
}

/** Lỗi "giả" cho các lời gọi Drive tự viết bằng fetch (phiên resumable). */
function driveHttpError(status, body, headers) {
  const error = new Error(`Google Drive trả lỗi ${status}${body ? `: ${String(body).slice(0, 300)}` : ""}`);
  error.isDriveError = true;
  error.driveStatus = status;
  try {
    const parsed = JSON.parse(body);
    error.driveReason = parsed?.error?.errors?.[0]?.reason ?? parsed?.error?.status;
    error.response = { status, data: parsed, headers: { "retry-after": headers?.get?.("retry-after") } };
  } catch {
    error.response = { status, headers: { "retry-after": headers?.get?.("retry-after") } };
  }
  return error;
}

const { setTimeout: sleep } = require("node:timers/promises");

/**
 * Chạy 1 lời gọi Drive, tự thử lại khi lỗi tạm thời (429, 5xx, rớt mạng) với backoff luỹ
 * thừa + jitter. Lỗi không thử lại được (hết dung lượng, mất quyền...) ném ra ngay.
 */
async function withDriveRetry(fn, { attempts = 3, baseDelayMs = 500, maxDelayMs = 8000, signal } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (error) {
      signal?.throwIfAborted();
      const info = classifyDriveError(error);
      if (!info?.retryable || attempt >= attempts) throw error;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const hinted = info.code === "DRIVE_RATE_LIMITED" && info.retryAfterSeconds ? info.retryAfterSeconds * 1000 : 0;
      await sleep(Math.min(maxDelayMs, Math.max(backoff, hinted)) * (0.75 + Math.random() * 0.5), undefined, { signal });
    }
  }
}

module.exports = { classifyDriveError, driveHttpError, withDriveRetry };
