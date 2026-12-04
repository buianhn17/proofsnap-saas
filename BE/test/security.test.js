// Kiểm thử Security sprint — mỗi test tái hiện đúng tình huống tấn công / race đã sửa:
//   S1 OAuth: state + PKCE, OAuth client riêng mỗi request (2 người đăng nhập song song không
//      nhận nhầm phiên), thiếu quyền Drive, role confusion, đăng xuất phía server.
//   S2 Khách: đổi PIN huỷ phiên cũ; SĐT của người khác trên thiết bị khác chỉ được xem.
//   S3 Face Search: bật cờ vị thành niên giữa lúc trích embedding; rút đồng ý giữa lúc tìm.
//   S4 Đồng ý & quyền riêng tư: nhật ký đồng ý/rút đồng ý, CSV chống injection, khách tự xoá dữ liệu.
//   S5 Rate limit, giới hạn đồng thời, header bảo mật, chữ ký file.
require("dotenv").config();

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test, before, after } = require("node:test");
const express = require("express");
const jwt = require("jsonwebtoken");
const request = require("supertest");
const bcrypt = require("bcryptjs");
const { loadEnv } = require("../src/config/env");
const { deviceCookie } = require("./helpers/clientDevice");

loadEnv();

// --- Giả lập Google OAuth (phải thay TRƯỚC khi nạp app) ---
const googleOAuth = require("../src/config/googleOAuth");
const { google } = require("googleapis");
const fakeGoogle = { codes: new Map(), clientsCreated: 0 };

class FakeOAuthClient {
  constructor() {
    fakeGoogle.clientsCreated += 1;
    this.credentials = {};
  }
  async generateCodeVerifierAsync() {
    return { codeVerifier: "verifier-123", codeChallenge: "challenge-abc" };
  }
  generateAuthUrl(options) {
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    for (const [key, value] of Object.entries(options)) url.searchParams.set(key, Array.isArray(value) ? value.join(" ") : String(value));
    return url.toString();
  }
  async getToken({ code, codeVerifier }) {
    const entry = fakeGoogle.codes.get(code);
    if (!entry || codeVerifier !== "verifier-123") throw new Error("invalid_grant");
    // Chậm có chủ đích: 2 callback song song xen kẽ nhau (lộ bug client dùng chung).
    await new Promise((resolve) => setTimeout(resolve, entry.delayMs));
    return { tokens: { access_token: `at-${code}`, refresh_token: `rt-${code}`, scope: entry.scope } };
  }
  setCredentials(tokens) {
    this.credentials = tokens;
  }
}
googleOAuth.createOAuthClient = () => new FakeOAuthClient();
google.oauth2 = ({ auth }) => ({
  userinfo: {
    get: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const code = String(auth.credentials.access_token).replace(/^at-/, "");
      const entry = fakeGoogle.codes.get(code);
      return { data: { id: entry.googleId, email: entry.email, name: entry.email, verified_email: true } };
    },
  },
});

const faceIndexQueue = require("../src/services/faceIndexQueue");
faceIndexQueue.enqueueFaceIndex = () => {};

const pool = require("../src/config/db");
const redis = require("../src/config/redis");
const { runMigrations } = require("../src/config/migrations");
const { createApp } = require("../src/app");
const { EMBEDDING_DIM } = require("../src/services/arcfaceService");
const embeddingModel = require("../src/models/photoFaceEmbeddingModel");
const privacyModel = require("../src/models/privacyModel");
const { rateLimit, concurrencyLimit } = require("../src/middlewares/rateLimit");
const { looksLikeRaw, isJpeg } = require("../src/utils/fileSignatures");

const app = createApp();
const ctx = { googleIds: [] };
const DRIVE_SCOPE = "openid email profile https://www.googleapis.com/auth/drive.file";

function flowCookieFrom(res) {
  return res.headers["set-cookie"].find((c) => c.startsWith("oauth_flow=")).split(";")[0];
}

function sessionFrom(res) {
  const raw = res.headers["set-cookie"]?.find((c) => c.startsWith("session_token="));
  return raw ? raw.split(";")[0] : null;
}

async function startLogin() {
  const res = await request(app).get("/api/auth/google");
  const url = new URL(res.headers.location);
  return { res, state: url.searchParams.get("state"), flow: flowCookieFrom(res) };
}

async function createAlbum(fields = {}) {
  const pinHash = fields.pin ? await bcrypt.hash(fields.pin, 4) : null;
  const result = await pool.query(
    `INSERT INTO albums (photographer_id, name, drive_folder_id, pin_enabled, pin_hash, compression_preset_id, is_minor_album)
     VALUES ($1, 'Album Security', 'fake-folder', $2, $3, 1, $4) RETURNING id`,
    [ctx.ptg.id, Boolean(pinHash), pinHash, fields.minor ?? false]
  );
  return result.rows[0].id;
}

async function createPhoto(albumId, status = "pending") {
  const result = await pool.query(
    `INSERT INTO photos (album_id, drive_file_id, original_base_filename, face_index_status)
     VALUES ($1, $2, 'IMG_SEC', $3) RETURNING id`,
    [albumId, `drive-${randomUUID()}`, status]
  );
  return result.rows[0].id;
}

function fakeFace(seed = 1) {
  const embedding = Array.from({ length: EMBEDDING_DIM }, (_, i) => Math.sin(i * seed));
  const norm = Math.hypot(...embedding);
  return { bbox: { x: 10, y: 10, w: 40, h: 40 }, embedding: embedding.map((v) => v / norm) };
}

async function embeddingCount(photoId) {
  const result = await pool.query("SELECT count(*)::int AS n FROM photo_face_embeddings WHERE photo_id = $1", [photoId]);
  return result.rows[0].n;
}

function clientCookie(albumId, phone, { device = phone, pv, name = "Khách" } = {}) {
  const token = jwt.sign(
    { role: "client", albumId, clientName: name, clientPhone: phone, ...(pv ? { pv } : {}) },
    process.env.JWT_SECRET
  );
  return `client_session_token=${token}; ${deviceCookie(albumId, device)}`;
}

before(async () => {
  await runMigrations({ logger: { log() {} } });
  const id = randomUUID();
  await pool.query(
    `INSERT INTO photographers (id, google_id, email, display_name, oauth_refresh_token_encrypted)
     VALUES ($1, $2, $3, 'Security Test', 'test-only')`,
    [id, `security-${id}`, `${id}@security-test.invalid`]
  );
  ctx.ptg = { id, cookie: `session_token=${jwt.sign({ photographerId: id, email: "x" }, process.env.JWT_SECRET)}` };
});

after(async () => {
  await pool.query("DELETE FROM client_accounts WHERE email LIKE '0911600%@client.lensproof.local'");
  await pool.query("DELETE FROM photographers WHERE id = $1 OR google_id = ANY($2::text[])", [ctx.ptg.id, ctx.googleIds]);
});

// ------------------------------------------------------------------ S1 OAuth

test("S1: login redirect carries state + PKCE S256 and a signed flow cookie", async () => {
  const { res, state, flow } = await startLogin();
  assert.equal(res.statusCode, 302);
  const url = new URL(res.headers.location);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), "challenge-abc");
  assert.ok(state && state.length >= 40);
  assert.match(flow, /^oauth_flow=/);
});

test("S1: callback rejects a missing or forged state (login CSRF)", async () => {
  const noCookie = await request(app).get("/api/auth/google/callback?code=abc&state=xyz");
  assert.match(noCookie.headers.location, /error=invalid_state/);

  const { flow } = await startLogin();
  const forged = await request(app).get("/api/auth/google/callback?code=abc&state=attacker").set("Cookie", flow);
  assert.match(forged.headers.location, /error=invalid_state/);
});

test("S1: two concurrent logins each get their own account (no shared OAuth client)", async () => {
  const users = ["alice", "bob"].map((name, index) => {
    const googleId = `g-${name}-${randomUUID()}`;
    ctx.googleIds.push(googleId);
    const code = `code-${name}-${randomUUID()}`;
    // Alice chậm hơn: callback của Bob chạy xen giữa lúc Alice đổi code lấy token.
    fakeGoogle.codes.set(code, { googleId, email: `${name}-${googleId}@sec.invalid`, scope: DRIVE_SCOPE, delayMs: index === 0 ? 80 : 5 });
    return { code, googleId };
  });
  const before = fakeGoogle.clientsCreated;
  const results = await Promise.all(
    users.map(async (user) => {
      const { state, flow } = await startLogin();
      return request(app).get(`/api/auth/google/callback?code=${user.code}&state=${state}`).set("Cookie", flow);
    })
  );
  assert.ok(fakeGoogle.clientsCreated - before >= 4, "mỗi request 1 OAuth client riêng");
  for (const [index, res] of results.entries()) {
    assert.match(res.headers.location, /\/admin\/dashboard/);
    const me = await request(app).get("/api/auth/me").set("Cookie", sessionFrom(res));
    const row = await pool.query("SELECT id FROM photographers WHERE google_id = $1", [users[index].googleId]);
    assert.equal(me.body.photographer.id, row.rows[0].id, "phiên thuộc đúng tài khoản Google của người đó");
  }
});

test("S1: a login without the Drive permission is refused", async () => {
  const code = `code-nodrive-${randomUUID()}`;
  fakeGoogle.codes.set(code, { googleId: `g-${code}`, email: `${code}@sec.invalid`, scope: "openid email profile", delayMs: 0 });
  const { state, flow } = await startLogin();
  const res = await request(app).get(`/api/auth/google/callback?code=${code}&state=${state}`).set("Cookie", flow);
  assert.match(res.headers.location, /error=drive_scope_missing/);
  assert.equal(sessionFrom(res), null);
});

test("S1: logout persists without Redis and logout-all revokes all sessions", async (t) => {
  const clientToken = jwt.sign({ role: "client", albumId: randomUUID(), clientName: "x", clientPhone: "0911600999" }, process.env.JWT_SECRET);
  assert.equal((await request(app).get("/api/auth/me").set("Cookie", `session_token=${clientToken}`)).statusCode, 401);

  // PTG riêng cho test này — "đăng xuất mọi thiết bị" không ảnh hưởng phiên của các test khác.
  const ownerId = randomUUID();
  ctx.googleIds.push(`logout-${ownerId}`);
  await pool.query(
    `INSERT INTO photographers (id, google_id, email, oauth_refresh_token_encrypted) VALUES ($1, $2, $3, 'x')`,
    [ownerId, `logout-${ownerId}`, `${ownerId}@logout.invalid`]
  );
  const legacy = `session_token=${jwt.sign({ photographerId: ownerId, email: "x" }, process.env.JWT_SECRET)}`;
  const sign = () =>
    `session_token=${jwt.sign({ photographerId: ownerId, email: "x", role: "photographer", sv: 1 }, process.env.JWT_SECRET, { jwtid: randomUUID(), expiresIn: 600 })}`;
  const laptop = sign();
  const phone = sign();
  assert.equal((await request(app).get("/api/auth/me").set("Cookie", laptop)).statusCode, 200);
  t.mock.method(redis, "exists", async () => { throw new Error("Redis unavailable"); });
  t.mock.method(redis, "set", async () => { throw new Error("Redis unavailable"); });
  assert.equal((await request(app).post("/api/auth/logout").set("Cookie", laptop)).status, 200);
  assert.equal((await request(app).get("/api/auth/me").set("Cookie", laptop)).statusCode, 401, "token đã đăng xuất không dùng lại được");
  assert.equal((await request(app).get("/api/auth/me").set("Cookie", phone)).statusCode, 200, "thiết bị khác vẫn đăng nhập");

  await request(app).post("/api/auth/logout-all").set("Cookie", phone);
  assert.equal((await request(app).get("/api/auth/me").set("Cookie", phone)).statusCode, 401);
  assert.equal((await request(app).get("/api/auth/me").set("Cookie", legacy)).statusCode, 401, "token cũ (không có sv) cũng hết hiệu lực");
});

// ------------------------------------------------------------------ S2 Khách

test("S2: changing the album PIN ends sessions opened with the old PIN", async () => {
  const albumId = await createAlbum({ pin: "1234" });
  const enter = await request(app)
    .post(`/api/public/albums/${albumId}/verify-pin`)
    .send({ pin: "1234", name: "Lan", phone: "0911600101" });
  assert.equal(enter.statusCode, 200);
  const cookie = enter.headers["set-cookie"].map((c) => c.split(";")[0]).join("; ");
  assert.equal((await request(app).get(`/api/public/albums/${albumId}`).set("Cookie", cookie)).statusCode, 200);

  await pool.query("UPDATE albums SET pin_hash = $2 WHERE id = $1", [albumId, await bcrypt.hash("9999", 4)]);
  const after = await request(app).get(`/api/public/albums/${albumId}`).set("Cookie", cookie);
  assert.equal(after.statusCode, 401);
  assert.equal(after.body.error, "PIN_CHANGED");
});

test("S2: someone else's phone number on another device can only view", async () => {
  const albumId = await createAlbum();
  const photoId = await createPhoto(albumId, "skipped");
  const owner = clientCookie(albumId, "0911600201", { device: "owner-phone" });
  const intruder = clientCookie(albumId, "0911600201", { device: "intruder-laptop" });

  assert.equal((await request(app).post(`/api/public/albums/${albumId}/photos/${photoId}/select`).set("Cookie", owner)).statusCode, 200);

  const view = await request(app).get(`/api/public/albums/${albumId}/photos`).set("Cookie", intruder);
  assert.equal(view.statusCode, 200, "vẫn xem được ảnh");
  assert.equal(view.body.photos[0].is_selected, false, "không thấy lựa chọn của chủ SĐT");
  const albumRes = await request(app).get(`/api/public/albums/${albumId}`).set("Cookie", intruder);
  assert.equal(albumRes.body.access.identity_verified, false);

  for (const [method, url] of [
    ["post", `/api/public/albums/${albumId}/photos/${photoId}/select`],
    ["post", `/api/public/albums/${albumId}/complete`],
    ["get", `/api/public/albums/${albumId}/photos/${photoId}/annotations`],
    ["get", `/api/public/albums/${albumId}/face-search/consent`],
    ["get", `/api/public/albums/${albumId}/me/data`],
  ]) {
    const res = await request(app)[method](url).set("Cookie", intruder).send({});
    assert.equal(res.statusCode, 403, `${method} ${url}`);
    assert.equal(res.body.error, "DEVICE_NOT_VERIFIED");
  }

  // PTG cho phép thiết bị mới -> thiết bị kế tiếp nhận quyền.
  const clientRow = await pool.query("SELECT c.id FROM clients c WHERE c.album_id = $1", [albumId]);
  const reset = await request(app).post(`/api/clients/${clientRow.rows[0].id}/reset-device`).set("Cookie", ctx.ptg.cookie);
  assert.equal(reset.statusCode, 200);
  const claimed = await request(app).get(`/api/public/albums/${albumId}/photos`).set("Cookie", intruder);
  assert.equal(claimed.body.photos[0].is_selected, true);
  const ownerNow = await request(app).post(`/api/public/albums/${albumId}/photos/${photoId}/select`).set("Cookie", owner);
  assert.equal(ownerNow.statusCode, 403, "thiết bị cũ mất quyền sau khi PTG cấp lại");
});

// ------------------------------------------------------------------ S3 Face Search

test("S3: flagging the album as minor while an index job runs leaves no embeddings", async () => {
  const albumId = await createAlbum();
  const photoId = await createPhoto(albumId);

  // Mô phỏng PTG đang bật cờ vị thành niên: transaction giữ khoá dòng album.
  const ptgTx = await pool.connect();
  await ptgTx.query("BEGIN");
  await ptgTx.query("UPDATE albums SET is_minor_album = true WHERE id = $1", [albumId]);
  const job = embeddingModel.storeEmbeddingsForQueuedPhoto(photoId, [fakeFace(1)]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await ptgTx.query("COMMIT");
  ptgTx.release();

  assert.equal(await job, "skipped", "job phải chờ khoá rồi thấy cờ vị thành niên");
  assert.equal(await embeddingCount(photoId), 0);
  const status = await pool.query("SELECT face_index_status FROM photos WHERE id = $1", [photoId]);
  assert.equal(status.rows[0].face_index_status, "skipped");
});

test("S3: a duplicate index job never wipes embeddings of an already indexed photo", async () => {
  const albumId = await createAlbum();
  const photoId = await createPhoto(albumId);
  assert.equal(await embeddingModel.storeEmbeddingsForQueuedPhoto(photoId, [fakeFace(2)]), "done");
  assert.equal(await embeddingModel.storeEmbeddingsForQueuedPhoto(photoId, []), "skipped");
  assert.equal(await embeddingCount(photoId), 1);
});

test("S3: consent is re-checked at match time, not only before face detection", async () => {
  const albumId = await createAlbum();
  const photoId = await createPhoto(albumId);
  await embeddingModel.storeEmbeddingsForQueuedPhoto(photoId, [fakeFace(3)]);
  const account = await pool.query(
    `INSERT INTO client_accounts (email, password_hash, full_name, phone_number)
     VALUES ('0911600301@client.lensproof.local', 'x', 'Khách', '0911600301') RETURNING id`
  );
  const client = await pool.query(
    "INSERT INTO clients (album_id, client_account_id, face_search_consent_at) VALUES ($1, $2, now()) RETURNING id",
    [albumId, account.rows[0].id]
  );
  const search = () =>
    embeddingModel.searchWithConsentGuard({
      clientId: client.rows[0].id,
      albumId,
      embedding: fakeFace(3).embedding,
      maxDistance: 0.42,
      limit: 10,
    });
  const ok = await search();
  assert.equal(ok.status, "ok");
  assert.equal(ok.matches[0].id, photoId);

  await pool.query("UPDATE clients SET face_search_consent_at = NULL WHERE id = $1", [client.rows[0].id]);
  assert.equal((await search()).status, "consent_revoked");
  await pool.query("UPDATE clients SET face_search_consent_at = now() WHERE id = $1", [client.rows[0].id]);
  await pool.query("UPDATE albums SET is_minor_album = true WHERE id = $1", [albumId]);
  assert.equal((await search()).status, "minor");
  const searches = await pool.query("SELECT count(*)::int AS n FROM client_selfie_searches WHERE client_id = $1", [client.rows[0].id]);
  assert.equal(searches.rows[0].n, 1, "chỉ lượt tìm hợp lệ được ghi lại");
});

// ------------------------------------------------------------------ S4 Đồng ý & quyền riêng tư

test("S4: consent audit logs grants AND revocations; CSV is injection-safe", async () => {
  const albumId = await createAlbum();
  const cookie = clientCookie(albumId, "0911600401", { name: "=HYPERLINK(\"http://evil\")" });
  const grant = await request(app)
    .post(`/api/public/albums/${albumId}/face-search/consent`)
    .set("Cookie", cookie)
    .send({ agree: true, is_minor: false });
  assert.equal(grant.statusCode, 200, JSON.stringify(grant.body));
  const revoke = await request(app).post(`/api/public/albums/${albumId}/face-search/consent/revoke`).set("Cookie", cookie);
  assert.equal(revoke.statusCode, 200);

  const audit = await request(app).get(`/api/albums/${albumId}/consent-audit`).set("Cookie", ctx.ptg.cookie);
  assert.deepEqual(audit.body.consent_logs.map((l) => l.action).sort(), ["granted", "revoked"]);
  const granted = audit.body.consent_logs.find((l) => l.action === "granted");
  assert.equal(granted.age_declaration, "adult");
  assert.equal(granted.consent_version, privacyModel.FACE_CONSENT_VERSION);

  const csv = await request(app).get(`/api/albums/${albumId}/consent-audit?format=csv`).set("Cookie", ctx.ptg.cookie);
  assert.equal(csv.statusCode, 200);
  assert.ok(csv.text.includes(`"'=HYPERLINK(""http://evil"")"`), "công thức bị vô hiệu hoá bằng dấu '");
  const events = await request(app).get(`/api/albums/${albumId}/consent-audit`).set("Cookie", ctx.ptg.cookie);
  assert.ok(events.body.events.some((e) => e.event === "consent_audit_exported"));
});

test("S4: a client can export and erase their own data, leaving a PII-free audit record", async () => {
  const albumId = await createAlbum();
  const photoId = await createPhoto(albumId, "skipped");
  const cookie = clientCookie(albumId, "0911600501");
  await request(app).post(`/api/public/albums/${albumId}/photos/${photoId}/select`).set("Cookie", cookie);

  const data = await request(app).get(`/api/public/albums/${albumId}/me/data`).set("Cookie", cookie);
  assert.equal(data.body.selections.length, 1);

  assert.equal((await request(app).post(`/api/public/albums/${albumId}/me/erase`).set("Cookie", cookie).send({})).statusCode, 400);
  const erase = await request(app).post(`/api/public/albums/${albumId}/me/erase`).set("Cookie", cookie).send({ confirm: true });
  assert.equal(erase.statusCode, 200);
  assert.equal(erase.body.erased.selections, 1);
  const left = await pool.query("SELECT count(*)::int AS n FROM clients WHERE album_id = $1", [albumId]);
  assert.equal(left.rows[0].n, 0);
  const audit = await pool.query("SELECT details FROM privacy_audit_events WHERE album_id = $1 AND event = 'client_data_erased'", [albumId]);
  assert.equal(audit.rows[0].details.selections, 1);
  assert.ok(!JSON.stringify(audit.rows[0].details).includes("0911600501"), "không lưu SĐT trong sự kiện");
});

test("S4: retention job anonymises consent logs older than a year", async () => {
  const albumId = await createAlbum();
  const account = await pool.query(
    `INSERT INTO client_accounts (email, password_hash, full_name, phone_number)
     VALUES ('0911600601@client.lensproof.local', 'x', 'Cũ', '0911600601') RETURNING id`
  );
  const client = await pool.query("INSERT INTO clients (album_id, client_account_id) VALUES ($1, $2) RETURNING id", [albumId, account.rows[0].id]);
  await pool.query(
    `INSERT INTO face_search_consent_logs (client_id, ip_address, user_agent, created_at)
     VALUES ($1, '10.0.0.1', 'UA', now() - interval '400 days')`,
    [client.rows[0].id]
  );
  await privacyModel.purgeExpiredPersonalData();
  const row = await pool.query("SELECT ip_address, user_agent FROM face_search_consent_logs WHERE client_id = $1", [client.rows[0].id]);
  assert.equal(row.rows[0].ip_address, null);
  assert.equal(row.rows[0].user_agent, null);
});

// ------------------------------------------------------------------ S5 Rate limit & upload

test("S5: rate limit returns 429 with Retry-After; concurrency limit sheds load with 503", async () => {
  const mini = express();
  const name = `test-${randomUUID()}`;
  mini.get("/", rateLimit({ name, windowSeconds: 60, max: 2 }), (req, res) => res.json({ ok: true }));
  assert.equal((await request(mini).get("/")).statusCode, 200);
  assert.equal((await request(mini).get("/")).statusCode, 200);
  const blocked = await request(mini).get("/");
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers["retry-after"]) > 0);
  await redis.del(`rl:${name}:::ffff:127.0.0.1`, `rl:${name}:127.0.0.1`, `rl:${name}:::1`).catch(() => {});

  const slow = express();
  slow.get("/", concurrencyLimit({ max: 1, maxQueue: 0 }), (req, res) => setTimeout(() => res.json({ ok: true }), 100));
  const [first, second] = await Promise.all([request(slow).get("/"), new Promise((r) => setTimeout(r, 20)).then(() => request(slow).get("/"))]);
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 503);
});

test("S5: API responses carry security headers and hide the framework", async () => {
  const res = await request(app).get("/api/health");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["x-frame-options"], "DENY");
  assert.match(res.headers["content-security-policy"], /default-src 'none'/);
  assert.equal(res.headers["x-powered-by"], undefined);
});

test("S5: file signatures — renamed non-image files are rejected", () => {
  const cr3 = Buffer.from([0, 0, 0, 0x18, ...Buffer.from("ftypcrx ")]);
  assert.equal(looksLikeRaw(cr3, "cr3"), true);
  assert.equal(looksLikeRaw(Buffer.from([0x49, 0x49, 0x2a, 0x00]), "nef"), true);
  assert.equal(looksLikeRaw(Buffer.from("FUJIFILMCCD-RAW 0201"), "raf"), true);
  assert.equal(looksLikeRaw(Buffer.from("MZ\x90\x00 this is an exe"), "cr3"), false);
  assert.equal(looksLikeRaw(Buffer.from("<html>"), "dng"), false);
  assert.equal(isJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xe1])), true);
});
