// Định dạng ảnh LensProof nhận — tách khỏi localFolderImport.ts (dùng window.showDirectoryPicker)
// để Web Worker (culling.worker.ts, uploadPrep.worker.ts) import được mà không kéo theo DOM.

// Phần mở rộng RAW phổ biến theo hãng máy ảnh.
export const RAW_EXTENSIONS = new Set([
  "cr2", // Canon
  "cr3", // Canon
  "crw", // Canon (cũ)
  "nef", // Nikon
  "nrw", // Nikon
  "arw", // Sony
  "srf", // Sony
  "sr2", // Sony
  "raf", // Fujifilm
  "rw2", // Panasonic
  "orf", // Olympus
  "pef", // Pentax
  "dng", // Adobe / nhiều hãng
  "3fr", // Hasselblad
  "iiq", // Phase One
  "mos", // Leaf
  "kdc", // Kodak
  "dcr", // Kodak
  "mrw", // Minolta
  "x3f", // Sigma
  "raw", // Panasonic/Leica (generic)
  "srw", // Samsung
]);

const RAW_FORMAT_LABELS: Record<string, string> = {
  cr2: "Canon CR2",
  cr3: "Canon CR3",
  nef: "Nikon NEF",
  arw: "Sony ARW",
  raf: "Fujifilm RAF",
  dng: "DNG",
};

export const JPG_EXTENSIONS = new Set(["jpg", "jpeg"]);

export const ACCEPTED_EXTENSIONS = new Set([...RAW_EXTENSIONS, ...JPG_EXTENSIONS]);

/** Chuỗi cho thuộc tính accept của <input type="file">. */
export const ACCEPT_ATTRIBUTE = [...ACCEPTED_EXTENSIONS].map((ext) => `.${ext}`).join(",");

export function getExtension(fileName: string): string {
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex === -1 || dotIndex === fileName.length - 1) return "";
  return fileName.slice(dotIndex + 1).toLowerCase();
}

export function isRawFileName(fileName: string): boolean {
  return RAW_EXTENSIONS.has(getExtension(fileName));
}

export function isJpegFileName(fileName: string): boolean {
  return JPG_EXTENSIONS.has(getExtension(fileName));
}

/** Tên file bỏ đuôi mở rộng: "IMG_0001.CR3" -> "IMG_0001". */
export function baseNameOf(fileName: string): string {
  const leaf = fileName.slice(fileName.lastIndexOf("/") + 1);
  const dotIndex = leaf.lastIndexOf(".");
  return dotIndex > 0 ? leaf.slice(0, dotIndex) : leaf;
}

/** Nhãn hiển thị của 1 đuôi file: "cr3" -> "Canon CR3", "jpg" -> "JPG". */
export function formatLabel(extension: string): string {
  return RAW_FORMAT_LABELS[extension] ?? extension.toUpperCase();
}
