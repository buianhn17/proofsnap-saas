import { describe, expect, it } from "vitest";
import { buildImportItems, pairLocalPhotoFiles, summarizeImport } from "./photoPairing";
import type { LocalPhotoFile } from "./localPhotoFile";
import { baseNameOf, getExtension, isRawFileName } from "./photoFormats";

function photo(relativePath: string): LocalPhotoFile {
  const extension = getExtension(relativePath);
  return {
    file: new File([], relativePath.split("/").pop()!),
    relativePath,
    extension,
    kind: isRawFileName(relativePath) ? "raw" : "jpg",
    handle: {} as FileSystemFileHandle,
    parentDirHandle: {} as FileSystemDirectoryHandle,
  };
}

describe("buildImportItems (RAW-only import)", () => {
  const pairing = pairLocalPhotoFiles([
    photo("A/IMG_0001.CR3"),
    photo("A/IMG_0001.JPG"),
    photo("A/IMG_0002.CR3"), // chỉ RAW
    photo("A/IMG_0003.jpg"), // chỉ JPG
    photo("B/IMG_0001.NEF"), // trùng tên ở thư mục khác, chỉ RAW
    photo("B/DSC_0005.ARW"),
    photo("B/DSC_0005.RAF"), // 2 RAW cùng tên khác đuôi -> 2 ảnh RAW-only riêng
  ]);

  it("turns every photo into exactly one item, RAW-only included", () => {
    const items = buildImportItems(pairing);
    expect(items.map((i) => [i.primary.relativePath, i.jpg?.relativePath ?? null, i.raw?.relativePath ?? null])).toEqual([
      ["A/IMG_0001.JPG", "A/IMG_0001.JPG", "A/IMG_0001.CR3"],
      ["A/IMG_0002.CR3", null, "A/IMG_0002.CR3"],
      ["A/IMG_0003.jpg", "A/IMG_0003.jpg", null],
      ["B/DSC_0005.ARW", null, "B/DSC_0005.ARW"],
      ["B/DSC_0005.RAF", null, "B/DSC_0005.RAF"],
      ["B/IMG_0001.NEF", null, "B/IMG_0001.NEF"],
    ]);
  });

  it("keeps all candidates separate if three RAW files share one JPG name", () => {
    const result = pairLocalPhotoFiles(["CR2", "CR3", "DNG", "JPG"].map((ext) => photo(`A/IMG_0001.${ext}`)));
    expect(result.pairs).toHaveLength(0);
    expect(result.unmatchedRaw).toHaveLength(3);
    expect(result.unmatchedJpg).toHaveLength(1);
  });

  it("summarizes pairs, JPG-only, RAW-only and formats", () => {
    expect(summarizeImport(pairing)).toEqual({
      total: 6,
      pairs: 1,
      jpgOnly: 1,
      rawOnly: 4,
      byExtension: { cr3: 2, jpg: 2, nef: 1, arw: 1, raf: 1 },
    });
  });
});

describe("photoFormats", () => {
  it("recognises the primary RAW formats case-insensitively", () => {
    for (const name of ["a.CR2", "a.cr3", "a.NEF", "a.arw", "a.RAF", "a.dng"]) {
      expect(isRawFileName(name)).toBe(true);
    }
    expect(isRawFileName("a.jpg")).toBe(false);
    expect(isRawFileName("a.xmp")).toBe(false);
  });

  it("strips folder and extension for the base name", () => {
    expect(baseNameOf("Card 1/DCIM/IMG_0001.CR3")).toBe("IMG_0001");
    expect(baseNameOf("IMG.0001.JPG")).toBe("IMG.0001");
    expect(baseNameOf(".hidden")).toBe(".hidden");
  });
});
