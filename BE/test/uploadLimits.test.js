const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createServer, request } = require("node:http");
const express = require("express");
const multer = require("multer");
const { limitMultipartBody, archiveUpload } = require("../src/middlewares/uploadLimits");

test("multipart body cap is enforced for chunked requests across multiple small files", async (t) => {
  const app = express();
  const upload = multer({
    limits: { fileSize: 300 },
    streamHandler: limitMultipartBody(450),
  }).array("file", 2);
  app.post("/", upload, (req, res) => res.json({ files: req.files.length }));
  app.use((error, _req, res, _next) => res.status(error.statusCode ?? 500).json({ error: error.code }));
  const server = createServer(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const send = (parts, chunked) => new Promise((resolve, reject) => {
    const boundary = "qa-upload";
    const body = parts.map((data) => `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\n\r\n${data}\r\n`).join("") + `--${boundary}--\r\n`;
    const headers = { "Content-Type": `multipart/form-data; boundary=${boundary}` };
    if (!chunked) headers["Content-Length"] = Buffer.byteLength(body);
    const req = request({ host: "127.0.0.1", port: server.address().port, method: "POST", headers }, (res) => {
      let payload = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { payload += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(payload) }));
    });
    req.on("error", reject);
    if (chunked) req.write(body.slice(0, 100));
    req.end(chunked ? body.slice(100) : body);
  });

  assert.deepEqual(await send(["a", "b"], true), { status: 200, body: { files: 2 } });
  const expected = { status: 413, body: { error: "UPLOAD_BODY_TOO_LARGE" } };
  assert.deepEqual(await send(["a".repeat(200), "b".repeat(200)], false), expected);
  assert.deepEqual(await send(["a".repeat(200), "b".repeat(200)], true), expected);
  assert.deepEqual(await send(["c"], false), { status: 200, body: { files: 1 } });
});

test("ZIP gate holds the slot until the active controller finishes", async () => {
  let finish;
  let calls = 0;
  let finished;
  const completion = new Promise((resolve) => { finished = resolve; });
  const controller = async () => {
    calls += 1;
    await new Promise((resolve) => { finish = resolve; });
    finished();
  };
  const handler = archiveUpload((_req, _res, next) => next(), controller);
  handler({}, {}, assert.fail);
  let status;
  let code;
  const busy = { setHeader() {}, status(value) { status = value; return this; }, json(body) { code = body.error; } };
  handler({}, busy, assert.fail);
  assert.equal(status, 503);
  assert.equal(code, "ZIP_UPLOAD_BUSY");
  finish();
  await completion;
  await Promise.resolve();
  handler({}, {}, assert.fail);
  assert.equal(calls, 2);
  finish();
});
