import { describe, expect, it } from "vitest";
import { matchEditedFile, nameVariants, type MatchablePhoto } from "./matchEdits";

const t = (iso: string) => Date.parse(iso);
const photos: MatchablePhoto[] = [
  { id: "a", original_base_filename: "IMG_0001", stored_base_filename: "IMG_0001", exif_captured_at: "2026-05-01T07:00:00.000Z" },
  // Máy thứ 2 cùng đánh số IMG_0001 -> tên lưu trữ có hậu tố.
  { id: "b", original_base_filename: "IMG_0001", stored_base_filename: "IMG_0001 (2)", exif_captured_at: "2026-05-01T07:05:00.000Z" },
  { id: "c", original_base_filename: "DSC_4500", stored_base_filename: "DSC_4500", exif_captured_at: "2026-05-01T08:00:00.000Z" },
  { id: "d", original_base_filename: "Cô dâu", stored_base_filename: "Cô dâu", exif_captured_at: null },
];

describe("nameVariants", () => {
  it("strips common export suffixes step by step", () => {
    expect(nameVariants("DSC_4500-Edit-2.jpg")).toEqual(["dsc_4500-edit-2", "dsc_4500-edit", "dsc_4500"]);
    expect(nameVariants("IMG_0001 (2)_final.JPG")).toEqual(["img_0001 (2)_final", "img_0001 (2)", "img_0001"]);
    expect(nameVariants("folder/IMG_0001.jpg")).toEqual(["img_0001"]);
  });
});

describe("matchEditedFile", () => {
  it("matches by exported filename", () => {
    expect(matchEditedFile({ name: "DSC_4500-Edit.jpg", capturedAtMs: null }, photos)).toEqual({
      status: "matched",
      photoId: "c",
      method: "filename",
    });
    expect(matchEditedFile({ name: "DSC_4500_final copy.jpg", capturedAtMs: null }, photos)).toMatchObject({ photoId: "c" });
    expect(matchEditedFile({ name: "Cô dâu-Edit.jpg", capturedAtMs: null }, photos)).toMatchObject({ photoId: "d" });
  });

  it("uses the unique stored name for duplicated camera numbers", () => {
    expect(matchEditedFile({ name: "IMG_0001 (2)-Edit.jpg", capturedAtMs: null }, photos)).toMatchObject({ photoId: "b" });
  });

  it("breaks same-name ties with EXIF capture time", () => {
    // "IMG_0001-Edit" khớp tên lưu trữ của ảnh a, nhưng tên GỐC thì trùng cả a lẫn b.
    expect(matchEditedFile({ name: "IMG_0001-Edit.jpg", capturedAtMs: null }, photos)).toMatchObject({ photoId: "a" });
    const onlyOriginal = photos.map((p) => ({ ...p, stored_base_filename: `${p.original_base_filename}_x${p.id}` }));
    expect(matchEditedFile({ name: "IMG_0001-Edit.jpg", capturedAtMs: t("2026-05-01T07:05:00.400Z") }, onlyOriginal)).toEqual({
      status: "matched",
      photoId: "b",
      method: "capture_time",
    });
    expect(matchEditedFile({ name: "IMG_0001-Edit.jpg", capturedAtMs: null }, onlyOriginal)).toEqual({
      status: "ambiguous",
      candidates: ["a", "b"],
    });
  });

  it("falls back to capture time when the editor renamed the file", () => {
    expect(matchEditedFile({ name: "wedding_final_042.jpg", capturedAtMs: t("2026-05-01T08:00:00.000Z") }, photos)).toEqual({
      status: "matched",
      photoId: "c",
      method: "capture_time",
    });
    expect(matchEditedFile({ name: "random.jpg", capturedAtMs: t("2026-01-01T00:00:00Z") }, photos)).toEqual({ status: "unmatched" });
  });
});
