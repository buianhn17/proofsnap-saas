// Kiểm thử Sprint 5 – Post-production (phía BE):
//   - phiên bản ảnh: nộp bản chỉnh sửa, đánh số v1/v2, chống nộp trùng, preview + thumbnail riêng
//   - giao việc hậu kỳ: link editor, nộp bản sửa, báo xong, khoá khi hoàn thành
//   - khách duyệt / yêu cầu sửa (bắt buộc ghi chú)
//   - bàn giao: chốt bản final đã duyệt, khách tải ZIP nhận đúng bản final, lịch sử tải
require("dotenv").config();

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const { test, before, after } = require("node:test");
const jwt = require("jsonwebtoken");
const request = require("supertest");
const { deviceCookie } = require("./helpers/clientDevice");
const sharp = require("sharp");
const AdmZip = require("adm-zip");
const { loadEnv } = require("../src/config/env");

loadEnv();

const driveService = require("../src/services/googleDriveService");
const files = new Map();
driveService.getAlbumSubfolderId = async () => "fake-versions-folder";
driveService.uploadJpeg = async (photographerId, folderId, file) => {
  const id = `drive-${randomUUID()}`;
  files.set(id, { buffer: file.buffer, name: file.originalname });
  return { id };
};
driveService.deleteFile = async (photographerId, id) => {
  files.delete(id);
};
driveService.downloadFileBuffer = async (photographerId, id) => files.get(id)?.buffer ?? Buffer.alloc(0);
driveService.downloadFileStream = async (photographerId, id) => Readable.from(files.get(id)?.buffer ?? Buffer.from(`file:${id}`));

const pool = require("../src/config/db");
const { runMigrations } = require("../src/config/migrations");
const { createApp } = require("../src/app");

const app = createApp();
const ctx = {};

function jpeg(width, height, color = "#884422") {
  return sharp({ create: { width, height, channels: 3, background: color } }).jpeg().toBuffer();
}

async function createAlbum(albumType = "proofing") {
  const result = await pool.query(
    `INSERT INTO albums (photographer_id, name, drive_folder_id, pin_enabled, compression_preset_id, album_type, watermark_enabled)
     VALUES ($1, 'Album Sprint 5', 'fake-folder', false, 1, $2, false) RETURNING id`,
    [ctx.ptg.id, albumType]
  );
  return result.rows[0].id;
}

async function createPhotos(albumId, names) {
  const ids = [];
  for (const name of names) {
    const preview = `preview-${randomUUID()}`;
    files.set(preview, { buffer: Buffer.from(`original:${name}`) });
    const result = await pool.query(
      `INSERT INTO photos (album_id, drive_file_id, original_base_filename, stored_base_filename, face_index_status)
       VALUES ($1, $2, $3, $3, 'skipped') RETURNING id`,
      [albumId, preview, name]
    );
    ids.push(result.rows[0].id);
  }
  return ids;
}

function clientCookie(albumId, name = "Cô dâu", phone = "0911500101") {
  const token = jwt.sign({ role: "client", albumId, clientName: name, clientPhone: phone }, process.env.JWT_SECRET);
  return `client_session_token=${token}; ${deviceCookie(albumId, phone)}`;
}

const admin = (method, url) => request(app)[method](url).set("Cookie", ctx.ptg.cookie);

before(async () => {
  await runMigrations({ logger: { log() {} } });
  const id = randomUUID();
  await pool.query(
    `INSERT INTO photographers (id, google_id, email, display_name, oauth_refresh_token_encrypted)
     VALUES ($1, $2, $3, 'Sprint 5 Test', 'test-only')`,
    [id, `sprint5-${id}`, `${id}@sprint5-test.invalid`]
  );
  const token = jwt.sign({ photographerId: id, email: `${id}@sprint5-test.invalid` }, process.env.JWT_SECRET);
  ctx.ptg = { id, cookie: `session_token=${token}` };
});

after(async () => {
  await pool.query("DELETE FROM client_accounts WHERE email LIKE '0911500%@client.lensproof.local'");
  await pool.query("DELETE FROM photographers WHERE id = $1", [ctx.ptg.id]);
});

test("photographer uploads versions: numbered, deduplicated, with preview + thumbnail", async () => {
  const albumId = await createAlbum();
  const [photoId] = await createPhotos(albumId, ["IMG_0001"]);
  const edit = await jpeg(3000, 2000);
  const upload = (buffer, name = "IMG_0001-Edit.jpg") =>
    admin("post", `/api/albums/${albumId}/photos/${photoId}/versions`)
      .attach("file", buffer, { filename: name, contentType: "image/jpeg" })
      .field("match_method", "filename");

  const v1 = await upload(edit);
  assert.equal(v1.statusCode, 201, JSON.stringify(v1.body));
  assert.equal(v1.body.version.version_number, 1);
  assert.equal(v1.body.version.width, 3000);
  assert.equal(v1.body.version.match_method, "filename");
  const preview = files.get(v1.body.version.preview_drive_file_id).buffer;
  const previewMeta = await sharp(preview).metadata();
  assert.equal(previewMeta.width, 2000);

  const again = await upload(edit);
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.version.id, v1.body.version.id);

  const v2 = await upload(await jpeg(3000, 2000, "#112233"), "IMG_0001-Edit-2.jpg");
  assert.equal(v2.body.version.version_number, 2);

  const notJpeg = await upload(Buffer.from("not an image"), "x.jpg");
  assert.equal(notJpeg.statusCode, 400);

  const list = await admin("get", `/api/albums/${albumId}/versions`);
  assert.equal(list.body.versions.length, 2);

  const view = await admin("get", `/api/albums/${albumId}/photos/${photoId}/versions/${v2.body.version.id}/view?size=thumb`);
  assert.equal(view.statusCode, 200);
  assert.equal(view.headers["content-type"], "image/jpeg");

  const removed = await admin("delete", `/api/albums/${albumId}/versions/${v2.body.version.id}`);
  assert.equal(removed.statusCode, 204);
  assert.equal(files.has(v2.body.version.drive_file_id), false, "xoá cả file trên Drive");
});

test("editor portal: task from client selections, upload, submit, locked when done", async () => {
  const albumId = await createAlbum();
  const [p1, p2, p3] = await createPhotos(albumId, ["IMG_0101", "IMG_0102", "IMG_0103"]);
  const client = clientCookie(albumId);
  await request(app).post(`/api/public/albums/${albumId}/photos/${p1}/select`).set("Cookie", client);
  await request(app).post(`/api/public/albums/${albumId}/photos/${p2}/select`).set("Cookie", client);

  const created = await admin("post", `/api/albums/${albumId}/edit-tasks`).send({
    title: "Chỉnh màu ảnh cưới",
    assignee_name: "Editor Hà",
    instructions: "Tông ấm, làm mịn da nhẹ",
  });
  assert.equal(created.statusCode, 201, JSON.stringify(created.body));
  assert.equal(created.body.task.photo_count, 2, "mặc định giao đúng ảnh khách đã chọn");
  const { token } = created.body.task;

  const portal = await request(app).get(`/api/public/edit-tasks/${token}`);
  assert.equal(portal.statusCode, 200);
  assert.deepEqual(portal.body.photos.map((p) => p.id).sort(), [p1, p2].sort());
  assert.equal(portal.body.task.instructions, "Tông ấm, làm mịn da nhẹ");

  const source = await request(app).get(`/api/public/edit-tasks/${token}/photos/${p1}/source?kind=preview`);
  assert.equal(source.statusCode, 200);
  const outside = await request(app).get(`/api/public/edit-tasks/${token}/photos/${p3}/source`);
  assert.equal(outside.statusCode, 404, "ảnh ngoài công việc không tải được");

  const outsideUpload = await request(app)
    .post(`/api/public/edit-tasks/${token}/photos/${p3}/versions`)
    .attach("unexpected", Buffer.from("qa"), "test.jpg");
  assert.equal(outsideUpload.status, 404);
  assert.equal(outsideUpload.body.error, "PHOTO_NOT_IN_TASK");

  const up = await request(app)
    .post(`/api/public/edit-tasks/${token}/photos/${p1}/versions`)
    .attach("file", await jpeg(1200, 800), { filename: "IMG_0101_final.jpg", contentType: "image/jpeg" });
  assert.equal(up.statusCode, 201, JSON.stringify(up.body));
  assert.equal(up.body.version.uploaded_by, "editor");
  assert.equal(up.body.version.uploader_name, "Editor Hà");

  const tasks = await admin("get", `/api/albums/${albumId}/edit-tasks`);
  assert.equal(tasks.body.tasks[0].status, "in_progress");
  assert.equal(tasks.body.tasks[0].submitted_count, 1);
  assert.equal(tasks.body.tasks[0].token, token);

  assert.equal((await request(app).post(`/api/public/edit-tasks/${token}/submit`)).body.status, "review");
  await admin("patch", `/api/albums/${albumId}/edit-tasks/${created.body.task.id}`).send({ status: "done" });
  const late = await request(app)
    .post(`/api/public/edit-tasks/${token}/photos/${p2}/versions`)
    .attach("file", await jpeg(1200, 800), { filename: "late.jpg", contentType: "image/jpeg" });
  assert.equal(late.statusCode, 409);

  await admin("patch", `/api/albums/${albumId}/edit-tasks/${created.body.task.id}`).send({ status: "cancelled" });
  assert.equal((await request(app).get(`/api/public/edit-tasks/${token}`)).statusCode, 410);
});

test("client reviews edits, delivery finalises approved versions, final ZIP serves them, history recorded", async () => {
  const albumId = await createAlbum();
  const [p1, p2] = await createPhotos(albumId, ["IMG_0201", "IMG_0202"]);
  const client = clientCookie(albumId, "Chú rể", "0911500201");
  await request(app).post(`/api/public/albums/${albumId}/photos/${p1}/select`).set("Cookie", client);
  await request(app).post(`/api/public/albums/${albumId}/photos/${p2}/select`).set("Cookie", client);

  const uploadEdit = async (photoId, color) =>
    (
      await admin("post", `/api/albums/${albumId}/photos/${photoId}/versions`).attach("file", await jpeg(900, 600, color), {
        filename: "edit.jpg",
        contentType: "image/jpeg",
      })
    ).body.version;
  const e1 = await uploadEdit(p1, "#aa0000");
  const e2 = await uploadEdit(p2, "#00aa00");

  const edits = await request(app).get(`/api/public/albums/${albumId}/edits`).set("Cookie", client);
  assert.equal(edits.statusCode, 200);
  assert.equal(edits.body.edits.length, 2);
  const view = await request(app)
    .get(`/api/public/albums/${albumId}/photos/${p1}/versions/${e1.id}/view?size=preview`)
    .set("Cookie", client);
  assert.equal(view.statusCode, 200);

  const review = (versionId, body) =>
    request(app).post(`/api/public/albums/${albumId}/versions/${versionId}/review`).set("Cookie", client).send(body);
  const noComment = await review(e2.id, { decision: "changes_requested" });
  assert.equal(noComment.statusCode, 400);
  assert.equal(noComment.body.error, "REVIEW_COMMENT_REQUIRED");
  assert.equal((await review(e2.id, { decision: "changes_requested", comment: "Sáng hơn chút" })).statusCode, 201);
  assert.equal((await review(e1.id, { decision: "approved" })).statusCode, 201);

  const reviews = await admin("get", `/api/albums/${albumId}/versions/${e2.id}/reviews`);
  assert.equal(reviews.body.reviews[0].comment, "Sáng hơn chút");
  assert.equal(reviews.body.reviews[0].client_name, "Chú rể");

  const seenByAuthor = await request(app).get(`/api/public/albums/${albumId}/edits`).set("Cookie", client);
  assert.equal(seenByAuthor.body.edits.find((edit) => edit.version_id === e2.id).reviews[0].comment, "Sáng hơn chút");
  const seenByOther = await request(app).get(`/api/public/albums/${albumId}/edits`)
    .set("Cookie", clientCookie(albumId, "Khách khác", "0911500202"));
  const privateEdit = seenByOther.body.edits.find((edit) => edit.version_id === e2.id);
  assert.deepEqual(privateEdit.reviews, []);
  assert.equal(privateEdit.review_status, "pending");

  // Bàn giao chỉ ảnh đã duyệt.
  const delivery = await admin("post", `/api/albums/${albumId}/deliveries`).send({ title: "Đợt 1", policy: "approved" });
  assert.equal(delivery.statusCode, 201, JSON.stringify(delivery.body));
  assert.equal(delivery.body.delivery.photo_count, 1);
  const { rows } = await pool.query("SELECT id, final_version_id FROM photos WHERE album_id = $1 ORDER BY original_base_filename", [albumId]);
  assert.equal(rows[0].final_version_id, e1.id);
  assert.equal(rows[1].final_version_id, null);

  const finalized = await review(e1.id, { decision: "changes_requested", comment: "Sửa lại" });
  assert.equal(finalized.statusCode, 409);
  assert.equal(finalized.body.error, "VERSION_FINALIZED");
  const finalReviews = await admin("get", `/api/albums/${albumId}/versions/${e1.id}/reviews`);
  assert.deepEqual(finalReviews.body.reviews.map(({ decision }) => decision), ["approved"]);

  // Khách tải ZIP ảnh hoàn thiện: ảnh 1 là bản final đã duyệt, ảnh 2 vẫn là ảnh gốc.
  const zip = await request(app)
    .get(`/api/public/albums/${albumId}/download-zip`)
    .set("Cookie", client)
    .buffer(true)
    .parse((response, callback) => {
      const chunks = [];
      response.on("data", (c) => chunks.push(c));
      response.on("end", () => callback(null, Buffer.concat(chunks)));
    });
  assert.equal(zip.statusCode, 200, zip.text);
  const entries = new AdmZip(zip.body).getEntries();
  const byName = new Map(entries.map((e) => [e.entryName, e.getData()]));
  assert.deepEqual(byName.get("IMG_0201.jpg"), files.get(e1.drive_file_id).buffer);
  assert.equal(byName.get("IMG_0202.jpg").toString(), "original:IMG_0202");

  // Ghi lịch sử tải (không chặn response — chờ 1 nhịp).
  await new Promise((resolve) => setTimeout(resolve, 50));
  const history = await admin("get", `/api/albums/${albumId}/deliveries`);
  assert.equal(history.body.deliveries[0].title, "Đợt 1");
  assert.equal(history.body.deliveries[0].download_count, 1);
  assert.equal(history.body.downloads[0].client_name, "Chú rể");
  const items = await admin("get", `/api/albums/${albumId}/deliveries/${history.body.deliveries[0].id}/items`);
  assert.equal(items.body.items[0].version_number, 1);
});

test("delivery albums cannot review edits by default", async () => {
  const albumId = await createAlbum("delivery");
  const [photoId] = await createPhotos(albumId, ["IMG_0301"]);
  const version = (
    await admin("post", `/api/albums/${albumId}/photos/${photoId}/versions`).attach("file", await jpeg(600, 400), {
      filename: "e.jpg",
      contentType: "image/jpeg",
    })
  ).body.version;
  const res = await request(app)
    .post(`/api/public/albums/${albumId}/versions/${version.id}/review`)
    .set("Cookie", clientCookie(albumId, "Khách", "0911500301"))
    .send({ decision: "approved" });
  assert.equal(res.statusCode, 403);
});

test("editor uploads deduplicate within a task and reject writes after cancellation or archive", async () => {
  const albumId = await createAlbum();
  const [photoId] = await createPhotos(albumId, ["IMG_0401"]);
  const makeTask = async (name) => {
    const response = await admin("post", `/api/albums/${albumId}/edit-tasks`)
      .send({ title: name, assignee_name: name, photo_ids: [photoId] });
    assert.equal(response.statusCode, 201);
    return response.body.task;
  };
  const first = await makeTask("Editor 1");
  const second = await makeTask("Editor 2");
  const file = await jpeg(120, 80);
  const upload = (task, buffer = file) => request(app)
    .post(`/api/public/edit-tasks/${task.token}/photos/${photoId}/versions`)
    .attach("file", buffer, { filename: "edit.jpg", contentType: "image/jpeg" });

  const original = await upload(first);
  assert.equal(original.statusCode, 201);
  const retry = await upload(first);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.version.id, original.body.version.id);

  const other = await upload(second);
  assert.equal(other.statusCode, 201);
  assert.equal(other.body.version.task_id, second.id);
  assert.notEqual(other.body.version.id, original.body.version.id);
  const restricted = await request(app)
    .get(`/api/public/edit-tasks/${second.token}/photos/${photoId}/versions/${original.body.version.id}/view`);
  assert.equal(restricted.statusCode, 404);

  const originalUpload = driveService.uploadJpeg;
  const fileCount = files.size;
  let cancelled = false;
  driveService.uploadJpeg = async (...args) => {
    const uploaded = await originalUpload(...args);
    if (!cancelled) {
      cancelled = true;
      const response = await admin("patch", `/api/albums/${albumId}/edit-tasks/${second.id}`).send({ status: "cancelled" });
      assert.equal(response.statusCode, 200);
    }
    return uploaded;
  };
  try {
    const raced = await upload(second, await jpeg(120, 80, "#008844"));
    assert.equal(raced.statusCode, 410);
    assert.equal(raced.body.error, "TASK_CANCELLED");
    assert.equal(files.size, fileCount);
  } finally {
    driveService.uploadJpeg = originalUpload;
  }
  const tasks = await admin("get", `/api/albums/${albumId}/edit-tasks`);
  const cancelledTask = tasks.body.tasks.find(({ id }) => id === second.id);
  assert.equal(cancelledTask.status, "cancelled");
  assert.equal(cancelledTask.submitted_count, 1);

  await pool.query("UPDATE albums SET status = 'archived' WHERE id = $1", [albumId]);
  assert.equal((await request(app).get(`/api/public/edit-tasks/${first.token}`)).statusCode, 404);
  assert.equal((await request(app).post(`/api/public/edit-tasks/${first.token}/submit`)).statusCode, 404);
  assert.equal((await upload(first)).statusCode, 404);
});

test("empty delivery leaves history and download lock unchanged", async () => {
  const albumId = await createAlbum();
  await createPhotos(albumId, ["IMG_0501"]);
  const delivery = await admin("post", `/api/albums/${albumId}/deliveries`).send({ policy: "approved" });
  assert.equal(delivery.statusCode, 409);
  assert.equal(delivery.body.error, "NO_PHOTOS_FOR_DELIVERY");
  const history = await admin("get", `/api/albums/${albumId}/deliveries`);
  assert.deepEqual(history.body.deliveries, []);
  const album = await pool.query("SELECT download_zip_unlocked FROM albums WHERE id = $1", [albumId]);
  assert.equal(album.rows[0].download_zip_unlocked, false);
});
