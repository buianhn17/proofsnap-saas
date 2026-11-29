// Đồng bộ giờ nhiều máy ảnh (Sprint 1 – Image Engine). Đồng hồ các thân máy trong 1 buổi chụp
// thường lệch nhau vài giây tới vài giờ (quên chỉnh giờ, máy mượn còn múi giờ cũ) — sắp ảnh
// theo giờ EXIF thô làm đảo lộn thứ tự và gom sai buổi chụp/burst. PTG đặt độ lệch cho từng
// máy; giờ đã đồng bộ = giờ EXIF gốc + độ lệch. BE lưu cả 2 (photos.exif_captured_at và
// captured_at) nên chỉnh lại sau khi upload vẫn được (GET/PATCH /api/albums/:id/cameras).

export interface CameraIdentity {
  cameraMake: string | null;
  cameraModel: string | null;
  cameraSerial: string | null;
}

/** Độ lệch giờ theo camera key, đơn vị giây (âm = máy chạy nhanh, phải lùi lại). */
export type CameraOffsets = Record<string, number>;

export interface CameraGroup {
  key: string;
  label: string;
  photoCount: number;
  /** ms epoch theo giờ GỐC của máy (chưa cộng độ lệch); null nếu không ảnh nào có EXIF giờ. */
  firstCapturedMs: number | null;
  lastCapturedMs: number | null;
}

/** Giới hạn khớp với BE (MAX_CAMERA_OFFSET_SECONDS ở photoController.js). */
export const MAX_CAMERA_OFFSET_SECONDS = 7 * 24 * 60 * 60;

/** Khoá nhóm thân máy — PHẢI khớp cột sinh photos.camera_key ở BE (migration 014). */
export function cameraKeyOf(camera: CameraIdentity): string {
  return `${camera.cameraMake ?? ""}|${camera.cameraModel ?? ""}|${camera.cameraSerial ?? ""}`;
}

export const UNKNOWN_CAMERA_KEY = "||";

/** "Canon EOS R6 · #…8901". Model thường đã chứa tên hãng ("Canon EOS R6") thì không lặp. */
export function cameraLabel(camera: CameraIdentity): string {
  const make = camera.cameraMake?.trim() ?? "";
  const model = camera.cameraModel?.trim() ?? "";
  const makeWord = make.split(" ")[0] ?? "";
  let name = model;
  if (!name) name = make;
  else if (make && !model.toLowerCase().startsWith(makeWord.toLowerCase())) name = `${make} ${model}`;
  if (!name) name = "Không rõ máy ảnh";
  const serial = camera.cameraSerial?.trim();
  return serial ? `${name} · #…${serial.slice(-4)}` : name;
}

export function syncedTimestampMs(
  originalMs: number | null,
  key: string,
  offsets: CameraOffsets
): number | null {
  if (originalMs === null) return null;
  return originalMs + (offsets[key] ?? 0) * 1000;
}

/** Gom ảnh theo thân máy, sắp theo ảnh chụp sớm nhất. */
export function summarizeCameras(
  photos: { camera: CameraIdentity; capturedAtMs: number | null }[]
): CameraGroup[] {
  const groups = new Map<string, CameraGroup>();
  for (const photo of photos) {
    const key = cameraKeyOf(photo.camera);
    let group = groups.get(key);
    if (!group) {
      group = { key, label: cameraLabel(photo.camera), photoCount: 0, firstCapturedMs: null, lastCapturedMs: null };
      groups.set(key, group);
    }
    group.photoCount += 1;
    const ms = photo.capturedAtMs;
    if (ms !== null) {
      if (group.firstCapturedMs === null || ms < group.firstCapturedMs) group.firstCapturedMs = ms;
      if (group.lastCapturedMs === null || ms > group.lastCapturedMs) group.lastCapturedMs = ms;
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      (a.firstCapturedMs ?? Number.MAX_SAFE_INTEGER) - (b.firstCapturedMs ?? Number.MAX_SAFE_INTEGER) ||
      a.key.localeCompare(b.key)
  );
}

/**
 * Đọc độ lệch PTG gõ vào: "90" (giây), "+1:30" (phút:giây), "-2:00:05" (giờ:phút:giây).
 * null nếu sai định dạng hoặc vượt ±7 ngày.
 */
export function parseOffsetInput(text: string): number | null {
  const match = /^\s*([+-]?)\s*(\d+)(?::(\d{1,2}))?(?::(\d{1,2}))?\s*$/.exec(text);
  if (!match) return null;
  const [, sign, a, b, c] = match;
  let seconds: number;
  if (c !== undefined) {
    if (Number(b) >= 60 || Number(c) >= 60) return null;
    seconds = Number(a) * 3600 + Number(b) * 60 + Number(c);
  } else if (b !== undefined) {
    if (Number(b) >= 60) return null;
    seconds = Number(a) * 60 + Number(b);
  } else {
    seconds = Number(a);
  }
  if (seconds > MAX_CAMERA_OFFSET_SECONDS) return null;
  return sign === "-" ? -seconds : seconds;
}

/** 90 -> "+1:30", -7205 -> "-2:00:05", 0 -> "0". */
export function formatOffset(seconds: number): string {
  if (seconds === 0) return "0";
  const sign = seconds < 0 ? "-" : "+";
  const total = Math.abs(Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${sign}${h}:${pad(m)}:${pad(s)}` : `${sign}${m}:${pad(s)}`;
}
