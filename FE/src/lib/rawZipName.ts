// Tên file .zip RAW khi thợ bàn giao — dựng từ mẫu Studio cấu hình cho show
// (studio_shows.raw_zip_name_template, BE studioShowRules.js). Danh sách biến phải khớp BE.

export const RAW_ZIP_NAME_TOKENS = [
  { token: "ngay", label: "Ngày chụp", example: "27.11.2026" },
  { token: "tho", label: "Tên thợ", example: "Nguyễn Văn A" },
  { token: "vai_tro", label: "Vai trò", example: "Lead" },
  { token: "so_file", label: "Số file RAW", example: "850" },
  { token: "lop", label: "Lớp", example: "12A5" },
  { token: "truong", label: "Trường", example: "THPT Kim Liên" },
  { token: "ma_show", label: "Mã show", example: "KL12A5-89" },
] as const;

export type RawZipNameToken = (typeof RAW_ZIP_NAME_TOKENS)[number]["token"];
export type RawZipNameVars = Record<RawZipNameToken, string | number>;

export const DEFAULT_RAW_ZIP_NAME_TEMPLATE = "{ngay} {tho} {vai_tro} {so_file} file {lop} {truong} - RAW";

const FORBIDDEN_CHARS = '\\/:*?"<>|';
/** Ký tự Windows/macOS không cho trong tên file (kể cả ký tự điều khiển) → "-". */
function replaceForbidden(text: string): string {
  return [...text].map((ch) => (ch.charCodeAt(0) < 32 || FORBIDDEN_CHARS.includes(ch) ? "-" : ch)).join("");
}
const MAX_NAME_LENGTH = 180;

/** "2026-11-27" → "27.11.2026" (dấu "/" không dùng được trong tên file). */
export function fileSafeDate(isoDate: string): string {
  const [y, m, d] = isoDate.split("-");
  return y && m && d ? `${d}.${m}.${y}` : isoDate;
}

/** Thay biến trong mẫu, loại ký tự cấm, thêm ".zip". Biến lạ giữ nguyên dạng {x}. */
export function renderRawZipName(template: string | null | undefined, vars: Partial<RawZipNameVars>): string {
  const source = (template?.trim() || DEFAULT_RAW_ZIP_NAME_TEMPLATE).replace(/\.zip$/i, "");
  const filled = source.replace(/\{([a-z_]+)\}/g, (_whole, token: string) => {
    const value = vars[token as RawZipNameToken];
    return value === undefined || value === null || value === "" ? "" : String(value);
  });
  let name = replaceForbidden(filled.normalize("NFC"))
    .replace(/\s+/g, " ")
    .replace(/\s*-\s*-\s*/g, " - ")
    .trim()
    .replace(/^[.\s-]+|[.\s]+$/g, "");
  if (name.length > MAX_NAME_LENGTH) name = name.slice(0, MAX_NAME_LENGTH).trim();
  return `${name || "RAW"}.zip`;
}
