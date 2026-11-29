const pool = require("../config/db");
const { EMBEDDING_DIM } = require("../services/arcfaceService");

// Chặn sớm embedding sai số chiều/có NaN (ví dụ đổi model mà quên migrate) — pgvector cũng
// sẽ báo lỗi, nhưng thông báo ở đây dễ hiểu hơn và không để vector hỏng lọt vào query.
function toVectorLiteral(embedding) {
  if (embedding.length !== EMBEDDING_DIM || !embedding.every(Number.isFinite)) {
    throw new Error(`Embedding không hợp lệ: cần ${EMBEDDING_DIM} số thực`);
  }
  return `[${embedding.join(",")}]`;
}

// Bước 3.2 — lưu embedding của mọi khuôn mặt phát hiện được trong 1 ảnh (0, 1, hoặc nhiều
// khuôn mặt). Chạy trong 1 transaction vì luôn ghi theo lô cho 1 photo_id.
// replaceExisting: xóa embedding cũ của ảnh trong cùng transaction trước khi ghi — dùng cho
// script trích lại embedding (scripts/reindexFaceEmbeddings.js), chạy lại nhiều lần không bị
// nhân đôi dữ liệu, và ảnh không bao giờ ở trạng thái "đã xóa mà chưa ghi lại".
async function createEmbeddingsForPhoto(photoId, faces, { replaceExisting = false } = {}) {
  if (faces.length === 0 && !replaceExisting) return [];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (replaceExisting) {
      await client.query("DELETE FROM photo_face_embeddings WHERE photo_id = $1", [photoId]);
    }
    const rows = [];
    for (const face of faces) {
      const result = await client.query(
        `INSERT INTO photo_face_embeddings (photo_id, bbox_x, bbox_y, bbox_w, bbox_h, embedding)
         VALUES ($1, $2, $3, $4, $5, $6::vector)
         RETURNING id, photo_id, bbox_x, bbox_y, bbox_w, bbox_h, created_at`,
        [photoId, face.bbox.x, face.bbox.y, face.bbox.w, face.bbox.h, toVectorLiteral(face.embedding)]
      );
      rows.push(result.rows[0]);
    }
    await client.query("COMMIT");
    return rows;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Security sprint — ghi embedding của 1 ảnh từ hàng đợi NỀN, có chặn race với việc PTG bật cờ
 * "album có người dưới 18 tuổi":
 *   Trước: job kiểm tra cờ lúc BẮT ĐẦU, dò mặt vài giây, rồi mới ghi. PTG bật cờ đúng lúc đó ->
 *   skipFaceIndexForAlbum xoá embedding, rồi job ghi embedding MỚI vào + đặt 'done' -> album
 *   vị thành niên vẫn còn dữ liệu sinh trắc học (vi phạm L7).
 *   Giờ: trong CÙNG transaction, khoá dòng album (FOR SHARE — UPDATE cờ phải chờ), đọc lại cờ
 *   và trạng thái ảnh, chỉ ghi khi album vẫn không phải vị thành niên và ảnh vẫn 'pending'.
 * @returns {Promise<"done"|"skipped"|"gone">}
 */
async function storeEmbeddingsForQueuedPhoto(photoId, faces) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const state = await client.query(
      `SELECT a.is_minor_album, p.face_index_status
       FROM photos p JOIN albums a ON a.id = p.album_id
       WHERE p.id = $1
       FOR SHARE OF a, p`,
      [photoId]
    );
    const row = state.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return "gone";
    }
    if (row.is_minor_album) {
      await client.query("DELETE FROM photo_face_embeddings WHERE photo_id = $1", [photoId]);
      await client.query("UPDATE photos SET face_index_status = 'skipped' WHERE id = $1", [photoId]);
      await client.query("COMMIT");
      return "skipped";
    }
    if (row.face_index_status !== "pending") {
      // Job lặp (ảnh đã 'done' bởi job trước, hoặc đã 'skipped'): không đụng dữ liệu hiện có.
      await client.query("ROLLBACK");
      return "skipped";
    }
    await client.query("DELETE FROM photo_face_embeddings WHERE photo_id = $1", [photoId]);
    for (const face of faces) {
      await client.query(
        `INSERT INTO photo_face_embeddings (photo_id, bbox_x, bbox_y, bbox_w, bbox_h, embedding)
         VALUES ($1, $2, $3, $4, $5, $6::vector)`,
        [photoId, face.bbox.x, face.bbox.y, face.bbox.w, face.bbox.h, toVectorLiteral(face.embedding)]
      );
    }
    await client.query("UPDATE photos SET face_index_status = 'done' WHERE id = $1", [photoId]);
    await client.query("COMMIT");
    return "done";
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Security sprint — tìm ảnh bằng selfie với kiểm tra đồng ý NGAY LÚC TRUY VẤN. Trước: đồng ý
 * được kiểm tra trước bước dò mặt (vài giây); khách rút đồng ý / PTG bật cờ vị thành niên trong
 * khoảng đó thì lượt tìm vẫn chạy và trả kết quả. Giờ: khoá dòng khách + album (FOR SHARE —
 * rút đồng ý là UPDATE nên phải chờ), đọc lại, rồi mới so khớp + ghi lịch sử trong cùng tx.
 * @returns {Promise<{ status: "ok", matches: object[] } | { status: "consent_revoked" | "minor" }>}
 */
async function searchWithConsentGuard({ clientId, albumId, embedding, maxDistance, limit }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const state = await client.query(
      `SELECT c.face_search_consent_at, c.is_minor_flagged, a.is_minor_album
       FROM clients c JOIN albums a ON a.id = c.album_id
       WHERE c.id = $1 AND a.id = $2
       FOR SHARE OF c, a`,
      [clientId, albumId]
    );
    const row = state.rows[0];
    if (!row || !row.face_search_consent_at) {
      await client.query("ROLLBACK");
      return { status: "consent_revoked" };
    }
    if (row.is_minor_album || row.is_minor_flagged === true) {
      await client.query("ROLLBACK");
      return { status: "minor" };
    }
    // Giữ khuôn mặt gần nhất trong mỗi ảnh, rồi xếp ảnh theo khoảng cách cosine.
    const result = await client.query(
      `SELECT * FROM (
         SELECT DISTINCT ON (p.id)
           p.id, p.original_base_filename, p.width, p.height, p.created_at,
           p.burst_cluster_id, p.is_best_in_cluster,
           (fe.embedding <=> $2::vector) AS distance
         FROM photo_face_embeddings fe
         JOIN photos p ON p.id = fe.photo_id
         WHERE p.album_id = $1
         ORDER BY p.id, fe.embedding <=> $2::vector ASC
       ) matched
       WHERE distance < $3
       ORDER BY distance ASC
       LIMIT $4`,
      [albumId, toVectorLiteral(embedding), maxDistance, limit]
    );
    await client.query("INSERT INTO client_selfie_searches (client_id, matched_photo_count) VALUES ($1, $2)", [
      clientId,
      result.rows.length,
    ]);
    await client.query("COMMIT");
    return { status: "ok", matches: result.rows };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { createEmbeddingsForPhoto, storeEmbeddingsForQueuedPhoto, searchWithConsentGuard };
