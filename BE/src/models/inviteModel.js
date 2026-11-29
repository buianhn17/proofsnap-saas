// Sprint 4 — link mời cá nhân vào album (xem migration 016).
const crypto = require("node:crypto");
const pool = require("../config/db");
const { encrypt, decrypt } = require("../utils/crypto");

const COLUMN_NAMES = [
  "id", "album_id", "label", "client_name", "client_phone", "group_id", "permissions",
  "expires_at", "max_uses", "use_count", "revoked_at", "last_used_at", "created_at",
];
const INVITE_COLUMNS = COLUMN_NAMES.join(", ");
const PREFIXED_COLUMNS = COLUMN_NAMES.map((name) => `i.${name}`).join(", ");

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** Token 32 byte ngẫu nhiên, base64url (43 ký tự) — không đoán được. */
function generateToken() {
  return crypto.randomBytes(32).toString("base64url");
}

async function createInvite({ albumId, label, clientName, clientPhone, groupId, permissions, expiresAt, maxUses }) {
  const token = generateToken();
  const result = await pool.query(
    `INSERT INTO album_invites (
       album_id, token_hash, token_encrypted, label, client_name, client_phone, group_id,
       permissions, expires_at, max_uses
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING ${INVITE_COLUMNS}`,
    [
      albumId,
      hashToken(token),
      encrypt(token),
      label,
      clientName,
      clientPhone,
      groupId,
      JSON.stringify(permissions ?? {}),
      expiresAt,
      maxUses,
    ]
  );
  return { ...result.rows[0], token };
}

/** Danh sách link mời của album, kèm token (giải mã) để PTG copy lại link. */
async function listForAlbum(albumId) {
  const result = await pool.query(
    `SELECT ${PREFIXED_COLUMNS}, i.token_encrypted, g.name AS group_name,
            (SELECT count(*)::int FROM clients c WHERE c.invite_id = i.id) AS client_count
     FROM album_invites i LEFT JOIN selection_groups g ON g.id = i.group_id
     WHERE i.album_id = $1 ORDER BY i.created_at DESC`,
    [albumId]
  );
  return result.rows.map(({ token_encrypted: tokenEncrypted, ...row }) => {
    let token = null;
    try {
      token = decrypt(tokenEncrypted);
    } catch {
      // ENCRYPTION_KEY đổi -> không copy lại được, link cũ vẫn chạy (tra theo hash).
    }
    return { ...row, token };
  });
}

async function findById(inviteId, db = pool) {
  const result = await db.query(`SELECT ${INVITE_COLUMNS} FROM album_invites WHERE id = $1`, [inviteId]);
  return result.rows[0] || null;
}

async function findByIdForAlbum(inviteId, albumId) {
  const result = await pool.query(`SELECT ${INVITE_COLUMNS} FROM album_invites WHERE id = $1 AND album_id = $2`, [
    inviteId,
    albumId,
  ]);
  return result.rows[0] || null;
}

async function findByToken(token) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const result = await pool.query(`SELECT ${INVITE_COLUMNS} FROM album_invites WHERE token_hash = $1`, [
    hashToken(token),
  ]);
  return result.rows[0] || null;
}

/**
 * Ghi nhận 1 lần dùng link — nguyên tử: chỉ tăng khi link còn hiệu lực (chưa thu hồi, chưa
 * hết hạn, chưa dùng hết lượt). null = link không còn dùng được.
 */
async function consumeInvite(inviteId, db = pool) {
  const result = await db.query(
    `UPDATE album_invites SET use_count = use_count + 1, last_used_at = now()
     WHERE id = $1 AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())
       AND (max_uses IS NULL OR use_count < max_uses)
     RETURNING ${INVITE_COLUMNS}`,
    [inviteId]
  );
  return result.rows[0] || null;
}

const UPDATABLE = {
  label: "label",
  clientName: "client_name",
  clientPhone: "client_phone",
  groupId: "group_id",
  permissions: "permissions",
  expiresAt: "expires_at",
  maxUses: "max_uses",
};

async function updateInvite(inviteId, albumId, fields) {
  const entries = Object.entries(fields).filter(([key, value]) => UPDATABLE[key] && value !== undefined);
  if (entries.length === 0) return findByIdForAlbum(inviteId, albumId);
  const assignments = entries.map(([key], index) => `${UPDATABLE[key]} = $${index + 3}`);
  const values = entries.map(([key, value]) => (key === "permissions" ? JSON.stringify(value) : value));
  const result = await pool.query(
    `UPDATE album_invites SET ${assignments.join(", ")} WHERE id = $1 AND album_id = $2 RETURNING ${INVITE_COLUMNS}`,
    [inviteId, albumId, ...values]
  );
  return result.rows[0] || null;
}

async function revokeInvite(inviteId, albumId) {
  const result = await pool.query(
    `UPDATE album_invites SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1 AND album_id = $2
     RETURNING ${INVITE_COLUMNS}`,
    [inviteId, albumId]
  );
  return result.rows[0] || null;
}

async function removeInvite(inviteId, albumId) {
  const result = await pool.query("DELETE FROM album_invites WHERE id = $1 AND album_id = $2", [inviteId, albumId]);
  return result.rowCount > 0;
}

module.exports = {
  hashToken,
  createInvite,
  listForAlbum,
  findById,
  findByIdForAlbum,
  findByToken,
  consumeInvite,
  updateInvite,
  revokeInvite,
  removeInvite,
};
