// Sprint 3 — chính sách lưu trữ của album (albums.storage_policy, BE migration 015). Preview +
// thumbnail LUÔN lưu trên Drive; tuỳ album lưu thêm file gốc JPG và/hoặc RAW (thư mục con
// "_originals" của album) — để khách/editor tải bản gốc theo quyền (Sprint 4) mà PTG không
// phải giữ ổ cứng.

export type StoragePolicy = "preview_only" | "preview_jpg" | "preview_raw" | "preview_jpg_raw";

export const STORAGE_POLICIES: { id: StoragePolicy; label: string; description: string }[] = [
  {
    id: "preview_only",
    label: "Chỉ preview",
    description: "Chỉ lưu JPG đã nén + thumbnail. Nhẹ nhất — file gốc vẫn ở máy bạn.",
  },
  {
    id: "preview_jpg",
    label: "Preview + JPG gốc",
    description: "Lưu thêm file JPG gốc chưa nén (thường 8-25 MB/ảnh).",
  },
  {
    id: "preview_raw",
    label: "Preview + RAW",
    description: "Lưu thêm file RAW (thường 25-80 MB/ảnh) — sao lưu, giao cho editor hậu kỳ.",
  },
  {
    id: "preview_jpg_raw",
    label: "Preview + JPG + RAW",
    description: "Lưu đủ cả JPG gốc lẫn RAW. Tốn dung lượng Drive nhất.",
  },
];

export function storagePolicyLabel(policy: StoragePolicy | undefined): string {
  return STORAGE_POLICIES.find((p) => p.id === policy)?.label ?? "Chỉ preview";
}

export function policyStoresJpg(policy: StoragePolicy | undefined): boolean {
  return policy === "preview_jpg" || policy === "preview_jpg_raw";
}

export function policyStoresRaw(policy: StoragePolicy | undefined): boolean {
  return policy === "preview_raw" || policy === "preview_jpg_raw";
}

/** Ước lượng dung lượng 1 bản preview theo cạnh dài (byte) — đủ để cảnh báo Drive sắp đầy. */
export function estimatePreviewBytes(maxLongEdgePx: number, jpegQuality: number): number {
  const pixels = maxLongEdgePx * maxLongEdgePx * (2 / 3);
  const bitsPerPixel = jpegQuality >= 90 ? 3 : jpegQuality >= 80 ? 2 : 1.4;
  // + thumbnail ~60 KB
  return Math.round((pixels * bitsPerPixel) / 8) + 60_000;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
