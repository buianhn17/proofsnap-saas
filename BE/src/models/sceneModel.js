const pool = require("../config/db");

const { randomUUID } = require("node:crypto");

async function createScenes(albumId, scenes) {
  const entries = scenes.map((scene) => ({ ...scene, id: randomUUID() }));
  const { rows } = await pool.query(
    `INSERT INTO scenes (id, album_id, label, started_at, ended_at, sort_order, cull_key)
     SELECT id, $1, label, started_at, ended_at, sort_order, cull_key
     FROM jsonb_to_recordset($2::jsonb) AS x(
       id uuid, label text, started_at timestamptz, ended_at timestamptz, sort_order integer, cull_key text
     )
     ORDER BY cull_key NULLS LAST
     ON CONFLICT (album_id, cull_key) DO UPDATE SET cull_key = EXCLUDED.cull_key
     RETURNING id, album_id, label, started_at, ended_at, sort_order, cull_key`,
    [albumId, JSON.stringify(entries.map((entry) => ({
      id: entry.id,
      label: entry.label ?? null,
      started_at: entry.startedAt ?? null,
      ended_at: entry.endedAt ?? null,
      sort_order: entry.sortOrder ?? 0,
      cull_key: entry.cullKey ?? null,
    })))]
  );
  const byKey = new Map(rows.map(({ cull_key, ...scene }) => [cull_key ?? scene.id, scene]));
  return entries.map((entry) => byKey.get(entry.cullKey ?? entry.id));
}

async function findByIdAndAlbum(sceneId, albumId) {
  const result = await pool.query(
    "SELECT id, album_id FROM scenes WHERE id = $1 AND album_id = $2",
    [sceneId, albumId]
  );
  return result.rows[0] || null;
}

module.exports = { createScenes, findByIdAndAlbum };
