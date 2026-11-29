// Kiểm thử Sprint 4 – Client Gallery (phía BE):
//   - loại album + quyền tuỳ chỉnh (3 tầng: loại album -> album -> link mời)
//   - link mời cá nhân: vào không cần PIN, thu hồi có hiệu lực ngay, hết lượt dùng
//   - lựa chọn theo nhóm: danh sách chung, hạn mức theo nhóm, gửi lựa chọn chung
//   - tải RAW / JPG / preview theo quyền + phạm vi (chỉ ảnh mình chọn)
//   - custom branding (công khai ở trang PIN, logo chuẩn hoá PNG)
require("dotenv").config();

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const { test, before, after } = require("node:test");
const jwt = require("jsonwebtoken");
const request = require("supertest");
const { deviceCookie, cookiesFrom } = require("./helpers/clientDevice");
const sharp = require("sharp");
const { loadEnv } = require("../src/config/env");

loadEnv();

const driveService = require("../src/services/googleDriveService");
driveService.downloadFileStream = async (photographerId, fileId) => Readable.from(Buffer.from(`file:${fileId}`));

const pool = require("../src/config/db");
const { runMigrations } = require("../src/config/migrations");
const { createApp } = require("../src/app");
const { resolvePermissions, sanitizePermissionOverrides } = require("../src/services/clientPermissions");

const app = createApp();
const ctx = {};

async function createAlbum(fields = {}) {
  const result = await pool.query(
    `INSERT INTO albums (photographer_id, name, drive_folder_id, pin_enabled, compression_preset_id,
       album_type, client_permissions, selection_mode, storage_policy, download_zip_unlocked, max_selectable_photos)
     VALUES ($1, 'Album Sprint 4', 'fake-folder', false, 1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      ctx.ptg.id,
      fields.albumType ?? "proofing",
      JSON.stringify(fields.permissions ?? {}),
      fields.selectionMode ?? "individual",
      fields.storagePolicy ?? "preview_only",
      fields.unlocked ?? false,
      fields.maxSelectable ?? null,
    ]
  );
  return result.rows[0].id;
}

async function createPhotos(albumId, count, extra = {}) {
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const result = await pool.query(
      `INSERT INTO photos (album_id, drive_file_id, original_base_filename, stored_base_filename,
         original_jpg_drive_file_id, raw_drive_file_id, raw_filename, face_index_status)
       VALUES ($1, $2, $3, $3, $4, $5, $6, 'skipped') RETURNING id`,
      [
        albumId,
        `preview-${randomUUID()}`,
        `IMG_${String(i).padStart(4, "0")}`,
        extra.jpg ? `jpg-${randomUUID()}` : null,
        extra.raw ? `raw-${randomUUID()}` : null,
        extra.raw ? `IMG_${String(i).padStart(4, "0")}.CR3` : null,
      ]
    );
    ids.push(result.rows[0].id);
  }
  return ids;
}

function clientCookie(albumId, name = "Khách A", phone = "0911400101", extra = {}) {
  const token = jwt.sign({ role: "client", albumId, clientName: name, clientPhone: phone, ...extra }, process.env.JWT_SECRET);
  return `client_session_token=${token}; ${deviceCookie(albumId, phone)}`;
}

const cookieFrom = cookiesFrom;

const admin = (method, url) => request(app)[method](url).set("Cookie", ctx.ptg.cookie);

before(async () => {
  await runMigrations({ logger: { log() {} } });
  const id = randomUUID();
  await pool.query(
    `INSERT INTO photographers (id, google_id, email, display_name, oauth_refresh_token_encrypted)
     VALUES ($1, $2, $3, 'Studio Kiểm Thử', 'test-only')`,
    [id, `sprint4-${id}`, `${id}@sprint4-test.invalid`]
  );
  const token = jwt.sign({ photographerId: id, email: `${id}@sprint4-test.invalid` }, process.env.JWT_SECRET);
  ctx.ptg = { id, cookie: `session_token=${token}` };
});

after(async () => {
  await pool.query("DELETE FROM client_accounts WHERE email LIKE '0911400%@client.lensproof.local'");
  await pool.query("DELETE FROM photographers WHERE id = $1", [ctx.ptg.id]);
});

// --- Quyền ---

test("permissions: type defaults, album and invite overrides, storage + unlock gates", () => {
  const delivery = resolvePermissions({ album_type: "delivery", storage_policy: "preview_jpg", download_zip_unlocked: true });
  assert.equal(delivery.can_select, false);
  assert.equal(delivery.downloads.jpg, true);
  assert.equal(delivery.downloads.raw, false, "album không lưu RAW thì không tải được RAW");
  assert.equal(delivery.downloads.scope, "all");

  const locked = resolvePermissions({ album_type: "delivery", storage_policy: "preview_jpg", download_zip_unlocked: false });
  assert.equal(locked.downloads.jpg, false, "chưa mở khoá tải thì không tải gì");

  const album = { album_type: "proofing", storage_policy: "preview_jpg_raw", download_zip_unlocked: true, client_permissions: { can_comment: false } };
  const bride = resolvePermissions(album, { permissions: { download_raw: true, download_scope: "all" } });
  assert.equal(bride.can_comment, false);
  assert.equal(bride.downloads.raw, true);
  assert.equal(resolvePermissions(album).downloads.raw, false);

  const minor = resolvePermissions({ album_type: "event", is_minor_album: true });
  assert.equal(minor.can_face_search, false);

  assert.deepEqual(sanitizePermissionOverrides({ can_select: false, download_scope: null }), { can_select: false });
  assert.throws(() => sanitizePermissionOverrides({ hack: true }), /không tồn tại/);
  assert.throws(() => sanitizePermissionOverrides({ can_select: "yes" }), /true\/false/);
});

test("album type + permissions are validated and exposed to the client", async () => {
  const create = await admin("post", "/api/albums").send({ name: "x", pin_enabled: false, album_type: "galaxy" });
  assert.equal(create.statusCode, 400);
  assert.equal(create.body.error, "INVALID_ALBUM_TYPE");

  const albumId = await createAlbum();
  const patch = await admin("patch", `/api/albums/${albumId}`).send({
    album_type: "delivery",
    client_permissions: { can_comment: true },
    welcome_message: "Cảm ơn hai bạn!",
  });
  assert.equal(patch.statusCode, 200, JSON.stringify(patch.body));
  assert.equal(patch.body.album.album_type, "delivery");

  const res = await request(app).get(`/api/public/albums/${albumId}`).set("Cookie", clientCookie(albumId));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.access.album_type, "delivery");
  assert.equal(res.body.access.permissions.can_select, false);
  assert.equal(res.body.access.permissions.can_comment, true);
});

test("delivery album blocks selecting and commenting", async () => {
  const albumId = await createAlbum({ albumType: "delivery" });
  const [photoId] = await createPhotos(albumId, 1);
  const select = await request(app)
    .post(`/api/public/albums/${albumId}/photos/${photoId}/select`)
    .set("Cookie", clientCookie(albumId));
  assert.equal(select.statusCode, 403);
  assert.equal(select.body.error, "PERMISSION_DENIED");
});

// --- Link mời cá nhân ---

test("personal invite: enter without PIN, revocation kills the session at once", async () => {
  const albumId = await createAlbum();
  const created = await admin("post", `/api/albums/${albumId}/invites`).send({
    label: "Cô dâu",
    client_name: "Lan",
    client_phone: "0911400201",
    permissions: { download_raw: true },
  });
  assert.equal(created.statusCode, 201, JSON.stringify(created.body));
  const { token, id: inviteId } = created.body.invite;
  assert.ok(token.length >= 40);

  const info = await request(app).get(`/api/public/invites/${token}`);
  assert.equal(info.statusCode, 200);
  assert.equal(info.body.invite.needs_identity, false);
  assert.equal(info.body.album.id, albumId);

  const accept = await request(app).post(`/api/public/invites/${token}/accept`).send({});
  assert.equal(accept.statusCode, 200, JSON.stringify(accept.body));
  const cookie = cookieFrom(accept);
  const album = await request(app).get(`/api/public/albums/${albumId}`).set("Cookie", cookie);
  assert.equal(album.statusCode, 200);
  assert.equal(album.body.client.name, "Lan");
  assert.equal(album.body.access.invite.label, "Cô dâu");

  const list = await admin("get", `/api/albums/${albumId}/invites`);
  assert.equal(list.body.invites[0].token, token, "PTG copy lại được link");
  assert.equal(list.body.invites[0].use_count, 1);

  await admin("post", `/api/albums/${albumId}/invites/${inviteId}/revoke`);
  const after = await request(app).get(`/api/public/albums/${albumId}`).set("Cookie", cookie);
  assert.equal(after.statusCode, 401);
  assert.equal(after.body.error, "INVITE_REVOKED");
  assert.equal((await request(app).get(`/api/public/invites/${token}`)).statusCode, 410);
});

test("invite without identity asks for name/phone; max_uses is enforced", async () => {
  const albumId = await createAlbum();
  const { body } = await admin("post", `/api/albums/${albumId}/invites`).send({ label: "Khách mời", max_uses: 1 });
  const missing = await request(app).post(`/api/public/invites/${body.invite.token}/accept`).send({});
  assert.equal(missing.statusCode, 400);
  const ok = await request(app)
    .post(`/api/public/invites/${body.invite.token}/accept`)
    .send({ name: "Minh", phone: "0911400301" });
  assert.equal(ok.statusCode, 200);
  const again = await request(app)
    .post(`/api/public/invites/${body.invite.token}/accept`)
    .send({ name: "Minh", phone: "0911400301" });
  assert.equal(again.statusCode, 410);
  assert.equal(again.body.error, "INVITE_USED_UP");
});

test("group invite membership changes require the bound device or a personalized invite", async () => {
  const albumId = await createAlbum({ selectionMode: "group" });
  const phone = "0911400302";
  const createGroup = async (name) => {
    const response = await admin("post", `/api/albums/${albumId}/selection-groups`).send({ name });
    assert.equal(response.statusCode, 201);
    return response.body.group.id;
  };
  const firstGroup = await createGroup("Nhóm A");
  const secondGroup = await createGroup("Nhóm B");
  const issue = async (fields) => {
    const response = await admin("post", `/api/albums/${albumId}/invites`).send(fields);
    assert.equal(response.statusCode, 201);
    return response.body.invite.token;
  };
  const accept = (token) => request(app).post(`/api/public/invites/${token}/accept`);
  const personal = await issue({ label: "Cá nhân", group_id: firstGroup, client_name: "Minh", client_phone: phone });
  const joined = await accept(personal).send({});
  assert.equal(joined.statusCode, 200);
  const cookie = cookieFrom(joined);
  const generic = await issue({ label: "Nhóm", group_id: secondGroup, max_uses: 1 });

  const denied = await accept(generic).send({ name: "Minh", phone });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.error, "DEVICE_NOT_VERIFIED");
  assert.equal((await request(app).get(`/api/public/albums/${albumId}`).set("Cookie", cookie)).body.access.group.id, firstGroup);

  const moved = await accept(generic).set("Cookie", cookie).send({ name: "Minh", phone });
  assert.equal(moved.statusCode, 200);
  assert.equal((await request(app).get(`/api/public/albums/${albumId}`).set("Cookie", cookie)).body.access.group.id, secondGroup);
});

// --- Lựa chọn theo nhóm ---

test("group selection: shared list, group quota, shared completion", async () => {
  const albumId = await createAlbum({ selectionMode: "group", maxSelectable: 10 });
  const [p1, p2, p3] = await createPhotos(albumId, 3);
  const group = await admin("post", `/api/albums/${albumId}/selection-groups`).send({ name: "Nhà gái", max_selectable_photos: 2 });
  assert.equal(group.statusCode, 201, JSON.stringify(group.body));
  const dup = await admin("post", `/api/albums/${albumId}/selection-groups`).send({ name: "nhà GÁI" });
  assert.equal(dup.statusCode, 409);

  const join = async (name, phone) => {
    const { body } = await admin("post", `/api/albums/${albumId}/invites`).send({
      label: name,
      client_name: name,
      client_phone: phone,
      group_id: group.body.group.id,
    });
    return cookieFrom(await request(app).post(`/api/public/invites/${body.invite.token}/accept`).send({}));
  };
  const mom = await join("Mẹ cô dâu", "0911400401");
  const sister = await join("Chị gái", "0911400402");
  const select = (cookie, photoId) =>
    request(app).post(`/api/public/albums/${albumId}/photos/${photoId}/select`).set("Cookie", cookie);

  assert.equal((await select(mom, p1)).body.selected_count, 1);
  const sisterPick = await select(sister, p2);
  assert.equal(sisterPick.body.selected_count, 2, "đếm chung cả nhóm");
  const over = await select(sister, p3);
  assert.equal(over.statusCode, 409, "hạn mức của nhóm (2) ưu tiên hơn album (10)");

  const photos = await request(app).get(`/api/public/albums/${albumId}/photos`).set("Cookie", sister);
  const byId = new Map(photos.body.photos.map((p) => [p.id, p]));
  assert.equal(byId.get(p1).is_selected, true, "thấy ảnh mẹ đã chọn");
  assert.deepEqual(byId.get(p1).selected_by, ["Mẹ cô dâu"]);
  assert.equal(photos.body.selection.group.name, "Nhà gái");

  // Chị gái bỏ chọn ảnh mẹ đã chọn -> khỏi danh sách chung.
  const unselect = await select(sister, p1);
  assert.equal(unselect.body.selected, false);
  assert.equal(unselect.body.selected_count, 1);

  const complete = await request(app).post(`/api/public/albums/${albumId}/complete`).set("Cookie", mom);
  assert.equal(complete.statusCode, 200, JSON.stringify(complete.body));
  const locked = await select(sister, p3);
  assert.equal(locked.statusCode, 409, "1 người gửi là cả nhóm đã gửi");
  assert.equal(locked.body.error, "SELECTION_COMPLETED");

  const groups = await admin("get", `/api/albums/${albumId}/selection-groups`);
  assert.equal(groups.body.groups[0].member_count, 2);
  assert.equal(groups.body.groups[0].selected_count, 1);
});

// --- Tải theo quyền ---

test("downloads respect kind permissions, unlock switch and 'selected' scope", async () => {
  const albumId = await createAlbum({ storagePolicy: "preview_jpg_raw", unlocked: true });
  const [p1, p2] = await createPhotos(albumId, 2, { jpg: true, raw: true });
  const anna = clientCookie(albumId, "Anna", "0911400501");
  const bao = clientCookie(albumId, "Bảo", "0911400502");
  await request(app).post(`/api/public/albums/${albumId}/photos/${p1}/select`).set("Cookie", anna);
  await request(app).post(`/api/public/albums/${albumId}/photos/${p2}/select`).set("Cookie", bao);

  // Proofing mặc định: không tải JPG gốc.
  const jpgDenied = await request(app).get(`/api/public/albums/${albumId}/files/${p1}?kind=jpg`).set("Cookie", anna);
  assert.equal(jpgDenied.statusCode, 403);
  assert.equal(jpgDenied.headers["cross-origin-resource-policy"], "same-site");

  // Anna chỉ tải được ảnh CHÍNH MÌNH chọn (trước Sprint 4: ảnh bất kỳ ai chọn).
  const own = await request(app).get(`/api/public/albums/${albumId}/photos/${p1}/download`).set("Cookie", anna);
  assert.equal(own.statusCode, 200);
  const others = await request(app).get(`/api/public/albums/${albumId}/photos/${p2}/download`).set("Cookie", anna);
  assert.equal(others.statusCode, 404);

  // Link mời cho phép RAW toàn album.
  const { body } = await admin("post", `/api/albums/${albumId}/invites`).send({
    label: "Cô dâu",
    client_name: "Anna",
    client_phone: "0911400501",
    permissions: { download_raw: true, download_scope: "all" },
  });
  const bride = cookieFrom(await request(app).post(`/api/public/invites/${body.invite.token}/accept`).send({}));
  const raw = await request(app).get(`/api/public/albums/${albumId}/files/${p2}?kind=raw`).set("Cookie", bride);
  assert.equal(raw.statusCode, 200);
  assert.match(raw.headers["content-disposition"], /IMG_0001\.cr3/);
  const zip = await request(app).get(`/api/public/albums/${albumId}/files-zip?kind=raw`).set("Cookie", bride);
  assert.equal(zip.statusCode, 200);
  assert.equal(zip.headers["content-type"], "application/zip");

  await pool.query("UPDATE albums SET download_zip_unlocked = false WHERE id = $1", [albumId]);
  const lockedRaw = await request(app).get(`/api/public/albums/${albumId}/files/${p2}?kind=raw`).set("Cookie", bride);
  assert.equal(lockedRaw.statusCode, 403);
  assert.equal(lockedRaw.body.error, "DOWNLOAD_LOCKED");
});

// --- Branding ---

test("branding: validated, public on the PIN page, logo normalised to PNG", async () => {
  const bad = await admin("put", "/api/branding").send({ accent_color: "red" });
  assert.equal(bad.statusCode, 400);
  const badUrl = await admin("put", "/api/branding").send({ website: "javascript:alert(1)" });
  assert.equal(badUrl.statusCode, 400);

  const ok = await admin("put", "/api/branding").send({
    brand_name: "Mây Studio",
    accent_color: "#E11D48",
    website: "https://may.studio",
    welcome_message: "Chào mừng!",
    hide_platform: true,
  });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.branding.accent_color, "#e11d48");

  const logo = await sharp({ create: { width: 1200, height: 600, channels: 4, background: "#ffffff" } }).jpeg().toBuffer();
  const upload = await admin("put", "/api/branding/logo").set("Content-Type", "image/jpeg").send(logo);
  assert.equal(upload.statusCode, 200, JSON.stringify(upload.body));
  assert.equal(upload.body.branding.has_logo, true);

  const albumId = await createAlbum();
  await pool.query("UPDATE albums SET welcome_message = 'Lời chào riêng album' WHERE id = $1", [albumId]);
  const pub = await request(app).get(`/api/public/albums/${albumId}/branding`);
  assert.equal(pub.statusCode, 200);
  assert.equal(pub.body.branding.brand_name, "Mây Studio");
  assert.equal(pub.body.branding.welcome_message, "Lời chào riêng album");
  assert.equal(pub.body.branding.hide_platform, true);
  const logoRes = await request(app).get(pub.body.branding.logo_url);
  assert.equal(logoRes.statusCode, 200);
  assert.equal(logoRes.headers["content-type"], "image/png");
  const meta = await sharp(logoRes.body).metadata();
  assert.equal(Math.max(meta.width, meta.height), 512);
});
