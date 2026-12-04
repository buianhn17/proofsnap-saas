import { api } from "../api";

interface HandoffScene {
  sceneId: number;
  startedAt: string;
  endedAt: string;
  bursts: { burstId: number; paths: string[] }[];
}

async function postBatches<Entry extends object>(
  entries: Entry[], limit: number, fingerprint: string,
  post: (batch: (Entry & { cull_key: string })[]) => Promise<{ id: string }[]>
): Promise<string[]> {
  const ids: string[] = [];
  for (let offset = 0; offset < entries.length; offset += limit) {
    const batch = entries.slice(offset, offset + limit).map((entry, index) => ({
      ...entry,
      cull_key: `${fingerprint}:${offset + index}`,
    }));
    const result = await post(batch);
    if (result.length !== batch.length || result.some((row) => !row?.id)) {
      throw new Error("Máy chủ trả thiếu mã nhóm ảnh.");
    }
    ids.push(...result.map((row) => row.id));
  }
  return ids;
}

export async function saveCullGrouping(albumId: string, scenes: HandoffScene[]) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(scenes)));
  const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const sceneIds = await postBatches(
    scenes.map(({ sceneId, startedAt, endedAt }) => ({
      sort_order: sceneId, started_at: startedAt, ended_at: endedAt,
    })),
    200,
    fingerprint,
    async (batch) => (await api.post<{ scenes: { id: string }[] }>(
      `/api/albums/${albumId}/scenes`, { scenes: batch }
    )).data.scenes
  );
  const clusters = scenes.flatMap((scene, index) => scene.bursts.map(({ burstId }) => ({
    burstId, sceneId: sceneIds[index],
  })));
  const burstIds = await postBatches(
    clusters.map(({ sceneId }) => ({ scene_id: sceneId })),
    500,
    fingerprint,
    async (batch) => (await api.post<{ clusters: { id: string }[] }>(
      `/api/albums/${albumId}/burst-clusters`, { clusters: batch }
    )).data.clusters
  );
  return {
    sceneIdMap: new Map(scenes.map((scene, index) => [scene.sceneId, sceneIds[index]])),
    burstIdMap: new Map(clusters.map((cluster, index) => [cluster.burstId, burstIds[index]])),
  };
}
