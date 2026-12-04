const pool = require("../config/db");

const { randomUUID } = require("node:crypto");

async function createBurstClusters(entries) {
  const input = entries.map((entry) => ({
    id: randomUUID(),
    scene_id: entry.sceneId ?? null,
    cull_key: entry.cullKey ?? null,
  }));
  const { rows } = await pool.query(
    `INSERT INTO burst_clusters (id, scene_id, cull_key)
     SELECT id, scene_id, cull_key
     FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, scene_id uuid, cull_key text)
     ORDER BY cull_key NULLS LAST
     ON CONFLICT (cull_key) DO UPDATE SET cull_key = EXCLUDED.cull_key
     RETURNING id, scene_id, best_photo_id, cull_key`,
    [JSON.stringify(input)]
  );
  const byKey = new Map(rows.map(({ cull_key, ...cluster }) => [cull_key ?? cluster.id, cluster]));
  return input.map((entry) => byKey.get(entry.cull_key ?? entry.id));
}

// scene_id trên burst_clusters có thể NULL, nên không thể join trực tiếp ra album_id —
// xác thực quyền sở hữu qua scene (nếu có) hoặc bỏ qua nếu cluster không gắn scene nào
// (khi đó việc sở hữu được đảm bảo gián tiếp qua chính photo sẽ gắn vào nó ở bước upload).
async function findByIdWithScene(burstClusterId) {
  const result = await pool.query(
    `SELECT bc.id, bc.scene_id, bc.best_photo_id, s.album_id AS scene_album_id
     FROM burst_clusters bc
     LEFT JOIN scenes s ON s.id = bc.scene_id
     WHERE bc.id = $1`,
    [burstClusterId]
  );
  return result.rows[0] || null;
}

async function setBestPhoto(burstClusterId, photoId) {
  await pool.query("UPDATE burst_clusters SET best_photo_id = $1 WHERE id = $2", [
    photoId,
    burstClusterId,
  ]);
}

module.exports = { createBurstClusters, findByIdWithScene, setBestPhoto };
