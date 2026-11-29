// Security sprint — quyền riêng tư:
//  - PTG: nhật ký đồng ý tìm khuôn mặt của album (JSON / CSV), cho phép thiết bị mới cho 1 khách.
//  - Khách: xem dữ liệu của chính mình trong album, tự xoá dữ liệu của mình.
const albumModel = require("../models/albumModel");
const clientModel = require("../models/clientModel");
const privacyModel = require("../models/privacyModel");
const pool = require("../config/db");
const { deviceCookieName } = require("../services/clientIdentity");

function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  // Chặn CSV injection: ô bắt đầu bằng = + - @ bị Excel hiểu là công thức.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

async function consentAudit(req, res, next) {
  try {
    const album = await albumModel.findByIdForPhotographer(req.params.albumId, req.photographer.photographerId);
    if (!album) return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    const rows = await privacyModel.consentAuditForAlbum(album.id);
    if (req.query.format === "csv") {
      await privacyModel.recordAuditEvent({
        albumId: album.id,
        event: "consent_audit_exported",
        actor: "photographer",
        details: { rows: rows.length },
      });
      const header = ["Thời điểm", "Hành động", "Khách", "SĐT", "Tự khai tuổi", "Phiên bản nội dung", "IP", "Trình duyệt", "Đang đồng ý"];
      const lines = rows.map((row) =>
        [
          new Date(row.created_at).toISOString(),
          row.action === "granted" ? "Đồng ý" : "Rút đồng ý",
          row.client_name,
          row.client_phone,
          row.age_declaration === "minor" ? "Dưới 18" : row.age_declaration === "adult" ? "Từ 18" : "",
          row.consent_version ?? "",
          row.ip_address ?? "",
          row.user_agent ?? "",
          row.current_consent_at ? "Có" : "Không",
        ]
          .map(csvCell)
          .join(",")
      );
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="consent-audit-${album.id}.csv"`);
      return res.send(`﻿${[header.map(csvCell).join(","), ...lines].join("\r\n")}\r\n`);
    }
    res.json({ consent_logs: rows, events: await privacyModel.auditEventsForAlbum(album.id) });
  } catch (error) {
    next(error);
  }
}

/** PTG cho phép thiết bị mới (khách đổi điện thoại / xoá cookie). */
async function resetClientDevice(req, res, next) {
  try {
    const client = await privacyModel.findClientForPhotographer(req.params.clientId, req.photographer.photographerId);
    if (!client) return res.status(404).json({ error: "CLIENT_NOT_FOUND", message: "Không tìm thấy khách hàng" });
    await clientModel.resetAccessKey(client.id);
    await privacyModel.recordAuditEvent({ albumId: client.album_id, event: "device_reset", actor: "photographer" });
    res.json({ message: "Đã cho phép thiết bị mới — thiết bị kế tiếp khách dùng sẽ được nhận." });
  } catch (error) {
    next(error);
  }
}

/** Khách xem dữ liệu của chính mình trong album (quyền truy cập dữ liệu cá nhân). */
async function exportMyData(req, res, next) {
  try {
    const { album } = req.clientAccess;
    const account = await clientModel.findClientAccountByPhone(req.client.clientPhone);
    const client = account ? await clientModel.findClient({ albumId: album.id, clientAccountId: account.id }) : null;
    if (!client) {
      return res.json({ client: { name: req.client.clientName, phone: req.client.clientPhone }, stored: false });
    }
    const [selections, consentLogs, reviews] = await Promise.all([
      pool.query(
        `SELECT p.original_base_filename, s.selected_at FROM selections s JOIN photos p ON p.id = s.photo_id
         WHERE s.client_id = $1 ORDER BY s.selected_at`,
        [client.id]
      ),
      pool.query(
        `SELECT action, consent_version, age_declaration, created_at FROM face_search_consent_logs
         WHERE client_id = $1 ORDER BY created_at`,
        [client.id]
      ),
      pool.query(
        "SELECT decision, comment, created_at FROM version_reviews WHERE client_id = $1 ORDER BY created_at",
        [client.id]
      ),
    ]);
    const annotations = await pool.query(
      `SELECT p.original_base_filename, a.note_text, a.created_at FROM annotations a JOIN photos p ON p.id = a.photo_id
       WHERE a.client_id = $1 ORDER BY a.created_at`,
      [client.id]
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({
      stored: true,
      client: { name: req.client.clientName, phone: req.client.clientPhone },
      face_search: {
        consented_at: client.face_search_consent_at,
        declared_minor: client.is_minor_flagged,
        history: consentLogs.rows,
      },
      selections: selections.rows,
      annotations: annotations.rows,
      edit_reviews: reviews.rows,
    });
  } catch (error) {
    next(error);
  }
}

/** Khách xoá dữ liệu của mình trong album (không thể hoàn tác) + đăng xuất. */
async function eraseMyData(req, res, next) {
  try {
    if (req.body?.confirm !== true) {
      return res.status(400).json({ error: "CONFIRM_REQUIRED", message: "Cần xác nhận (confirm = true) để xoá dữ liệu" });
    }
    const { album } = req.clientAccess;
    const account = await clientModel.findClientAccountByPhone(req.client.clientPhone);
    const client = account ? await clientModel.findClient({ albumId: album.id, clientAccountId: account.id }) : null;
    const erased = client ? await privacyModel.eraseClientData(client.id, album.id) : null;
    res.clearCookie("client_session_token");
    res.clearCookie(deviceCookieName(album.id), { path: "/api/public" });
    res.json({ erased: erased ?? { selections: 0, annotations: 0, reviews: 0, consent_logs: 0, selfie_searches: 0 } });
  } catch (error) {
    next(error);
  }
}

module.exports = { consentAudit, resetClientDevice, exportMyData, eraseMyData };
