// Sprint 3 — ghép file trong hàng đợi upload và xác định file gốc cần lưu lên Drive.
import { baseNameOf, isJpegFileName, isRawFileName } from "../photoFormats";
import { policyStoresJpg, policyStoresRaw, type StoragePolicy } from "../storagePolicy";
import type { OriginalKind } from "./resumableUpload";

export interface PairedFiles {
  file: File;
  rawFile?: File;
}

/** Ghép file chọn từ hộp thoại/kéo-thả: JPG + RAW cùng tên = 1 ảnh (RAW đi kèm). */
export function pairSelectedFiles(files: File[]): PairedFiles[] {
  const groups = new Map<string, { jpg?: File; raw?: File; extra: File[] }>();
  for (const file of files) {
    const isJpg = isJpegFileName(file.name);
    const isRaw = isRawFileName(file.name);
    if (!isJpg && !isRaw) continue;
    const key = baseNameOf(file.name).toLowerCase();
    const group = groups.get(key) ?? { extra: [] };
    if (isJpg && !group.jpg) group.jpg = file;
    else if (isRaw && !group.raw) group.raw = file;
    else group.extra.push(file);
    groups.set(key, group);
  }
  const items: PairedFiles[] = [];
  for (const group of groups.values()) {
    if (group.jpg) items.push(group.raw ? { file: group.jpg, rawFile: group.raw } : { file: group.jpg });
    else if (group.raw) items.push({ file: group.raw });
    for (const extra of group.extra) items.push({ file: extra });
  }
  return items;
}

/** File gốc cần upload của 1 ảnh theo chính sách lưu trữ của album. */
export function originalsFor(item: PairedFiles, policy: StoragePolicy | undefined): { kind: OriginalKind; file: File }[] {
  const result: { kind: OriginalKind; file: File }[] = [];
  if (policyStoresJpg(policy) && isJpegFileName(item.file.name)) result.push({ kind: "jpg", file: item.file });
  const raw = isRawFileName(item.file.name) ? item.file : item.rawFile;
  if (policyStoresRaw(policy) && raw) result.push({ kind: "raw", file: raw });
  return result;
}
