// Bước 1.9 + Sprint 1 (bảo vệ file gốc) — hành động cuối trên file cục bộ, sau khi PTG xác nhận
// danh sách giữ/loại ở trang Cull (AlbumCullPage) hoặc Bàn giao ekip (PhotoCullStep):
//   (a) copyKeptPairsToNewFolder — sao chép ảnh "giữ" (RAW + JPG) sang thư mục khác. KHÔNG BAO
//       GIỜ ghi đè: file đã có ở đích (cùng dung lượng) thì bỏ qua, khác thì đặt tên " (2)".
//       Không cho chọn chính thư mục gốc / thư mục con của nó làm đích.
//   (b) moveRejectedToQuarantine — KHÔNG xoá ảnh "loại" nữa: chuyển vào thư mục con
//       _LensProof_Loai/ của thư mục gốc (giữ nguyên cấu trúc thư mục con), lần quét sau bỏ qua
//       thư mục này. Loại nhầm thì restoreFromQuarantine trả về đúng chỗ cũ.
//   (c) emptyQuarantine — xoá hẳn các file trong _LensProof_Loai/ khi PTG chắc chắn muốn giải
//       phóng ổ đĩa (hành động duy nhất không hoàn tác được — UI phải xác nhận rõ).
// Mọi thao tác ghi dùng File System Access API; nội dung file gốc không bao giờ bị sửa.

import { QUARANTINE_FOLDER_NAME } from "./localFolderImport";
import type { LocalPhotoFile } from "./localPhotoFile";

/** 1 ảnh đã có quyết định giữ/loại: cặp RAW+JPG, chỉ JPG, hoặc chỉ RAW (RAW-only). */
export interface LocalPhotoActionPair {
  jpg: LocalPhotoFile | null;
  raw: LocalPhotoFile | null;
}

export interface CopyProgress {
  copiedFiles: number;
  totalFiles: number;
}

export interface CopyResult {
  folderName: string;
  copiedFiles: number;
  /** File đích đã có sẵn, giống hệt (cùng dung lượng) — bỏ qua, không ghi lại. */
  skippedExisting: number;
  /** File đích đã có nhưng KHÁC nội dung — chép sang tên mới thay vì ghi đè. */
  renamed: string[];
}

export interface MoveProgress {
  done: number;
  total: number;
}

export interface QuarantineResult {
  movedFiles: number;
  folderName: string;
}

export interface QuarantinedFile {
  /** Đường dẫn gốc tương đối so với thư mục gốc — cũng là vị trí trong _LensProof_Loai/. */
  relativePath: string;
  size: number;
  lastModified: number;
}

export interface RestoreResult {
  restoredFiles: number;
  /** Ở chỗ cũ đã có file cùng tên (PTG chép lại/chụp đè) — giữ nguyên trong thư mục ảnh loại. */
  conflicts: string[];
}

type MovableFileHandle = FileSystemFileHandle & {
  /** Chromium: di chuyển file tức thì trong cùng ổ đĩa (không tốn thời gian copy). */
  move?: (destination: FileSystemDirectoryHandle, newName: string) => Promise<void>;
};

function filesOf(pair: LocalPhotoActionPair): LocalPhotoFile[] {
  return [pair.jpg, pair.raw].filter((f): f is LocalPhotoFile => f !== null);
}

export function countPairFiles(pairs: LocalPhotoActionPair[]): number {
  return pairs.reduce((sum, pair) => sum + filesOf(pair).length, 0);
}

/**
 * Xin quyền readwrite trên một handle đã có (thư mục được chọn ban đầu ở chế độ "read",
 * hoặc handle con lấy ra từ nó). queryPermission trước để khỏi hiện prompt nếu đã có quyền
 * sẵn (ví dụ trình duyệt nhớ lựa chọn trước đó trong cùng phiên).
 */
export async function ensureReadWritePermission(handle: FileSystemHandle): Promise<boolean> {
  const options: FileSystemHandlePermissionDescriptor = { mode: "readwrite" };
  const current = await handle.queryPermission(options);
  if (current === "granted") return true;
  const requested = await handle.requestPermission(options);
  return requested === "granted";
}

async function requireReadWrite(rootHandle: FileSystemDirectoryHandle) {
  if (!(await ensureReadWritePermission(rootHandle))) {
    throw new Error("Trình duyệt không cấp quyền ghi trên thư mục đã chọn — không thể di chuyển file.");
  }
}

async function getOrCreateDir(root: FileSystemDirectoryHandle, dirPath: string): Promise<FileSystemDirectoryHandle> {
  let current = root;
  for (const segment of dirPath.split("/")) {
    if (!segment) continue;
    current = await current.getDirectoryHandle(segment, { create: true });
  }
  return current;
}

async function getDir(root: FileSystemDirectoryHandle, dirPath: string): Promise<FileSystemDirectoryHandle | null> {
  let current = root;
  for (const segment of dirPath.split("/")) {
    if (!segment) continue;
    try {
      current = await current.getDirectoryHandle(segment);
    } catch {
      return null;
    }
  }
  return current;
}

function leafName(relativePath: string): string {
  const slashIndex = relativePath.lastIndexOf("/");
  return slashIndex === -1 ? relativePath : relativePath.slice(slashIndex + 1);
}

function dirName(relativePath: string): string {
  const slashIndex = relativePath.lastIndexOf("/");
  return slashIndex === -1 ? "" : relativePath.slice(0, slashIndex);
}

async function existingFile(dir: FileSystemDirectoryHandle, name: string): Promise<File | null> {
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return null;
    throw error;
  }
}

/** "IMG_0001.CR3" -> "IMG_0001 (2).CR3", tên đầu tiên chưa có trong thư mục. */
async function freeName(dir: FileSystemDirectoryHandle, name: string): Promise<string> {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n += 1) {
    const candidate = `${stem} (${n})${ext}`;
    if (!(await existingFile(dir, candidate))) return candidate;
  }
}

/** Ghi file mới rồi đọc lại kiểm tra nội dung — ghi thiếu (đầy ổ, rút ổ cứng) thì xoá bản hỏng. */
async function writeVerified(dir: FileSystemDirectoryHandle, name: string, source: File): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(source);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
  const written = await handle.getFile();
  if (written.size !== source.size || !(await sameContent(written, source))) {
    await dir.removeEntry(name).catch(() => {});
    throw new Error(`Bản sao "${name}" không khớp với file gốc.`);
  }
}

/**
 * Di chuyển 1 file sang thư mục khác. Ưu tiên move() gốc của trình duyệt (tức thì); không có
 * thì chép + kiểm tra nội dung rồi mới xoá bản cũ — lỗi giữa chừng không bao giờ mất file.
 */
async function moveFile(
  handle: FileSystemFileHandle,
  parentDir: FileSystemDirectoryHandle,
  destDir: FileSystemDirectoryHandle,
  destName: string
): Promise<void> {
  const movable = handle as MovableFileHandle;
  if (typeof movable.move === "function") {
    try {
      await movable.move(destDir, destName);
      return;
    } catch {
      // Trình duyệt không hỗ trợ move() cho file trên ổ đĩa thật — chép rồi xoá.
    }
  }
  const source = await handle.getFile();
  await writeVerified(destDir, destName, source);
  await parentDir.removeEntry(handle.name);
}

async function sameContent(left: Blob, right: Blob): Promise<boolean> {
  const chunkSize = 1024 * 1024;
  for (let offset = 0; offset < left.size; offset += chunkSize) {
    const [a, b] = await Promise.all([
      left.slice(offset, offset + chunkSize).arrayBuffer(),
      right.slice(offset, offset + chunkSize).arrayBuffer(),
    ]);
    const other = new Uint8Array(b);
    if (new Uint8Array(a).some((byte, index) => byte !== other[index])) return false;
  }
  return true;
}

/**
 * Mở hộp thoại chọn thư mục đích (chế độ readwrite) rồi sao chép toàn bộ file của các ảnh
 * "giữ" sang đó, giữ nguyên cấu trúc thư mục con tương đối. Trả về null nếu PTG bấm huỷ.
 * sourceRoot: thư mục gốc đang Cull — không cho chọn nó (hoặc thư mục con của nó) làm đích.
 */
export async function copyKeptPairsToNewFolder(
  pairs: LocalPhotoActionPair[],
  onProgress?: (progress: CopyProgress) => void,
  sourceRoot?: FileSystemDirectoryHandle
): Promise<CopyResult | null> {
  let targetRoot: FileSystemDirectoryHandle;
  try {
    targetRoot = await window.showDirectoryPicker!({ mode: "readwrite" });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return null;
    throw err;
  }

  if (sourceRoot) {
    if (await targetRoot.isSameEntry(sourceRoot)) {
      throw new Error("Thư mục đích trùng thư mục ảnh gốc — hãy chọn một thư mục khác để không đụng tới file gốc.");
    }
    if ((await sourceRoot.resolve(targetRoot)) !== null) {
      throw new Error("Thư mục đích nằm bên trong thư mục ảnh gốc — hãy chọn thư mục nằm ngoài để lần quét sau không bị lặp ảnh.");
    }
  }

  const files = pairs.flatMap(filesOf);
  const totalFiles = files.length;
  const result: CopyResult = { folderName: targetRoot.name, copiedFiles: 0, skippedExisting: 0, renamed: [] };
  onProgress?.({ copiedFiles: 0, totalFiles });

  for (const source of files) {
    const dir = await getOrCreateDir(targetRoot, dirName(source.relativePath));
    const name = leafName(source.relativePath);
    const existing = await existingFile(dir, name);
    if (existing && existing.size === source.file.size && await sameContent(existing, source.file)) {
      result.skippedExisting += 1;
    } else {
      const targetName = existing ? await freeName(dir, name) : name;
      await writeVerified(dir, targetName, source.file);
      if (targetName !== name) result.renamed.push(`${source.relativePath} → ${targetName}`);
    }
    result.copiedFiles += 1;
    onProgress?.({ copiedFiles: result.copiedFiles, totalFiles });
  }
  return result;
}

/**
 * Chuyển file của các ảnh "loại" vào _LensProof_Loai/ trong thư mục gốc (giữ đường dẫn con).
 * Không xoá gì — khôi phục được bằng restoreFromQuarantine.
 */
export async function moveRejectedToQuarantine(
  rootHandle: FileSystemDirectoryHandle,
  pairs: LocalPhotoActionPair[],
  onProgress?: (progress: MoveProgress) => void
): Promise<QuarantineResult> {
  await requireReadWrite(rootHandle);
  const quarantine = await rootHandle.getDirectoryHandle(QUARANTINE_FOLDER_NAME, { create: true });
  const files = pairs.flatMap(filesOf);
  onProgress?.({ done: 0, total: files.length });

  let movedFiles = 0;
  for (const file of files) {
    const destDir = await getOrCreateDir(quarantine, dirName(file.relativePath));
    const name = leafName(file.relativePath);
    // Đã có bản cùng tên trong thư mục loại (loại 2 lần qua 2 lượt quét) — đặt tên mới, không đè.
    const destName = (await existingFile(destDir, name)) ? await freeName(destDir, name) : name;
    await moveFile(file.handle, file.parentDirHandle, destDir, destName);
    movedFiles += 1;
    onProgress?.({ done: movedFiles, total: files.length });
  }
  return { movedFiles, folderName: QUARANTINE_FOLDER_NAME };
}

async function walkFiles(
  dir: FileSystemDirectoryHandle,
  parentPath: string,
  out: { relativePath: string; handle: FileSystemFileHandle; parent: FileSystemDirectoryHandle }[]
) {
  for await (const [name, handle] of dir.entries()) {
    if (name.startsWith(".")) continue;
    const path = parentPath ? `${parentPath}/${name}` : name;
    if (handle.kind === "directory") await walkFiles(handle as FileSystemDirectoryHandle, path, out);
    else out.push({ relativePath: path, handle: handle as FileSystemFileHandle, parent: dir });
  }
}

async function quarantineEntries(rootHandle: FileSystemDirectoryHandle) {
  const quarantine = await getDir(rootHandle, QUARANTINE_FOLDER_NAME);
  if (!quarantine) return { quarantine: null, entries: [] };
  const entries: Parameters<typeof walkFiles>[2] = [];
  await walkFiles(quarantine, "", entries);
  entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { quarantine, entries };
}

/** Các file đang nằm trong thư mục ảnh loại. Chỉ cần quyền đọc. */
export async function listQuarantine(rootHandle: FileSystemDirectoryHandle): Promise<QuarantinedFile[]> {
  const { entries } = await quarantineEntries(rootHandle);
  return Promise.all(
    entries.map(async (entry) => {
      const file = await entry.handle.getFile();
      return { relativePath: entry.relativePath, size: file.size, lastModified: file.lastModified };
    })
  );
}

/** Đưa file trong thư mục ảnh loại về đúng chỗ cũ. relativePaths: chỉ khôi phục các file này. */
export async function restoreFromQuarantine(
  rootHandle: FileSystemDirectoryHandle,
  relativePaths?: string[],
  onProgress?: (progress: MoveProgress) => void
): Promise<RestoreResult> {
  await requireReadWrite(rootHandle);
  const { quarantine, entries } = await quarantineEntries(rootHandle);
  if (!quarantine) return { restoredFiles: 0, conflicts: [] };
  const wanted = relativePaths ? new Set(relativePaths) : null;
  const selected = entries.filter((entry) => !wanted || wanted.has(entry.relativePath));
  onProgress?.({ done: 0, total: selected.length });

  const result: RestoreResult = { restoredFiles: 0, conflicts: [] };
  let done = 0;
  for (const entry of selected) {
    const destDir = await getOrCreateDir(rootHandle, dirName(entry.relativePath));
    const name = leafName(entry.relativePath);
    if (await existingFile(destDir, name)) {
      result.conflicts.push(entry.relativePath);
    } else {
      await moveFile(entry.handle, entry.parent, destDir, name);
      result.restoredFiles += 1;
    }
    done += 1;
    onProgress?.({ done, total: selected.length });
  }
  await removeEmptyDirs(quarantine);
  if (result.conflicts.length === 0 && !wanted) {
    await rootHandle.removeEntry(QUARANTINE_FOLDER_NAME, { recursive: false }).catch(() => {});
  }
  return result;
}

/**
 * Xoá VĨNH VIỄN mọi file trong thư mục ảnh loại. KHÔNG THỂ HOÀN TÁC — chỉ gọi sau khi UI cảnh
 * báo và PTG xác nhận rõ ràng.
 */
export async function emptyQuarantine(rootHandle: FileSystemDirectoryHandle): Promise<number> {
  await requireReadWrite(rootHandle);
  const { entries } = await quarantineEntries(rootHandle);
  await rootHandle.removeEntry(QUARANTINE_FOLDER_NAME, { recursive: true }).catch((err: unknown) => {
    if (!(err instanceof DOMException && err.name === "NotFoundError")) throw err;
  });
  return entries.length;
}

/** Dọn các thư mục con rỗng còn lại sau khi khôi phục. true nếu chính `dir` đã rỗng. */
async function removeEmptyDirs(dir: FileSystemDirectoryHandle): Promise<boolean> {
  let empty = true;
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === "directory" && (await removeEmptyDirs(handle as FileSystemDirectoryHandle))) {
      await dir.removeEntry(name).catch(() => {
        empty = false;
      });
    } else {
      empty = false;
    }
  }
  return empty;
}
