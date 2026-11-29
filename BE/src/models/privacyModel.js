// Security sprint — nhật ký đồng ý, sự kiện quyền riêng tư, xoá dữ liệu khách, lưu giữ dữ liệu.
const pool = require("../config/db");

/** Phiên bản nội dung đồng ý xử lý dữ liệu khuôn mặt — đổi khi đổi văn bản ở FaceSearchPage. */
const FACE_CONSENT_VERSION = "2026-11-v2";

async function recordConsentEvent({ clientId, action, ipAddress, userAgent, ageDeclaration = null }) {
  await pool.query(
    `INSERT INTO face_search_consent_logs (client_id, ip_address, user_agent, action, consent_version, age_declaration)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [clientId, ipAddress || null, userAgent ? String(userAgent).slice(0, 500) : null, action, FACE_CONSENT_VERSION, ageDeclaration]
  );
}

async function recordAuditEvent({ albumId, event, actor, details = {} }) {
  await pool.query(
    "INSERT INTO privacy_audit_events (album_id, event, actor, details) VALUES ($1, $2, $3, $4)",
    [albumId, event, actor, JSON.stringify(details)]
  );
}

/** Khách của album thuộc PTG (null nếu không phải của PTG này). */
async function findClientForPhotographer(clientId, photographerId) {
  const result = await pool.query(
    `SELECT c.id, c.album_id FROM clients c JOIN albums a ON a.id = c.album_id
     WHERE c.id = $1 AND a.photographer_id = $2`,
    [clientId, photographerId]
  );
  return result.rows[0] || null;
}

/**
 * Nhật ký đồng ý của album cho PTG: trạng thái hiện tại từng khách + mọi lần đồng ý / rút
 * đồng ý (IP, trình duyệt, phiên bản nội dung, tự khai độ tuổi).
 */
async function consentAuditForAlbum(albumId) {
  const result = await pool.query(
    `SELECT l.id, l.created_at, l.action, l.consent_version, l.age_declaration,
            host(l.ip_address) AS ip_address, l.user_agent,
            c.id AS client_id, ca.full_name AS client_name, ca.phone_number AS client_phone,
            c.face_search_consent_at AS current_consent_at, c.is_minor_flagged
     FROM face_search_consent_logs l
     JOIN clients c ON c.id = l.client_id
     JOIN client_accounts ca ON ca.id = c.client_account_id
     WHERE c.album_id = $1
     ORDER BY l.created_at DESC`,
    [albumId]
  );
  return result.rows;
}

async function auditEventsForAlbum(albumId) {
  const result = await pool.query(
    "SELECT id, event, actor, details, created_at FROM privacy_audit_events WHERE album_id = $1 ORDER BY created_at DESC LIMIT 200",
    [albumId]
  );
  return result.rows;
}

/**
 * Khách tự xoá dữ liệu của mình trong 1 album: lựa chọn, ghi chú, duyệt bản sửa, đồng ý tìm
 * khuôn mặt + nhật ký đồng ý, lịch sử tìm bằng selfie (xoá bản ghi clients, CASCADE). Ghi 1 sự
 * kiện KHÔNG chứa dữ liệu cá nhân (số lượng đã xoá) làm bằng chứng đã thực hiện yêu cầu.
 */
async function eraseClientData(clientId, albumId) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const counts = await db.query(
      `SELECT
         (SELECT count(*)::int FROM selections WHERE client_id = $1) AS selections,
         (SELECT count(*)::int FROM annotations WHERE client_id = $1) AS annotations,
         (SELECT count(*)::int FROM version_reviews WHERE client_id = $1) AS reviews,
         (SELECT count(*)::int FROM face_search_consent_logs WHERE client_id = $1) AS consent_logs,
         (SELECT count(*)::int FROM client_selfie_searches WHERE client_id = $1) AS selfie_searches`,
      [clientId]
    );
    await db.query("DELETE FROM clients WHERE id = $1 AND album_id = $2", [clientId, albumId]);
    await db.query(
      "INSERT INTO privacy_audit_events (album_id, event, actor, details) VALUES ($1, 'client_data_erased', 'client', $2)",
      [albumId, JSON.stringify(counts.rows[0])]
    );
    await db.query("COMMIT");
    return counts.rows[0];
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

/**
 * Lưu giữ dữ liệu tối thiểu: sau 365 ngày bỏ IP + trình duyệt khỏi nhật ký đồng ý (giữ mốc
 * thời gian + hành động làm bằng chứng), sau 90 ngày xoá lịch sử tìm bằng selfie.
 */
async function purgeExpiredPersonalData() {
  const logs = await pool.query(
    `UPDATE face_search_consent_logs SET ip_address = NULL, user_agent = NULL
     WHERE created_at < now() - interval '365 days' AND (ip_address IS NOT NULL OR user_agent IS NOT NULL)`
  );
  const searches = await pool.query(
    "DELETE FROM client_selfie_searches WHERE searched_at < now() - interval '90 days'"
  );
  if (logs.rowCount + searches.rowCount > 0) {
    await recordAuditEvent({
      albumId: null,
      event: "retention_purge",
      actor: "system",
      details: { consent_logs_anonymised: logs.rowCount, selfie_searches_deleted: searches.rowCount },
    });
  }
  return { consentLogsAnonymised: logs.rowCount, selfieSearchesDeleted: searches.rowCount };
}

module.exports = {
  FACE_CONSENT_VERSION,
  recordConsentEvent,
  recordAuditEvent,
  findClientForPhotographer,
  consentAuditForAlbum,
  auditEventsForAlbum,
  eraseClientData,
  purgeExpiredPersonalData,
};
