// Sprint 4 — nhóm chọn ảnh chung (VD "Nhà trai", "Nhà gái") — xem migration 016.
const pool = require("../config/db");

const COLUMNS = "id, album_id, name, max_selectable_photos, created_at";

async function listForAlbum(albumId) {
  const result = await pool.query(
    `SELECT g.id, g.album_id, g.name, g.max_selectable_photos, g.created_at,
            (SELECT count(*)::int FROM clients c WHERE c.group_id = g.id) AS member_count,
            (SELECT count(DISTINCT s.photo_id)::int FROM selections s JOIN clients c ON c.id = s.client_id
              WHERE c.group_id = g.id) AS selected_count
     FROM selection_groups g WHERE g.album_id = $1 ORDER BY g.created_at`,
    [albumId]
  );
  return result.rows;
}

async function findByIdForAlbum(groupId, albumId) {
  const result = await pool.query(`SELECT ${COLUMNS} FROM selection_groups WHERE id = $1 AND album_id = $2`, [
    groupId,
    albumId,
  ]);
  return result.rows[0] || null;
}

async function findById(groupId) {
  const result = await pool.query(`SELECT ${COLUMNS} FROM selection_groups WHERE id = $1`, [groupId]);
  return result.rows[0] || null;
}

async function createGroup({ albumId, name, maxSelectablePhotos }) {
  const result = await pool.query(
    `INSERT INTO selection_groups (album_id, name, max_selectable_photos) VALUES ($1, $2, $3) RETURNING ${COLUMNS}`,
    [albumId, name, maxSelectablePhotos]
  );
  return result.rows[0];
}

async function updateGroup(groupId, albumId, { name, maxSelectablePhotos }) {
  const result = await pool.query(
    `UPDATE selection_groups
     SET name = COALESCE($3, name),
         max_selectable_photos = CASE WHEN $4::boolean THEN $5::int ELSE max_selectable_photos END
     WHERE id = $1 AND album_id = $2 RETURNING ${COLUMNS}`,
    [groupId, albumId, name ?? null, maxSelectablePhotos !== undefined, maxSelectablePhotos ?? null]
  );
  return result.rows[0] || null;
}

async function removeGroup(groupId, albumId) {
  const result = await pool.query("DELETE FROM selection_groups WHERE id = $1 AND album_id = $2", [groupId, albumId]);
  return result.rowCount > 0;
}

module.exports = { listForAlbum, findByIdForAlbum, findById, createGroup, updateGroup, removeGroup };
