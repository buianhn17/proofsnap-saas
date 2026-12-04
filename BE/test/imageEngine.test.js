// Kiểm thử Sprint 1 – Image Engine (phía BE):
//   - tách original / preview / thumbnail: lưu thông tin file gốc, thumbnail là file Drive riêng
//   - chống trùng theo checksum SHA-256 của file gốc
//   - chống trùng tên file: 2 máy ảnh cùng đánh số IMG_0001 -> "IMG_0001 (2)"
//   - EXIF + đồng bộ giờ nhiều máy ảnh (GET/PATCH /api/albums/:id/cameras)
require("dotenv").config();

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { randomUUID } = crypto;
const { test, before, after } = require("node:test");
const jwt = require("jsonwebtoken");
const request = require("supertest");
const sharp = require("sharp");
const { loadEnv } = require("../src/config/env");

loadEnv();

// Thay Google Drive / hàng đợi khuôn mặt TRƯỚC khi nạp app (controller destructure lúc require).
const driveService = require("../src/services/googleDriveService");
const drive = { uploads: [], thumbnails: [], downloads: [] };
driveService.uploadJpeg = async (photographerId, folderId, file) => {
  const id = `fake-preview-${randomUUID()}`;
  drive.uploads.push({ id, name: file.originalname });
  return { id };
};
driveService.uploadThumbnailJpeg = async (photographerId, albumFolderId, file) => {
  const id = `fake-thumb-${randomUUID()}`;
  drive.thumbnails.push({ id, name: file.originalname, size: file.size });
  return { id };
};
driveService.deleteFile = async () => {};
driveService.downloadFileBuffer = async (photographerId, fileId) => {
  drive.downloads.push(fileId);
  return tinyJpeg(640, 480);
};

const faceIndexQueue = require("../src/services/faceIndexQueue");
faceIndexQueue.saveCrops = async () => {};
faceIndexQueue.enqueueFaceIndex = () => {};

const pool = require("../src/config/db");
const { runMigrations } = require("../src/config/migrations");
const { createApp } = require("../src/app");

const app = createApp();
const ctx = {};

function tinyJpeg(width = 64, height = 48) {
  return sharp({ create: { width, height, channels: 3, background: "#6a7b8c" } }).jpeg().toBuffer();
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

async function createAlbum(photographerId) {
  const result = await pool.query(
    `INSERT INTO albums (photographer_id, name, drive_folder_id, pin_enabled, compression_preset_id)
     VALUES ($1, 'Album Image Engine', 'fake-folder', false, (SELECT id FROM compression_presets ORDER BY id LIMIT 1))
     RETURNING id`,
    [photographerId]
  );
  return result.rows[0].id;
}

/** Upload 1 ảnh như trình duyệt sau khi đã chuẩn bị (preview + thumbnail + metadata). */
async function uploadPhoto(albumId, fields = {}, { withThumbnail = true } = {}) {
  const preview = await tinyJpeg();
  let req = request(app)
    .post(`/api/albums/${albumId}/photos`)
    .set("Cookie", ctx.ptg.cookie)
    .attach("file", preview, { filename: `${fields.original_base_filename ?? "IMG_0001"}.jpg`, contentType: "image/jpeg" })
    .field("client_upload_id", randomUUID());
  if (withThumbnail) {
    req = req.attach("thumbnail", await tinyJpeg(32, 24), { filename: "thumb.jpg", contentType: "image/jpeg" });
  }
  for (const [key, value] of Object.entries(fields)) req = req.field(key, String(value));
  return req;
}

before(async () => {
  await runMigrations({ logger: { log() {} } });
  const id = randomUUID();
  await pool.query(
    `INSERT INTO photographers (id, google_id, email, display_name, oauth_refresh_token_encrypted)
     VALUES ($1, $2, $3, 'Image Engine Test', 'test-only')`,
    [id, `image-engine-${id}`, `${id}@image-engine-test.invalid`]
  );
  const token = jwt.sign({ photographerId: id, email: `${id}@image-engine-test.invalid` }, process.env.JWT_SECRET);
  ctx.ptg = { id, cookie: `session_token=${token}` };
});

after(async () => {
  await pool.query("DELETE FROM photographers WHERE id = $1", [ctx.ptg.id]);
});

test("RAW upload stores original info, EXIF and a separate thumbnail file", async () => {
  const albumId = await createAlbum(ctx.ptg.id);
  const checksum = sha256("raw-bytes-1");
  const res = await uploadPhoto(albumId, {
    original_base_filename: "IMG_0001",
    original_filename: "IMG_0001.CR3",
    original_size_bytes: 31_457_280,
    original_checksum: checksum,
    source_kind: "raw_preview",
    exif_captured_at: "2026-11-20T08:00:00.000Z",
    camera_make: "Canon",
    camera_model: "Canon EOS R6",
    camera_serial: "012345678901",
    lens_model: "RF24-70mm F2.8 L IS USM",
    focal_length_mm: 50,
    f_number: 2.8,
    exposure_time_s: 0.004,
    iso: 400,
  });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const { photo } = res.body;
  assert.equal(photo.original_filename, "IMG_0001.CR3");
  assert.equal(photo.original_format, "cr3");
  assert.equal(Number(photo.original_size_bytes), 31_457_280);
  assert.equal(photo.original_checksum, checksum);
  assert.equal(photo.source_kind, "raw_preview");
  assert.equal(photo.stored_base_filename, "IMG_0001");
  assert.equal(photo.camera_key, "Canon|Canon EOS R6|012345678901");
  assert.equal(photo.lens_model, "RF24-70mm F2.8 L IS USM");
  assert.equal(photo.iso, 400);
  assert.equal(new Date(photo.exif_captured_at).toISOString(), "2026-11-20T08:00:00.000Z");
  assert.equal(new Date(photo.captured_at).toISOString(), "2026-11-20T08:00:00.000Z");
  assert.ok(photo.thumbnail_drive_file_id.startsWith("fake-thumb-"));
  assert.equal(drive.thumbnails.at(-1).name, "IMG_0001.jpg");

  // Lưới ảnh admin (size=thumb) tải đúng file thumbnail, không tải bản preview.
  const view = await request(app)
    .get(`/api/albums/${albumId}/photos/${photo.id}/view?size=thumb`)
    .set("Cookie", ctx.ptg.cookie);
  assert.equal(view.statusCode, 200);
  assert.equal(drive.downloads.at(-1), photo.thumbnail_drive_file_id);
});

test("same original checksum is not uploaded twice", async () => {
  const albumId = await createAlbum(ctx.ptg.id);
  const checksum = sha256("raw-bytes-dup");
  const first = await uploadPhoto(albumId, { original_base_filename: "DSC_0100", original_checksum: checksum });
  assert.equal(first.statusCode, 201);
  const uploadsBefore = drive.uploads.length;

  const again = await uploadPhoto(albumId, { original_base_filename: "DSC_0100", original_checksum: checksum });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.photo.id, first.body.photo.id);
  assert.equal(drive.uploads.length, uploadsBefore, "không được upload thêm lên Drive");

  const { rows } = await pool.query("SELECT count(*)::int AS n FROM photos WHERE album_id = $1", [albumId]);
  assert.equal(rows[0].n, 1);
});

test("same filename from two cameras gets a unique stored name", async () => {
  const albumId = await createAlbum(ctx.ptg.id);
  const a = await uploadPhoto(albumId, { original_base_filename: "IMG.0001", original_checksum: sha256("cam-a") });
  const b = await uploadPhoto(albumId, { original_base_filename: "IMG.0001", original_checksum: sha256("cam-b") });
  const c = await uploadPhoto(albumId, { original_base_filename: "img.0001", original_checksum: sha256("cam-c") });
  assert.equal(a.statusCode, 201);
  assert.equal(b.statusCode, 201);
  assert.equal(c.statusCode, 201);
  assert.equal(a.body.photo.stored_base_filename, "IMG.0001");
  assert.equal(b.body.photo.stored_base_filename, "IMG.0001 (2)");
  assert.equal(c.body.photo.stored_base_filename, "img.0001 (3)");
  // Tên gốc giữ nguyên cho danh sách tên file Lightroom; tên trên Drive là tên duy nhất.
  assert.equal(b.body.photo.original_base_filename, "IMG.0001");
  assert.ok(drive.uploads.some((u) => u.name === "IMG.0001 (2).jpg"));
});

test("camera time offset re-syncs captured_at from the original EXIF time", async () => {
  const albumId = await createAlbum(ctx.ptg.id);
  const main = { camera_make: "Sony", camera_model: "ILCE-7M4", camera_serial: "111" };
  const second = { camera_make: "Sony", camera_model: "ILCE-7M4", camera_serial: "222" };
  await uploadPhoto(albumId, { ...main, original_base_filename: "A001", original_checksum: sha256("a1"), exif_captured_at: "2026-11-20T09:00:00.000Z" });
  const upload = await uploadPhoto(albumId, {
    ...second,
    original_base_filename: "B001",
    original_checksum: sha256("b1"),
    exif_captured_at: "2026-11-20T09:02:00.000Z",
    camera_time_offset_seconds: -60,
  });
  assert.equal(upload.statusCode, 201);
  // Offset gửi kèm lúc upload (PTG chỉnh ở trang Cull) đã được áp dụng.
  assert.equal(new Date(upload.body.photo.captured_at).toISOString(), "2026-11-20T09:01:00.000Z");

  const list = await request(app).get(`/api/albums/${albumId}/cameras`).set("Cookie", ctx.ptg.cookie);
  assert.equal(list.statusCode, 200);
  assert.equal(list.body.cameras.length, 2);
  const secondKey = "Sony|ILCE-7M4|222";
  assert.equal(list.body.cameras.find((c) => c.camera_key === secondKey).time_offset_seconds, -60);

  for (const offset of [-120, -120, 30]) {
    const patch = await request(app)
      .patch(`/api/albums/${albumId}/cameras`)
      .set("Cookie", ctx.ptg.cookie)
      .send({ camera_key: secondKey, time_offset_seconds: offset });
    assert.equal(patch.statusCode, 200);
    assert.equal(patch.body.updated, 1);
  }
  // Tính lại từ giờ gốc — không cộng dồn qua các lần chỉnh.
  const { rows } = await pool.query(
    "SELECT captured_at, camera_time_offset_seconds FROM photos WHERE album_id = $1 AND camera_key = $2",
    [albumId, secondKey]
  );
  assert.equal(rows[0].captured_at.toISOString(), "2026-11-20T09:02:30.000Z");
  assert.equal(rows[0].camera_time_offset_seconds, 30);

  const missing = await request(app)
    .patch(`/api/albums/${albumId}/cameras`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ camera_key: "Nikon|Z9|", time_offset_seconds: 10 });
  assert.equal(missing.statusCode, 404);

  const tooFar = await request(app)
    .patch(`/api/albums/${albumId}/cameras`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ camera_key: secondKey, time_offset_seconds: 8 * 24 * 3600 });
  assert.equal(tooFar.statusCode, 400);
});

test("invalid original metadata is rejected before anything reaches Drive", async () => {
  const albumId = await createAlbum(ctx.ptg.id);
  const uploadsBefore = drive.uploads.length;
  const badChecksum = await uploadPhoto(albumId, { original_checksum: "abc" });
  assert.equal(badChecksum.statusCode, 400);
  const badFormat = await uploadPhoto(albumId, { original_filename: "clip.mov" });
  assert.equal(badFormat.statusCode, 400);
  assert.equal(badFormat.body.error, "UNSUPPORTED_ORIGINAL_FORMAT");
  const badKind = await uploadPhoto(albumId, { source_kind: "png" });
  assert.equal(badKind.statusCode, 400);
  assert.equal(drive.uploads.length, uploadsBefore);
});

test("legacy upload without image-engine fields still works", async () => {
  const albumId = await createAlbum(ctx.ptg.id);
  const res = await uploadPhoto(albumId, { original_base_filename: "OLD_0001", captured_at: "2026-01-01T00:00:00.000Z" }, { withThumbnail: false });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.photo.thumbnail_drive_file_id, null);
  assert.equal(res.body.photo.original_checksum, null);
  assert.equal(new Date(res.body.photo.exif_captured_at).toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(res.body.photo.camera_key, "||");
});

test("culling handoff reuses IDs across concurrent retries and preserves input order", async () => {
  const albumId = await createAlbum(ctx.ptg.id);
  const otherAlbumId = await createAlbum(ctx.ptg.id);
  const post = (endpoint, body, id = albumId) =>
    request(app).post(`/api/albums/${id}/${endpoint}`).set("Cookie", ctx.ptg.cookie).send(body);
  const key = (index) => `${sha256("handoff")}:${index}`;
  const scenes = [{ sort_order: 1, cull_key: key(1) }, { sort_order: 0, cull_key: key(0) }];
  const [first, retry] = await Promise.all([post("scenes", { scenes }), post("scenes", { scenes })]);
  assert.equal(first.status, 201);
  assert.equal(retry.status, 201);
  assert.deepEqual(first.body.scenes.map((scene) => scene.sort_order), [1, 0]);
  assert.deepEqual(retry.body.scenes, first.body.scenes);

  const sceneId = first.body.scenes[0].id;
  const clusters = [{ scene_id: sceneId, cull_key: key(1) }, { cull_key: key(0) }];
  const [grouped, repeated] = await Promise.all([
    post("burst-clusters", { clusters }),
    post("burst-clusters", { clusters }),
  ]);
  assert.equal(grouped.status, 201);
  assert.equal(repeated.status, 201);
  assert.deepEqual(grouped.body.clusters.map((cluster) => cluster.scene_id), [sceneId, null]);
  assert.deepEqual(repeated.body.clusters, grouped.body.clusters);

  const other = await post("scenes", { scenes }, otherAlbumId);
  assert.equal(other.status, 201);
  assert.notEqual(other.body.scenes[0].id, sceneId);
  const foreign = await post("burst-clusters", { clusters }, otherAlbumId);
  assert.equal(foreign.status, 400);
  const otherCluster = await post("burst-clusters", { clusters: [{ cull_key: key(0) }] }, otherAlbumId);
  assert.equal(otherCluster.status, 201);
  assert.notEqual(otherCluster.body.clusters[0].id, grouped.body.clusters[1].id);
});

test("culling handoff rejects malformed entries and keeps older callers working", async () => {
  const albumId = await createAlbum(ctx.ptg.id);
  for (const [endpoint, field, limit] of [["scenes", "scenes", 200], ["burst-clusters", "clusters", 500]]) {
    const post = (entries) => request(app).post(`/api/albums/${albumId}/${endpoint}`)
      .set("Cookie", ctx.ptg.cookie).send({ [field]: entries });
    assert.equal((await post([null])).status, 400);
    assert.equal((await post([{ cull_key: "invalid" }])).status, 400);
    assert.equal((await post(Array.from({ length: limit + 1 }, () => ({})))).status, 400);
    const legacy = await post([{}, {}]);
    assert.equal(legacy.status, 201);
    assert.notEqual(legacy.body[field][0].id, legacy.body[field][1].id);
  }
});
