// Sprint 5 — bàn giao ảnh hoàn thiện + lịch sử (migration 017).
const pool = require("../config/db");

/**
 * Tạo 1 đợt bàn giao: với mỗi ảnh chọn phiên bản final (mới nhất ĐÃ DUYỆT, hoặc mới nhất nếu
 * policy = "latest"), ghi photos.final_version_id và delivery_items. Ảnh chưa có phiên bản
 * nào: "latest" giao ảnh gốc (version_id null), "approved" bỏ qua.
 * @param {{ albumId: string, title: string, note: string|null, photoIds: string[]|null,
 *           policy: "approved"|"latest", unlockDownloads: boolean }} input
 */
async function createDelivery({ albumId, title, note, photoIds, policy, unlockDownloads }) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT id FROM albums WHERE id = $1 FOR NO KEY UPDATE", [albumId]);
    // Lock before reading the review statuses to give candidate selection a fresh snapshot.
    const lockedPhotos = await db.query(
      `SELECT id FROM photos WHERE album_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
       ORDER BY id FOR UPDATE`,
      [albumId, photoIds]
    );
    const candidates = await db.query(
      `SELECT p.id AS photo_id, pick.id AS version_id, COALESCE(pick.size_bytes, p.file_size_bytes, 0) AS bytes
       FROM photos p
       LEFT JOIN LATERAL (
         SELECT v.id, v.size_bytes FROM photo_versions v
         WHERE v.photo_id = p.id AND ($3 = 'latest' OR v.review_status = 'approved')
         ORDER BY v.version_number DESC LIMIT 1
       ) pick ON true
       WHERE p.album_id = $1 AND p.id = ANY($2::uuid[])
       ORDER BY p.captured_at ASC NULLS LAST, p.original_base_filename ASC`,
      [albumId, lockedPhotos.rows.map(({ id }) => id), policy]
    );
    // "approved": chỉ ảnh có bản đã duyệt. "latest": bản mới nhất, ảnh chưa có bản sửa thì giao ảnh gốc.
    const items = candidates.rows.filter((row) => row.version_id || policy === "latest");
    if (items.length === 0) {
      const message = policy === "approved" ? "Chưa có ảnh nào có bản chỉnh sửa được khách duyệt." : "Không có ảnh nào để bàn giao.";
      throw Object.assign(new Error(message), { statusCode: 409, code: "NO_PHOTOS_FOR_DELIVERY" });
    }
    const totalBytes = items.reduce((sum, row) => sum + Number(row.bytes ?? 0), 0);
    const delivery = await db.query(
      `INSERT INTO deliveries (album_id, title, note, photo_count, total_bytes)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, album_id, title, note, photo_count, total_bytes, created_at`,
      [albumId, title, note, items.length, totalBytes]
    );
    const deliveryId = delivery.rows[0].id;
    await db.query(
      `INSERT INTO delivery_items (delivery_id, photo_id, version_id)
       SELECT $1, x.photo_id, x.version_id
       FROM unnest($2::uuid[], $3::uuid[]) AS x(photo_id, version_id)`,
      [deliveryId, items.map((row) => row.photo_id), items.map((row) => row.version_id)]
    );
    await db.query(
      `UPDATE photos p SET final_version_id = x.version_id
       FROM unnest($1::uuid[], $2::uuid[]) AS x(photo_id, version_id)
       WHERE p.id = x.photo_id AND x.version_id IS NOT NULL`,
      [items.map((row) => row.photo_id), items.map((row) => row.version_id)]
    );
    if (unlockDownloads) {
      await db.query("UPDATE albums SET download_zip_unlocked = true, updated_at = now() WHERE id = $1", [albumId]);
    }
    await db.query("COMMIT");
    return delivery.rows[0];
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

/** Lịch sử bàn giao của album: mỗi đợt + số lượt tải, kèm các lượt tải gần đây. */
async function listForAlbum(albumId) {
  const deliveries = await pool.query(
    `SELECT d.id, d.title, d.note, d.photo_count, d.total_bytes, d.created_at,
            (SELECT count(*)::int FROM delivery_downloads dd WHERE dd.delivery_id = d.id) AS download_count,
            (SELECT max(dd.created_at) FROM delivery_downloads dd WHERE dd.delivery_id = d.id) AS last_download_at
     FROM deliveries d WHERE d.album_id = $1 ORDER BY d.created_at DESC`,
    [albumId]
  );
  const downloads = await pool.query(
    `SELECT id, delivery_id, client_name, kind, photo_count, created_at
     FROM delivery_downloads WHERE album_id = $1 ORDER BY created_at DESC LIMIT 100`,
    [albumId]
  );
  return { deliveries: deliveries.rows, downloads: downloads.rows };
}

async function listItems(deliveryId, albumId) {
  const result = await pool.query(
    `SELECT di.photo_id, di.version_id, v.version_number, p.original_base_filename
     FROM delivery_items di
     JOIN deliveries d ON d.id = di.delivery_id
     JOIN photos p ON p.id = di.photo_id
     LEFT JOIN photo_versions v ON v.id = di.version_id
     WHERE di.delivery_id = $1 AND d.album_id = $2
     ORDER BY p.captured_at ASC NULLS LAST, p.original_base_filename ASC`,
    [deliveryId, albumId]
  );
  return result.rows;
}

/** Ghi 1 lượt khách tải ảnh hoàn thiện (gắn với đợt bàn giao mới nhất, nếu có). */
async function recordDownload({ albumId, clientId, clientName, kind, photoCount }) {
  await pool.query(
    `INSERT INTO delivery_downloads (album_id, delivery_id, client_id, client_name, kind, photo_count)
     VALUES ($1, (SELECT id FROM deliveries WHERE album_id = $1 ORDER BY created_at DESC LIMIT 1), $2, $3, $4, $5)`,
    [albumId, clientId, clientName, kind, photoCount]
  );
}

module.exports = { createDelivery, listForAlbum, listItems, recordDownload };
