import { describe, expect, it } from "vitest";
import { DEFAULT_SCORING_CONFIG, scoreBursts, scorePhoto } from "../burstScoring";
import { classifyCullingFlag } from "../cullingFlag";
import { CULLING_PRESETS, getCullingPreset } from "../cullingPresets";
import { selectPrioritySubjects } from "../subjectPriority";
import {
  EMPTY_HISTORY,
  HISTORY_LIMIT,
  describeStep,
  recordStep,
  redoStep,
  undoStep,
  type CullEdit,
} from "../cullHistory";
import {
  buildCullCsv,
  buildFileListTxt,
  buildXmpSidecar,
  hasXmpContent,
  mergeXmpSidecar,
  setXmpProperty,
  sidecarNameFor,
  xmpRatingFor,
  type CullExportRow,
} from "../cullExport";
import { countTouchedPhotos, savedStateFor, sessionKey, type SavedCullSession } from "../cullSession";
import { face, metrics } from "./fixtures";

// Cô dâu (mặt lớn, giữa khung) + khách mời nhỏ phía sau, cạnh khung.
const bride = (overrides = {}) => face({ box: { x: 0.4, y: 0.25, width: 0.2, height: 0.25 }, ...overrides });
const guest = (overrides = {}) =>
  face({ box: { x: 0.05, y: 0.2, width: 0.12, height: 0.15 }, ...overrides });

describe("selectPrioritySubjects", () => {
  it("picks the most prominent face and flags ties beyond the limit", () => {
    const faces = [guest(), bride()];
    expect(selectPrioritySubjects(faces, 1)).toEqual({ indices: [1], noClearLead: false });
  });

  it("reports no clear lead when many equally prominent faces exceed the limit", () => {
    const row = [0.1, 0.3, 0.5, 0.7].map((x) => face({ box: { x, y: 0.3, width: 0.1, height: 0.12 } }));
    expect(selectPrioritySubjects(row, 2).noClearLead).toBe(true);
  });

  it("ignores non-main faces", () => {
    expect(selectPrioritySubjects([face({ isMainSubject: false })], 2).indices).toEqual([]);
  });
});

describe("scoring config / presets", () => {
  it("default config keeps Sprint 1 behaviour: any main subject blinking rejects", () => {
    const m = metrics({ faces: [bride(), guest({ eyeOpenScore: 0.05 })] });
    expect(scorePhoto(m).reasons).toContain("blink");
  });

  it("wedding preset: a blinking background guest only sends the photo to review", () => {
    const wedding = getCullingPreset("wedding").config;
    const m = metrics({ faces: [bride(), guest({ eyeOpenScore: 0.05 })] });
    const score = scorePhoto(m, false, wedding);
    expect(score.suggestReject).toBe(false);
    expect(score.needsReview).toBe(true);
    expect(classifyCullingFlag(m, undefined, wedding)).toBe("yellow");
  });

  it("wedding preset: the bride blinking still rejects", () => {
    const wedding = getCullingPreset("wedding").config;
    const m = metrics({ faces: [bride({ eyeOpenScore: 0.05 }), guest()] });
    expect(scorePhoto(m, false, wedding).reasons).toContain("blink");
  });

  it("landscape preset ignores faces and scores global sharpness", () => {
    const landscape = getCullingPreset("landscape").config;
    const m = metrics({ sharpnessScore: 20, faces: [bride({ eyeOpenScore: 0.05 })] });
    const score = scorePhoto(m, false, landscape);
    expect(score.reasons).toEqual(["out_of_focus"]);
  });

  it("sports preset tolerates a squint that general flags for review", () => {
    const m = metrics({ faces: [face({ eyeOpenScore: 0.4 })] });
    expect(classifyCullingFlag(m)).toBe("yellow");
    expect(scorePhoto(m, false, getCullingPreset("sports").config).needsReview).toBe(false);
  });

  it("group preset treats 4 people as a group photo", () => {
    const four = [0.1, 0.3, 0.5, 0.7].map((x, i) =>
      face({ box: { x, y: 0.3, width: 0.1, height: 0.12 }, eyeOpenScore: i === 0 ? 0.05 : 0.9 })
    );
    const score = scorePhoto(metrics({ faces: four }), false, getCullingPreset("group").config);
    expect(score.groupEyes).toEqual({ closed: 1, total: 4 });
    expect(score.suggestReject).toBe(false);
    expect(score.needsReview).toBe(true);
  });

  it("marks priority subjects in burst analysis", () => {
    const result = scoreBursts(
      [{ photoId: "a", burstGroupId: "1", metrics: metrics({ faces: [guest(), bride()] }) }],
      getCullingPreset("portrait").config
    ).get("a")!;
    expect(result.faces.map((f) => f.is_priority_subject)).toEqual([false, true]);
  });

  it("every preset has a unique id and falls back to general", () => {
    expect(new Set(CULLING_PRESETS.map((p) => p.id)).size).toBe(CULLING_PRESETS.length);
    expect(getCullingPreset("nope").config).toBe(DEFAULT_SCORING_CONFIG);
  });
});

describe("cullHistory", () => {
  const reject: CullEdit = { path: "a.jpg", field: "decision", before: "green", after: "red" };
  const star: CullEdit = { path: "a.jpg", field: "rating", before: 0, after: 3 };

  it("undo applies the inverse, redo re-applies", () => {
    let h = recordStep(EMPTY_HISTORY, [reject, star]);
    const undo = undoStep(h)!;
    expect(undo.apply).toEqual([
      { ...star, before: 3, after: 0 },
      { ...reject, before: "red", after: "green" },
    ]);
    h = undo.history;
    const redo = redoStep(h)!;
    expect(redo.apply).toEqual([reject, star]);
    expect(redo.history.past).toHaveLength(1);
  });

  it("undoes and redoes an explicit decision that agrees with the AI", () => {
    const keep: CullEdit = {
      path: "a.jpg", field: "decision", before: "green", after: "green",
      beforeOverride: false, afterOverride: true,
    };
    const undo = undoStep(recordStep(EMPTY_HISTORY, [keep]))!;
    expect(undo.apply).toEqual([{ ...keep, beforeOverride: true, afterOverride: false }]);
    expect(redoStep(undo.history)?.apply).toEqual([keep]);
  });

  it("drops no-op edits and clears redo on a new step", () => {
    expect(recordStep(EMPTY_HISTORY, [{ ...star, after: 0 }])).toBe(EMPTY_HISTORY);
    const undone = undoStep(recordStep(EMPTY_HISTORY, [reject]))!.history;
    expect(recordStep(undone, [star]).future).toEqual([]);
  });

  it("caps history length", () => {
    let h = EMPTY_HISTORY;
    for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) h = recordStep(h, [{ ...star, after: (i % 5) + 1 }]);
    expect(h.past).toHaveLength(HISTORY_LIMIT);
  });

  it("describes steps", () => {
    expect(describeStep([reject, { ...reject, path: "b.jpg" }])).toBe("Loại 2 ảnh");
    expect(describeStep([star])).toBe("3★");
  });
});

describe("XMP export", () => {
  it("builds a fresh sidecar", () => {
    const xml = buildXmpSidecar({ rating: 4, label: "red" });
    expect(xml).toContain('xmp:Rating="4"');
    expect(xml).toContain('xmp:Label="Red"');
    expect(xml).toContain('xmlns:xmp="http://ns.adobe.com/xap/1.0/"');
  });

  it("merges into attribute-form XMP, preserving other data", () => {
    const existing =
      '<x:xmpmeta><rdf:RDF><rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:crs="c" xmp:Rating="2" crs:Exposure2012="+0.5"/></rdf:RDF></x:xmpmeta>';
    const merged = mergeXmpSidecar(existing, { rating: 5, label: "blue" })!;
    expect(merged).toContain('xmp:Rating="5"');
    expect(merged).toContain('xmp:Label="Blue"');
    expect(merged).toContain('crs:Exposure2012="+0.5"');
    expect(merged.match(/xmp:Rating/g)).toHaveLength(1);
  });

  it("merges into element-form XMP and adds the namespace when missing", () => {
    const element = "<rdf:Description rdf:about=\"\">\n  <xmp:Rating>1</xmp:Rating>\n</rdf:Description>";
    expect(setXmpProperty(element, "Rating", "-1")).toContain("<xmp:Rating>-1</xmp:Rating>");
    const bare = '<rdf:Description rdf:about=""/>';
    const added = setXmpProperty(bare, "Label", "Green")!;
    expect(added).toContain('xmlns:xmp="http://ns.adobe.com/xap/1.0/"');
    expect(added).toContain('xmp:Label="Green"');
  });

  it("never wipes an existing Lightroom rating/label when LensProof has no opinion", () => {
    const existing = '<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="3" xmp:Label="Red"/>';
    expect(mergeXmpSidecar(existing, { rating: 0, label: null })).toBe(existing);
  });

  it("refuses to touch non-XMP content", () => {
    expect(mergeXmpSidecar("not xml", { rating: 3, label: null })).toBeNull();
  });

  it("maps decisions and names sidecars", () => {
    expect(xmpRatingFor("red", 4, true)).toBe(-1);
    expect(xmpRatingFor("red", 4, false)).toBe(4);
    expect(xmpRatingFor("green", 9, true)).toBe(5);
    expect(hasXmpContent({ rating: 0, label: null })).toBe(false);
    expect(sidecarNameFor("IMG_0001.CR3")).toBe("IMG_0001.xmp");
    expect(sidecarNameFor("noext")).toBe("noext.xmp");
  });
});

describe("TXT / CSV export", () => {
  it("lists file names once, optionally without extension", () => {
    expect(buildFileListTxt(["a.jpg", "a.cr3", "b.jpg"], true)).toBe("a\r\nb\r\n");
    expect(buildFileListTxt(["a.jpg"], false)).toBe("a.jpg\r\n");
    expect(buildFileListTxt([], true)).toBe("");
  });

  it("writes a CSV row with Vietnamese labels and escaping", () => {
    const row: CullExportRow = {
      fileName: "a,b.jpg",
      relativePath: "x/a,b.jpg",
      rawFileName: null,
      decision: "red",
      aiFlag: "green",
      rating: 2,
      label: "purple",
      score: 71,
      rejectReasons: ["Nhắm mắt"],
      eyeStatus: "Nhắm",
      faceCount: 1,
      sharpness: 123.456,
      sceneNumber: 1,
      burstNumber: null,
      burstSize: 1,
      isBestPick: false,
      capturedAt: null,
      camera: "Canon R5",
      preset: "Cưới hỏi",
      error: null,
    };
    const [, line] = buildCullCsv([row]).split("\r\n");
    expect(line).toBe('"a,b.jpg","x/a,b.jpg",,Loại,Giữ,2,Tím,71,Nhắm mắt,Nhắm,1,123.5,1,,1,,,Canon R5,Cưới hỏi,');
  });
});

describe("cullSession helpers", () => {
  const session: SavedCullSession = {
    key: sessionKey("album", "folder"),
    albumId: "album",
    folderName: "folder",
    savedAt: 0,
    presetId: "wedding",
    cameraOffsets: {},
    lastViewedPath: null,
    photos: {
      "a.jpg": { size: 10, lastModified: 5, decision: "red", overridden: true, rating: 0, label: null },
      "b.jpg": { size: 10, lastModified: 5, decision: "green", overridden: false, rating: 3, label: null },
      "c.jpg": { size: 10, lastModified: 5, decision: "green", overridden: false, rating: 0, label: null },
    },
  };

  it("only restores state for unchanged files", () => {
    expect(savedStateFor(session, "a.jpg", { size: 10, lastModified: 5 })?.decision).toBe("red");
    expect(savedStateFor(session, "a.jpg", { size: 11, lastModified: 5 })).toBeNull();
    expect(savedStateFor(session, "zzz.jpg", { size: 10, lastModified: 5 })).toBeNull();
    expect(savedStateFor(null, "a.jpg", { size: 10, lastModified: 5 })).toBeNull();
  });

  it("counts photos the photographer actually touched", () => {
    expect(countTouchedPhotos(session)).toBe(2);
    expect(session.key).toBe("album::folder");
  });
});
