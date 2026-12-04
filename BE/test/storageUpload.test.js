// Kiểm thử Sprint 3 – Storage & Upload (phía BE):
//   - chuẩn hoá lỗi Google Drive (hết dung lượng, mất quyền, rate limit...) + tự thử lại
//   - chính sách lưu trữ của album (storage_policy) + upload resumable file gốc theo chunk
//   - import ảnh từ Google Drive (idempotent, chống trùng)
//   - tải ZIP album dạng streaming theo loại file
require("dotenv").config();

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile, stat } = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test, before, after } = require("node:test");
const jwt = require("jsonwebtoken");
const request = require("supertest");
const sharp = require("sharp");
const AdmZip = require("adm-zip");
const { loadEnv } = require("../src/config/env");

loadEnv();

const driveService = require("../src/services/googleDriveService");
const fake = { files: new Map(), sessions: new Map(), deleted: [], streamFailures: new Set(), names: new Map() };

function storeFile(buffer, prefix = "fake") {
  const id = `${prefix}-${randomUUID()}`;
  fake.files.set(id, buffer);
  return { id, size: String(buffer.length) };
}

function storeNamedFile(file, prefix) {
  const stored = storeFile(file.buffer, prefix);
  fake.names.set(stored.id, file.originalname);
  return stored;
}

driveService.uploadJpeg = async (photographerId, folderId, file) => storeNamedFile(file, "preview");
let uploadedZipPath;
driveService.uploadZipFile = async (photographerId, folderId, file) => {
  assert.equal(file.buffer, undefined);
  uploadedZipPath = file.path;
  return storeNamedFile({ ...file, buffer: await readFile(file.path) }, "edited-zip");
};
driveService.uploadThumbnailJpeg = async (photographerId, folderId, file) => storeNamedFile(file, "thumb");
driveService.renameFile = async (photographerId, id, name) => fake.names.set(id, name);
driveService.deleteFile = async (photographerId, fileId) => {
  fake.deleted.push(fileId);
};
driveService.getAlbumSubfolderId = async () => "fake-originals-folder";
driveService.downloadFileBuffer = async (photographerId, fileId) => {
  const buffer = fake.files.get(fileId);
  if (!buffer) throw Object.assign(new Error("not found"), { name: "GaxiosError", code: 404 });
  return buffer;
};
driveService.downloadFileStream = async (photographerId, fileId) => {
  if (fake.streamFailures.has(fileId)) {
    throw Object.assign(new Error("File not found"), { name: "GaxiosError", code: 404 });
  }
  return Readable.from(fake.files.get(fileId) ?? Buffer.from("missing"));
};
driveService.createResumableSession = async (photographerId, { sizeBytes, name }) => {
  const uri = `https://upload.fake/session/${randomUUID()}`;
  fake.sessions.set(uri, { received: 0, total: sizeBytes, chunks: [], name });
  return uri;
};
driveService.putResumableChunk = async (uri, buffer, start, total) => {
  const session = fake.sessions.get(uri);
  if (!session) throw Object.assign(new Error("gone"), { isDriveError: true, driveStatus: 404 });
  assert.equal(start, session.received);
  session.chunks.push(buffer);
  session.received += buffer.length;
  if (session.received === total) {
    const file = storeFile(Buffer.concat(session.chunks), "original");
    return { done: true, file };
  }
  return { done: false, receivedBytes: session.received };
};
driveService.queryResumableStatus = async (uri) => {
  const session = fake.sessions.get(uri);
  if (!session) throw Object.assign(new Error("gone"), { isDriveError: true, driveStatus: 404 });
  return { done: false, receivedBytes: session.received };
};
driveService.abortResumableSession = async (uri) => {
  fake.sessions.delete(uri);
};

const driveMeta = new Map();
driveService.getFileMetadata = async (photographerId, fileId) => {
  const meta = driveMeta.get(fileId);
  if (!meta) throw Object.assign(new Error("not found"), { name: "GaxiosError", code: 404 });
  return meta;
};

const faceIndexQueue = require("../src/services/faceIndexQueue");
faceIndexQueue.saveCrops = async () => {};
faceIndexQueue.enqueueFaceIndex = () => {};

const pool = require("../src/config/db");
const { runMigrations } = require("../src/config/migrations");
const { createApp } = require("../src/app");
const { classifyDriveError, withDriveRetry } = require("../src/utils/driveErrors");
const { parseDriveImageTime } = require("../src/controllers/driveImportController");
const { committedBytesFromRange } = require("../src/services/googleDriveService");
const { uniqueEntryName } = require("../src/services/zipStreamService");

const app = createApp();
const ctx = {};

function jpeg(width = 640, height = 480) {
  return sharp({ create: { width, height, channels: 3, background: "#336699" } }).jpeg().toBuffer();
}

async function createAlbum(storagePolicy = "preview_only") {
  const result = await pool.query(
    `INSERT INTO albums (photographer_id, name, drive_folder_id, pin_enabled, compression_preset_id, storage_policy)
     VALUES ($1, 'Album Sprint 3', 'fake-folder', false, (SELECT id FROM compression_presets ORDER BY id DESC LIMIT 1), $2)
     RETURNING id`,
    [ctx.ptg.id, storagePolicy]
  );
  return result.rows[0].id;
}

async function uploadPreview(albumId, name = "IMG_0001", thumbnail = false) {
  const upload = request(app)
    .post(`/api/albums/${albumId}/photos`)
    .set("Cookie", ctx.ptg.cookie)
    .attach("file", await jpeg(64, 48), { filename: `${name}.jpg`, contentType: "image/jpeg" })
    .field("client_upload_id", randomUUID())
    .field("original_base_filename", name);
  if (thumbnail) upload.attach("thumbnail", await jpeg(32, 24), { filename: "thumb.jpg", contentType: "image/jpeg" });
  const res = await upload;
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  return res.body.photo;
}

before(async () => {
  await runMigrations({ logger: { log() {} } });
  const id = randomUUID();
  await pool.query(
    `INSERT INTO photographers (id, google_id, email, display_name, oauth_refresh_token_encrypted)
     VALUES ($1, $2, $3, 'Sprint 3 Test', 'test-only')`,
    [id, `sprint3-${id}`, `${id}@sprint3-test.invalid`]
  );
  const token = jwt.sign({ photographerId: id, email: `${id}@sprint3-test.invalid` }, process.env.JWT_SECRET);
  ctx.ptg = { id, cookie: `session_token=${token}` };
});

after(async () => {
  await pool.query("DELETE FROM photographers WHERE id = $1", [ctx.ptg.id]);
});

// --- Lỗi Google Drive ---

test("classifyDriveError maps Google errors to stable codes", () => {
  const gaxios = (status, reason, extra = {}) =>
    Object.assign(new Error("boom"), {
      name: "GaxiosError",
      code: status,
      errors: reason ? [{ reason }] : [],
      ...extra,
    });
  assert.equal(classifyDriveError(gaxios(403, "storageQuotaExceeded")).code, "DRIVE_QUOTA_EXCEEDED");
  assert.equal(classifyDriveError(gaxios(403, "storageQuotaExceeded")).statusCode, 507);
  const wrappedQuota = new Error("wrapped Drive failure", {
    cause: gaxios(403, null, { response: {
      status: 403,
      data: { error: { details: [{ reason: "STORAGE_QUOTA_EXCEEDED" }] } },
    } }),
  });
  assert.equal(classifyDriveError(wrappedQuota).code, "DRIVE_QUOTA_EXCEEDED");
  assert.equal(classifyDriveError(wrappedQuota).retryable, false);
  assert.equal(classifyDriveError(gaxios(403, "userRateLimitExceeded")).code, "DRIVE_RATE_LIMITED");
  assert.equal(classifyDriveError(gaxios(429)).retryable, true);
  assert.equal(classifyDriveError(gaxios(401)).code, "DRIVE_AUTH_REVOKED");
  assert.equal(classifyDriveError(gaxios(401)).statusCode, 424, "không dùng 401 — Client Portal sẽ tưởng phiên khách hết hạn");
  assert.equal(classifyDriveError(new Error("invalid_grant")).code, "DRIVE_AUTH_REVOKED");
  assert.equal(classifyDriveError(gaxios(404)).code, "DRIVE_NOT_FOUND");
  assert.equal(classifyDriveError(gaxios(503)).code, "DRIVE_UNAVAILABLE");
  assert.equal(classifyDriveError(Object.assign(new Error("reset"), { name: "GaxiosError", code: "ECONNRESET" })).code, "DRIVE_UNAVAILABLE");
  assert.equal(classifyDriveError(new Error("unrelated")), null);
});

test("withDriveRetry retries transient errors but not quota errors", async () => {
  let calls = 0;
  const result = await withDriveRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error("busy"), { name: "GaxiosError", code: 503 });
      return "ok";
    },
    { baseDelayMs: 1, maxDelayMs: 2 }
  );
  assert.equal(result, "ok");
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(
    withDriveRetry(async () => {
      calls += 1;
      throw Object.assign(new Error("full"), { name: "GaxiosError", code: 403, errors: [{ reason: "storageQuotaExceeded" }] });
    }, { baseDelayMs: 1 })
  );
  assert.equal(calls, 1);
});

test("Drive errors reach the client as JSON with Retry-After", async () => {
  driveMeta.clear();
  const original = driveService.getFileMetadata;
  driveService.getFileMetadata = async () => {
    throw Object.assign(new Error("slow down"), { name: "GaxiosError", code: 429, response: { status: 429, headers: { "retry-after": "7" } } });
  };
  try {
    const albumId = await createAlbum();
    const res = await request(app)
      .post(`/api/albums/${albumId}/photos/import-drive`)
      .set("Cookie", ctx.ptg.cookie)
      .send({ drive_file_id: "aaaaaaaaaaaaaaaa" });
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.error, "DRIVE_RATE_LIMITED");
    assert.equal(res.headers["retry-after"], "7");
  } finally {
    driveService.getFileMetadata = original;
  }
});

test("helpers: Range header, Drive image time, unique ZIP names", () => {
  assert.equal(committedBytesFromRange("bytes=0-1048575"), 1048576);
  assert.equal(committedBytesFromRange(null), 0);
  // UTC+7 (getTimezoneOffset = -420): 14:03 giờ máy ảnh = 07:03Z.
  assert.equal(parseDriveImageTime("2026:05:01 14:03:22", -420), "2026-05-01T07:03:22.000Z");
  assert.equal(parseDriveImageTime("garbage", 0), null);
  const used = new Set();
  assert.equal(uniqueEntryName("A.jpg", used), "A.jpg");
  assert.equal(uniqueEntryName("a.JPG", used), "a (2).JPG");
});

// --- Chính sách lưu trữ + upload resumable ---

test("album storage_policy is validated on create/update", async () => {
  const albumId = await createAlbum();
  const bad = await request(app)
    .patch(`/api/albums/${albumId}`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ storage_policy: "everything" });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.error, "INVALID_STORAGE_POLICY");
  const ok = await request(app)
    .patch(`/api/albums/${albumId}`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ storage_policy: "preview_jpg_raw" });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.album.storage_policy, "preview_jpg_raw");
});

test("resumable RAW upload: chunks, resume after reload, completion links the photo", async () => {
  const albumId = await createAlbum("preview_raw");
  const photo = await uploadPreview(albumId, "IMG_0100");
  const chunk = 256 * 1024;
  // Đầu file CR3 thật (ISO BMFF "ftypcrx ") — BE kiểm tra chữ ký file ở chunk đầu.
  const raw = Buffer.alloc(chunk * 2 + 1000, 7);
  Buffer.from([0x00, 0x00, 0x00, 0x18, ...Buffer.from("ftypcrx ")]).copy(raw, 0);

  // JPG gốc không nằm trong chính sách preview_raw.
  const denied = await request(app)
    .post(`/api/albums/${albumId}/photos/${photo.id}/originals`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ kind: "jpg", filename: "IMG_0100.JPG", size_bytes: 10 });
  assert.equal(denied.statusCode, 409);

  const created = await request(app)
    .post(`/api/albums/${albumId}/photos/${photo.id}/originals`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ kind: "raw", filename: "IMG_0100.CR3", size_bytes: raw.length });
  assert.equal(created.statusCode, 201, JSON.stringify(created.body));
  const sessionId = created.body.session.id;

  const put = (start, end) =>
    request(app)
      .put(`/api/upload-sessions/${sessionId}`)
      .set("Cookie", ctx.ptg.cookie)
      .set("Content-Type", "application/octet-stream")
      .set("Content-Range", `bytes ${start}-${end - 1}/${raw.length}`)
      .send(raw.subarray(start, end));

  const first = await put(0, chunk);
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(first.body.session.received_bytes, chunk);

  // Chunk không phải bội số 256 KiB (và không phải chunk cuối) bị từ chối.
  const misaligned = await put(chunk, chunk + 1000);
  assert.equal(misaligned.statusCode, 400);

  // "Tải lại trang": tạo phiên lại với cùng file -> nhận lại đúng phiên, đúng vị trí.
  const resumed = await request(app)
    .post(`/api/albums/${albumId}/photos/${photo.id}/originals`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ kind: "raw", filename: "IMG_0100.CR3", size_bytes: raw.length });
  assert.equal(resumed.statusCode, 200);
  assert.equal(resumed.body.session.id, sessionId);
  assert.equal(resumed.body.session.received_bytes, chunk);

  // Gửi lại chunk đã nhận -> 409 kèm vị trí đúng.
  const stale = await put(0, chunk);
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.body.session.received_bytes, chunk);

  await put(chunk, chunk * 2);
  const last = await put(chunk * 2, raw.length);
  assert.equal(last.statusCode, 200);
  assert.equal(last.body.session.status, "completed");

  const { rows } = await pool.query("SELECT raw_drive_file_id, raw_filename, raw_size_bytes FROM photos WHERE id = $1", [photo.id]);
  assert.ok(rows[0].raw_drive_file_id.startsWith("original-"));
  assert.equal(rows[0].raw_filename, "IMG_0100.CR3");
  assert.equal(Number(rows[0].raw_size_bytes), raw.length);
  assert.deepEqual(fake.files.get(rows[0].raw_drive_file_id), raw);

  // Đã có file gốc -> tạo phiên lại trả completed, không upload lần 2.
  const again = await request(app)
    .post(`/api/albums/${albumId}/photos/${photo.id}/originals`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ kind: "raw", filename: "IMG_0100.CR3", size_bytes: raw.length });
  assert.equal(again.body.session.status, "completed");
});

test("expired Drive session returns 410 so the browser starts a new one", async () => {
  const albumId = await createAlbum("preview_jpg");
  const photo = await uploadPreview(albumId, "IMG_0200");
  const created = await request(app)
    .post(`/api/albums/${albumId}/photos/${photo.id}/originals`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ kind: "jpg", filename: "IMG_0200.jpg", size_bytes: 10 });
  fake.sessions.clear();
  const res = await request(app)
    .put(`/api/upload-sessions/${created.body.session.id}`)
    .set("Cookie", ctx.ptg.cookie)
    .set("Content-Type", "application/octet-stream")
    .set("Content-Range", "bytes 0-9/10")
    .send(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0]));
  assert.equal(res.statusCode, 410);
  assert.equal(res.body.error, "UPLOAD_SESSION_EXPIRED");
});

test("upload sessions are private to their photographer", async () => {
  const albumId = await createAlbum("preview_jpg");
  const photo = await uploadPreview(albumId, "IMG_0300");
  const created = await request(app)
    .post(`/api/albums/${albumId}/photos/${photo.id}/originals`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ kind: "jpg", filename: "IMG_0300.jpg", size_bytes: 10 });
  const otherId = randomUUID();
  await pool.query(
    `INSERT INTO photographers (id, google_id, email, oauth_refresh_token_encrypted) VALUES ($1, $2, $3, 'x')`,
    [otherId, `other-${otherId}`, `${otherId}@other.invalid`]
  );
  try {
    const otherToken = jwt.sign({ photographerId: otherId, email: "x@y.invalid" }, process.env.JWT_SECRET);
    const res = await request(app)
      .get(`/api/upload-sessions/${created.body.session.id}`)
      .set("Cookie", `session_token=${otherToken}`);
    assert.equal(res.statusCode, 404);
  } finally {
    await pool.query("DELETE FROM photographers WHERE id = $1", [otherId]);
  }
});

// --- Import từ Google Drive ---

test("Drive import creates preview + thumbnail and is idempotent", async () => {
  const albumId = await createAlbum("preview_jpg");
  const source = await jpeg(4000, 3000);
  const fileId = "driveFile_0123456789";
  fake.files.set(fileId, source);
  driveMeta.set(fileId, {
    id: fileId,
    name: "DSC_9000.JPG",
    mimeType: "image/jpeg",
    size: String(source.length),
    sha256Checksum: "a".repeat(64),
    imageMediaMetadata: { time: "2026:05:01 14:03:22", cameraMake: "NIKON", cameraModel: "Z 8", isoSpeed: 200, aperture: 2.8 },
  });
  const clientUploadId = randomUUID();
  const res = await request(app)
    .post(`/api/albums/${albumId}/photos/import-drive`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ drive_file_id: fileId, client_upload_id: clientUploadId, tz_offset_minutes: -420 });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const { photo } = res.body;
  assert.equal(photo.import_source, "drive_import");
  assert.equal(photo.source_drive_file_id, fileId);
  assert.equal(photo.original_jpg_drive_file_id, fileId, "storage_policy có JPG -> trỏ vào file nguồn, không nhân đôi");
  assert.equal(photo.stored_base_filename, "DSC_9000");
  assert.equal(photo.camera_model, "Z 8");
  assert.equal(new Date(photo.captured_at).toISOString(), "2026-05-01T07:03:22.000Z");
  // Preview theo preset nén của album (preset nhỏ nhất: cạnh dài 1280).
  assert.equal(Math.max(photo.width, photo.height), 1280);
  assert.ok(photo.thumbnail_drive_file_id);

  const retry = await request(app)
    .post(`/api/albums/${albumId}/photos/import-drive`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ drive_file_id: fileId, client_upload_id: clientUploadId });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.photo.id, photo.id);

  const reimport = await request(app)
    .post(`/api/albums/${albumId}/photos/import-drive`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ drive_file_id: fileId, client_upload_id: randomUUID() });
  assert.equal(reimport.statusCode, 200);
  assert.equal(reimport.body.duplicate, true);
});

test("Drive import rejects unsupported formats", async () => {
  const albumId = await createAlbum();
  driveMeta.set("rawFile_0123456789", { id: "rawFile_0123456789", name: "A.CR3", mimeType: "image/x-canon-cr3", size: "100" });
  const res = await request(app)
    .post(`/api/albums/${albumId}/photos/import-drive`)
    .set("Cookie", ctx.ptg.cookie)
    .send({ drive_file_id: "rawFile_0123456789" });
  assert.equal(res.statusCode, 415);
  assert.equal(res.body.error, "UNSUPPORTED_IMPORT_FORMAT");
});

// --- ZIP streaming ---

test("album ZIP streams files by kind and reports files that failed", async () => {
  const albumId = await createAlbum("preview_jpg");
  const a = await uploadPreview(albumId, "IMG_1000");
  const b = await uploadPreview(albumId, "IMG_1001");
  fake.streamFailures.add(b.drive_file_id);

  const res = await request(app)
    .get(`/api/albums/${albumId}/photos/download-zip?kind=preview`)
    .set("Cookie", ctx.ptg.cookie)
    .buffer(true)
    .parse((response, callback) => {
      const chunks = [];
      response.on("data", (c) => chunks.push(c));
      response.on("end", () => callback(null, Buffer.concat(chunks)));
    });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-disposition"], /filename\*=UTF-8''/);
  const names = new AdmZip(res.body).getEntries().map((entry) => entry.entryName).sort();
  assert.deepEqual(names, ["IMG_1000.jpg", "_LOI_TAI_FILE.txt"]);
  assert.ok(a.id);

  const none = await request(app)
    .get(`/api/albums/${albumId}/photos/download-zip?kind=raw`)
    .set("Cookie", ctx.ptg.cookie);
  assert.equal(none.statusCode, 404);
  assert.equal(none.body.error, "NO_FILES_FOR_ZIP");
});

test("migration 014 preserves legacy names that already have numeric suffixes", async () => {
  const sql = await readFile(path.join(__dirname, "../db/migrations/014_image_engine.sql"), "utf8");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(`CREATE TEMP TABLE photos (
      id integer PRIMARY KEY, album_id integer, original_base_filename text,
      stored_base_filename text, created_at timestamptz DEFAULT now(), captured_at timestamptz
    ) ON COMMIT DROP`);
    await db.query(`INSERT INTO photos (id, album_id, original_base_filename, stored_base_filename) VALUES
      (1, 1, 'IMG', NULL), (2, 1, 'img', NULL), (3, 1, 'IMG (2)', NULL),
      (4, 1, 'existing', 'IMG (3)'), (5, 2, 'img', NULL)`);
    await db.query(sql.replace(/^\s*(BEGIN|COMMIT)\s*;\s*$/gim, ""));
    const result = await db.query("SELECT stored_base_filename FROM photos ORDER BY id");
    assert.deepEqual(result.rows.map((row) => row.stored_base_filename), [
      "IMG", "img (4)", "IMG (2)", "IMG (3)", "img",
    ]);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("concurrent uploads persist matching Drive preview and thumbnail names", { timeout: 5000 }, async () => {
  const albumId = await createAlbum();
  // The photo controller captures the upload functions at app load. Pause name allocation
  // after both requests have selected the same free name.
  const photoModel = require("../src/models/photoModel");
  const allocate = photoModel.nextFreeStoredBaseFilename;
  let release;
  let arrivals = 0;
  const bothAllocated = new Promise((resolve) => { release = resolve; });
  photoModel.nextFreeStoredBaseFilename = async (...args) => {
    const name = await allocate(...args);
    arrivals += 1;
    if (arrivals === 2) release();
    await bothAllocated;
    return name;
  };
  try {
    const photos = await Promise.all([
      uploadPreview(albumId, "IMG", true),
      uploadPreview(albumId, "img", true),
    ]);
    assert.equal(new Set(photos.map((photo) => photo.stored_base_filename.toLowerCase())).size, 2);
    for (const photo of photos) {
      const expected = `${photo.stored_base_filename}.jpg`;
      assert.equal(fake.names.get(photo.drive_file_id), expected);
      assert.equal(fake.names.get(photo.thumbnail_drive_file_id), expected);
    }
  } finally {
    release();
    photoModel.nextFreeStoredBaseFilename = allocate;
  }
});

test("finalization rolls back photo-link errors and respects terminal session states", async () => {
  const albumId = await createAlbum("preview_raw");
  const photo = await uploadPreview(albumId);
  const sessions = require("../src/models/uploadSessionModel");
  const create = () => sessions.create({
    photographerId: ctx.ptg.id, albumId, photoId: photo.id, kind: "raw",
    filename: "IMG.CR3", mimeType: "application/octet-stream", totalBytes: 100,
    driveSessionUri: "https://upload.example.invalid/session",
  });
  const aborted = await create();
  await sessions.markAborted(aborted.id);
  assert.equal((await sessions.finalize(aborted.id, { id: "discarded" })).status, "aborted");
  const session = await create();
  await assert.rejects(sessions.finalize(session.id, { id: "bad", size: "invalid" }), { code: "22P02" });
  assert.equal((await sessions.findForPhotographer(session.id, ctx.ptg.id)).status, "active");
  const winners = await Promise.all([
    sessions.finalize(session.id, { id: "first" }),
    sessions.finalize(session.id, { id: "second" }),
  ]);
  assert.equal(winners[0].drive_file_id, winners[1].drive_file_id);
  const linked = await pool.query("SELECT raw_drive_file_id FROM photos WHERE id = $1", [photo.id]);
  assert.equal(linked.rows[0].raw_drive_file_id, winners[0].drive_file_id);
  assert.equal(await create(), undefined);
});

test("edited ZIP is staged privately, stored on Drive, and removed from disk after upload", async () => {
  const albumId = await createAlbum();
  const zip = new AdmZip();
  zip.addFile("qa.jpg", await jpeg(32, 24));
  const archive = zip.toBuffer();
  const url = `/api/albums/${albumId}/zip-upload`;
  const missingAlbum = await request(app).post(`/api/albums/${randomUUID()}/zip-upload`)
    .set("Cookie", ctx.ptg.cookie).attach("wrong-field", archive, "edited.zip");
  assert.equal(missingAlbum.status, 404);
  assert.equal(missingAlbum.body.error, "ALBUM_NOT_FOUND");
  const invalid = await request(app).post(url).set("Cookie", ctx.ptg.cookie)
    .attach("file", Buffer.from("not a ZIP"), "invalid.zip");
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, "INVALID_ZIP_FILE");
  assert.equal(uploadedZipPath, undefined);

  const upload = await request(app).post(url).set("Cookie", ctx.ptg.cookie)
    .attach("file", archive, "edited.zip");
  assert.equal(upload.status, 201, JSON.stringify(upload.body));
  assert.deepEqual(fake.files.get(upload.body.album.zip_drive_file_id), archive);
  assert.ok(uploadedZipPath);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!(await stat(uploadedZipPath).catch(() => null))) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await assert.rejects(stat(uploadedZipPath), { code: "ENOENT" });
});
