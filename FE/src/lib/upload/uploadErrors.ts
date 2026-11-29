// Sprint 3 — hàng đợi upload quyết định làm gì với 1 lỗi: tự thử lại (có backoff), tạm dừng CẢ
// hàng đợi (Drive hết dung lượng, mất quyền Google, mất mạng — thử ảnh khác cũng vô ích), hay
// đánh dấu lỗi riêng ảnh đó (dữ liệu sai, định dạng không hỗ trợ). Mã lỗi Drive do BE chuẩn
// hoá (BE/src/utils/driveErrors.js).

import axios from "axios";

export type UploadFailure =
  | { action: "retry"; code: string; retryAfterMs: number | null }
  | { action: "pause"; reason: "quota" | "auth" | "offline"; code: string; message: string }
  | { action: "fail"; code: string; message: string };

const PAUSE_CODES: Record<string, "quota" | "auth"> = {
  DRIVE_QUOTA_EXCEEDED: "quota",
  DRIVE_AUTH_REVOKED: "auth",
  DRIVE_SCOPE_REQUIRED: "auth",
};

export const PAUSE_MESSAGE: Record<"quota" | "auth" | "offline", string> = {
  quota: "Google Drive đã hết dung lượng — giải phóng dung lượng hoặc nâng cấp gói, rồi bấm Tiếp tục.",
  auth: "Quyền truy cập Google Drive đã hết hạn — đăng nhập Google lại, rồi bấm Tiếp tục.",
  offline: "Mất kết nối mạng — hàng đợi sẽ tự chạy tiếp khi có mạng lại.",
};

function retryAfterMs(header: unknown): number | null {
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 300) * 1000 : null;
}

export function classifyUploadError(err: unknown, isOnline = true): UploadFailure {
  if (!isOnline) return { action: "pause", reason: "offline", code: "OFFLINE", message: PAUSE_MESSAGE.offline };
  if (!axios.isAxiosError(err)) {
    const message = err instanceof Error ? err.message : "Lỗi không xác định";
    return { action: "fail", code: "CLIENT_ERROR", message };
  }
  if (axios.isCancel(err)) return { action: "fail", code: "CANCELLED", message: "Đã huỷ" };
  if (!err.response) return { action: "retry", code: "NETWORK", retryAfterMs: null };

  const { status, data, headers } = err.response;
  const code = typeof data?.error === "string" ? data.error : `HTTP_${status}`;
  const message = typeof data?.message === "string" ? data.message : err.message;
  const pauseReason = PAUSE_CODES[code];
  if (pauseReason) return { action: "pause", reason: pauseReason, code, message: PAUSE_MESSAGE[pauseReason] };
  if (status === 401) return { action: "pause", reason: "auth", code, message: "Phiên đăng nhập đã hết hạn — đăng nhập lại rồi bấm Tiếp tục." };
  if (status >= 500 || status === 408 || status === 429 || data?.retryable === true) {
    return { action: "retry", code, retryAfterMs: retryAfterMs(headers?.["retry-after"]) };
  }
  return { action: "fail", code, message };
}

export const MAX_ATTEMPTS = 8;
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 120_000;

/** Backoff luỹ thừa có jitter (±25%): 2s, 4s, 8s... tối đa 2 phút; ưu tiên Retry-After của server. */
export function retryDelayMs(attempt: number, retryAfter: number | null, random = Math.random): number {
  const exponential = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1));
  const base = Math.max(exponential, retryAfter ?? 0);
  return Math.round(Math.min(MAX_DELAY_MS, base) * (0.75 + random() * 0.5));
}
