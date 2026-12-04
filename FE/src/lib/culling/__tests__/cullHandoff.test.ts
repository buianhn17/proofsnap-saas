import { expect, it, vi } from "vitest";
import { api } from "../../api";
import { saveCullGrouping } from "../cullHandoff";

vi.mock("../../api", () => ({ api: { post: vi.fn() } }));

it("splits scene and cluster requests at API limits and preserves mapping across retries", async () => {
  const scenes = Array.from({ length: 201 }, (_, sceneId) => ({
    sceneId,
    startedAt: "2026-11-01T10:00:00.000Z",
    endedAt: "2026-11-01T10:01:00.000Z",
    bursts: Array.from({ length: 3 }, (_, index) => ({
      burstId: sceneId * 3 + index,
      paths: [`photo-${sceneId}-${index}.jpg`],
    })),
  }));
  const calls: { field: string; keys: string[] }[] = [];
  let failLastBatch = true;
  vi.mocked(api.post).mockImplementation(async (url, body) => {
    const field = url.endsWith("/scenes") ? "scenes" : "clusters";
    const entries = (body as Record<string, { cull_key: string; scene_id?: string }[]>)[field];
    const keys = entries.map((entry) => entry.cull_key);
    calls.push({ field, keys });
    if (field === "clusters" && entries.length < 500 && failLastBatch) throw new Error("Network");
    return { data: { [field]: entries.map((entry) => ({
      id: entry.scene_id ? `cluster:${entry.scene_id}:${entry.cull_key}` : entry.cull_key,
    })) } };
  });

  await expect(saveCullGrouping("album", scenes)).rejects.toThrow("Network");
  failLastBatch = false;
  const result = await saveCullGrouping("album", scenes);
  expect(calls.slice(0, 4).map(({ field, keys }) => [field, keys.length]))
    .toEqual([["scenes", 200], ["scenes", 1], ["clusters", 500], ["clusters", 103]]);
  expect(calls.slice(4)).toEqual(calls.slice(0, 4));
  expect(result.burstIdMap.get(602)).toBe(`cluster:${result.sceneIdMap.get(200)}:${calls[3].keys[102]}`);
});
