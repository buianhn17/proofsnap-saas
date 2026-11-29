// Bàn giao Ekip — sau khi lọc ảnh, đóng gói folder RAW còn giữ thành 1 file .zip đặt cạnh folder
// JPG (JPG để nguyên). Ghi thẳng vào thư mục bàn giao bằng File System Access API, kiểm tra lại
// mục lục file zip sau khi ghi, rồi để thợ chọn giữ hay xoá folder RAW gốc.

import { listZipEntryNames } from "./crewFolderScan";
import { ensureReadWritePermission } from "./localFileActions";
import { RAW_EXTENSIONS, getExtension } from "./localFolderImport";
import { predictZipSize, writableSink, writeZip, type ZipProgress, type ZipSourceEntry } from "./zipWriter";

export interface RawPackPlan {
  folderName: string;
  entries: ZipSourceEntry[];
  rawCount: number;
  /** File khác RAW trong folder (VD .xmp của Lightroom) — vẫn được đóng gói kèm. */
  sidecarCount: number;
  sourceBytes: number;
  zipBytes: number;
}

async function collect(dir: FileSystemDirectoryHandle, prefix: string, out: ZipSourceEntry[]): Promise<void> {
  for await (const [name, handle] of dir.entries()) {
    if (name.startsWith(".") || name.startsWith("@")) continue; // .DS_Store, @eaDir…
    const path = `${prefix}/${name}`;
    if (handle.kind === "directory") {
      await collect(handle as FileSystemDirectoryHandle, path, out);
    } else {
      out.push({ name: path, file: await (handle as FileSystemFileHandle).getFile() });
    }
  }
}

/** Đọc lại folder RAW trên đĩa (ảnh loại đã bị chuyển đi) — danh sách thật sẽ được đóng gói. */
export async function planRawPack(root: FileSystemDirectoryHandle, folderName: string): Promise<RawPackPlan> {
  const dir = await root.getDirectoryHandle(folderName);
  const entries: ZipSourceEntry[] = [];
  await collect(dir, folderName, entries);
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const rawCount = entries.filter((e) => RAW_EXTENSIONS.has(getExtension(e.name))).length;
  return {
    folderName,
    entries,
    rawCount,
    sidecarCount: entries.length - rawCount,
    sourceBytes: entries.reduce((sum, e) => sum + e.file.size, 0),
    zipBytes: predictZipSize(entries),
  };
}

// So tên theo danh sách thật của thư mục thay vì thử getFileHandle(): ổ đĩa macOS/Windows mặc
// định không phân biệt hoa/thường, macOS có thể lưu tên tiếng Việt dạng NFD — "Lớp.zip" và
// "lớp.zip" là CÙNG một file, phải coi là trùng để không ghi đè.
const nameKey = (name: string) => name.normalize("NFC").toLocaleLowerCase("vi");

async function takenNames(root: FileSystemDirectoryHandle): Promise<Set<string>> {
  const names = new Set<string>();
  for await (const name of root.keys()) names.add(nameKey(name));
  return names;
}

export async function freeName(root: FileSystemDirectoryHandle, fileName: string): Promise<string> {
  const taken = await takenNames(root);
  if (!taken.has(nameKey(fileName))) return fileName;
  const stem = fileName.replace(/\.zip$/i, "");
  for (let i = 2; i < 100; i++) {
    const candidate = `${stem} (${i}).zip`;
    if (!taken.has(nameKey(candidate))) return candidate;
  }
  throw new Error(`Đã có quá nhiều file tên "${fileName}" trong thư mục.`);
}

export interface RawPackResult {
  fileName: string;
  entries: number;
  rawCount: number;
  bytes: number;
}

export async function packRawFolder(input: {
  root: FileSystemDirectoryHandle;
  plan: RawPackPlan;
  zipName: string;
  onProgress?: (p: ZipProgress) => void;
  signal?: AbortSignal;
}): Promise<RawPackResult> {
  const { root, plan } = input;
  if (plan.entries.length === 0) throw new Error(`Folder "${plan.folderName}" không còn file nào để đóng gói.`);
  if (!(await ensureReadWritePermission(root))) {
    throw new Error("Trình duyệt chưa cấp quyền ghi vào thư mục bàn giao — không tạo được file nén.");
  }
  const fileName = await freeName(root, input.zipName);
  const handle = await root.getFileHandle(fileName, { create: true });
  // createWritable ghi vào file tạm (.crswap) và chỉ thay file thật khi close() — lỗi giữa chừng
  // thì file .zip không bao giờ chứa nửa dữ liệu.
  const writable = await handle.createWritable({ keepExistingData: false });
  let result;
  try {
    result = await writeZip(writableSink(writable), plan.entries, { onProgress: input.onProgress, signal: input.signal });
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    await root.removeEntry(fileName).catch(() => {});
    if (error instanceof DOMException && error.name === "QuotaExceededError") {
      throw new Error("Ổ đĩa không đủ chỗ cho file nén. Giải phóng dung lượng (hoặc xoá thư mục ảnh loại) rồi thử lại.");
    }
    throw error;
  }

  // Kiểm tra lại: đúng dung lượng và mục lục liệt kê đủ, đúng tên mọi file đã đóng gói.
  const written = await handle.getFile();
  const names = await listZipEntryNames(written);
  const expected = plan.entries.map((e) => e.name.normalize("NFC"));
  const ok =
    written.size === result.bytes &&
    names !== null &&
    names.length === expected.length &&
    names.every((name, i) => name === expected[i]);
  if (!ok) {
    await root.removeEntry(fileName).catch(() => {});
    throw new Error("File nén vừa tạo không khớp với folder RAW (có thể ổ đĩa bị ngắt). Đã xoá bản lỗi — hãy thử lại.");
  }
  return { fileName, entries: result.entries, rawCount: plan.rawCount, bytes: result.bytes };
}

/** Xoá hẳn folder RAW gốc sau khi đã đóng gói (không vào Thùng rác — UI phải xác nhận). */
export async function deleteRawFolder(root: FileSystemDirectoryHandle, folderName: string): Promise<void> {
  if (!(await ensureReadWritePermission(root))) {
    throw new Error("Trình duyệt chưa cấp quyền ghi — không xoá được folder RAW gốc.");
  }
  await root.removeEntry(folderName, { recursive: true });
}
