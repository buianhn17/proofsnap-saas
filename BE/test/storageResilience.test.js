const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { once } = require("node:events");
const { test } = require("node:test");
const drive = require("../src/services/googleDriveService");
const { putResumableChunk, queryResumableStatus } = drive;

const uri = "https://upload.example.invalid/session";

test("resumable status retries a transient HTTP response", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    fetch.mock.callCount() === 0
      ? new Response("unavailable", { status: 503 })
      : new Response(null, { status: 308, headers: { range: "bytes=0-7" } })
  );
  assert.deepEqual(await queryResumableStatus(uri, 16), { done: false, receivedBytes: 8 });
  assert.equal(fetch.mock.callCount(), 2);
});

test("chunk retry probes Drive before resending a chunk that may have committed", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, options) => {
    requests.push(options.headers["Content-Range"]);
    return requests.length === 1
      ? new Response("unavailable", { status: 503 })
      : Response.json({ id: "saved-file" }, { status: 201 });
  });
  assert.deepEqual(await putResumableChunk(uri, Buffer.alloc(8), 0, 8), {
    done: true, file: { id: "saved-file" },
  });
  assert.deepEqual(requests, ["bytes 0-7/8", "bytes */8"]);
});

test("chunk retry resends when the status probe confirms no progress", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, options) => {
    requests.push(options.headers["Content-Range"]);
    if (requests.length === 1) throw new TypeError("fetch failed");
    if (requests.length === 2) return new Response(null, { status: 308 });
    return new Response(null, { status: 308, headers: { range: "bytes=0-7" } });
  });
  assert.deepEqual(await putResumableChunk(uri, Buffer.alloc(8), 0, 16), {
    done: false, receivedBytes: 8,
  });
  assert.deepEqual(requests, ["bytes 0-7/16", "bytes */16", "bytes 0-7/16"]);
});

for (const opening of [true, false]) {
  test(`ZIP cancellation stops a Drive stream ${opening ? "still opening" : "being archived"}`, { timeout: 2000 }, async (t) => {
    const source = new PassThrough();
    const response = new PassThrough();
    response.resume();
    const closed = once(source, "close");
    let resolveDownload;
    let signal;
    const download = t.mock.method(drive, "downloadFileStream", (_, __, options) => {
      signal = options.signal;
      if (!opening) return Promise.resolve(source);
      return new Promise((resolve) => { resolveDownload = resolve; });
    });
    // Reload so the ZIP service captures this test's Drive stub.
    const zipPath = require.resolve("../src/services/zipStreamService");
    delete require.cache[zipPath];
    const { streamFilesAsZip } = require(zipPath);
    const result = streamFilesAsZip(response, "photographer", [
      { driveFileId: "first", name: "first.jpg" },
      { driveFileId: "second", name: "second.jpg" },
    ]);
    await new Promise(setImmediate);
    response.destroy();
    assert.deepEqual(await result, { aborted: true, failed: [], written: 0 });
    assert.equal(signal.aborted, true);
    assert.equal(download.mock.callCount(), 1);
    if (opening) resolveDownload(source);
    await closed;
  });
}

test("a permanent resumable HTTP failure does not probe or retry", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response("gone", { status: 410 })
  );
  await assert.rejects(putResumableChunk(uri, Buffer.alloc(8), 0, 16), { driveStatus: 410 });
  assert.equal(fetch.mock.callCount(), 1);
});
