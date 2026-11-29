import { describe, expect, it } from "vitest";
import {
  cameraKeyOf,
  cameraLabel,
  formatOffset,
  parseOffsetInput,
  summarizeCameras,
  syncedTimestampMs,
  UNKNOWN_CAMERA_KEY,
} from "./cameraSync";

const canon = { cameraMake: "Canon", cameraModel: "Canon EOS R6", cameraSerial: "012345678901" };
const sony = { cameraMake: "SONY", cameraModel: "ILCE-7M4", cameraSerial: null };
const unknown = { cameraMake: null, cameraModel: null, cameraSerial: null };

describe("cameraKeyOf", () => {
  it("matches the BE generated column make|model|serial", () => {
    expect(cameraKeyOf(canon)).toBe("Canon|Canon EOS R6|012345678901");
    expect(cameraKeyOf(sony)).toBe("SONY|ILCE-7M4|");
    expect(cameraKeyOf(unknown)).toBe(UNKNOWN_CAMERA_KEY);
  });
});

describe("cameraLabel", () => {
  it("does not repeat the brand and shows the serial tail", () => {
    expect(cameraLabel(canon)).toBe("Canon EOS R6 · #…8901");
    expect(cameraLabel(sony)).toBe("SONY ILCE-7M4");
    expect(cameraLabel({ cameraMake: "NIKON CORPORATION", cameraModel: "NIKON Z 6", cameraSerial: null })).toBe("NIKON Z 6");
    expect(cameraLabel(unknown)).toBe("Không rõ máy ảnh");
  });
});

describe("parseOffsetInput / formatOffset", () => {
  it.each([
    ["90", 90],
    ["+1:30", 90],
    ["-1:30", -90],
    ["-2:00:05", -7205],
    [" 0 ", 0],
    ["- 0:45", -45],
  ])("parses %s", (text, seconds) => {
    expect(parseOffsetInput(text)).toBe(seconds);
  });

  it.each(["", "abc", "1:60", "1:00:60", "1.5", "8:00:00:00", `${8 * 24 * 3600}`])("rejects %s", (text) => {
    expect(parseOffsetInput(text)).toBeNull();
  });

  it("round-trips", () => {
    for (const seconds of [0, 59, -90, 3600, -7205, 86_399]) {
      expect(parseOffsetInput(formatOffset(seconds))).toBe(seconds);
    }
    expect(formatOffset(-7205)).toBe("-2:00:05");
    expect(formatOffset(90)).toBe("+1:30");
  });
});

describe("summarizeCameras / syncedTimestampMs", () => {
  it("groups by body, ordered by earliest shot", () => {
    const groups = summarizeCameras([
      { camera: sony, capturedAtMs: 5_000 },
      { camera: canon, capturedAtMs: 2_000 },
      { camera: sony, capturedAtMs: 1_000 },
      { camera: canon, capturedAtMs: 9_000 },
      { camera: unknown, capturedAtMs: null },
    ]);
    expect(groups.map((g) => [g.key, g.photoCount, g.firstCapturedMs, g.lastCapturedMs])).toEqual([
      ["SONY|ILCE-7M4|", 2, 1_000, 5_000],
      ["Canon|Canon EOS R6|012345678901", 2, 2_000, 9_000],
      [UNKNOWN_CAMERA_KEY, 1, null, null],
    ]);
  });

  it("adds the camera offset in seconds", () => {
    const offsets = { [cameraKeyOf(sony)]: -120 };
    expect(syncedTimestampMs(1_000_000, cameraKeyOf(sony), offsets)).toBe(880_000);
    expect(syncedTimestampMs(1_000_000, cameraKeyOf(canon), offsets)).toBe(1_000_000);
    expect(syncedTimestampMs(null, cameraKeyOf(sony), offsets)).toBeNull();
  });
});
