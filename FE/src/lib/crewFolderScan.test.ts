import { describe, expect, it } from "vitest";
import { analyzePhotoStructure, type InventoryFile } from "./crewFolderScan";

function fixture(relativePath: string): InventoryFile {
  const name = relativePath.split("/").at(-1)!;
  return {
    relativePath,
    extension: name.split(".").at(-1)!.toLowerCase(),
    file: new File([], name),
    handle: {} as FileSystemFileHandle,
    parentDirHandle: {} as FileSystemDirectoryHandle,
  };
}

describe("studio RAW pairing", () => {
  it("keeps ambiguous originals in place when multiple cards use the same stem", async () => {
    const structure = await analyzePhotoStructure({
      folderName: "Show",
      rootHandle: {} as FileSystemDirectoryHandle,
      files: [
        "RAW/A/IMG_1.CR3", "RAW/B/IMG_1.NEF", "JPG/IMG_1.JPG",
        "RAW/A/IMG_2.CR3", "JPG/A/IMG_2.JPG", "JPG/B/IMG_2.JPG",
        "RAW/A/IMG_3.CR3", "JPG/IMG_3.JPG",
      ].map(fixture),
    });
    expect([...structure.rawByBaseName.keys()]).toEqual(["img_3"]);
    expect(structure.checks).toContainEqual(expect.objectContaining({
      id: "ambiguous-pairs", ok: false, blocking: false,
    }));
  });
});
