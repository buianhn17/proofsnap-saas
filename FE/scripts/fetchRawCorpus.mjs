// Security & Testing sprint — tải bộ file RAW THẬT (giấy phép CC0, raw.pixls.us) để kiểm thử
// đọc preview nhúng + EXIF trên dữ liệu thực tế của nhiều hãng/định dạng.
//   node scripts/fetchRawCorpus.mjs <thư mục đích>
// Mỗi file được kiểm SHA-256 theo đúng giá trị raw.pixls.us công bố; file đã có và đúng thì bỏ qua.
// KHÔNG commit dữ liệu tải về (vài trăm MB).
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const here = dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(await readFile(join(here, "rawCorpus.json"), "utf8"));
const outDir = process.argv[2];
if (!outDir) {
  console.error("Cách dùng: node scripts/fetchRawCorpus.mjs <thư mục đích>");
  process.exit(1);
}
await mkdir(outDir, { recursive: true });

async function sha256Of(path) {
  const hash = createHash("sha256");
  hash.update(await readFile(path));
  return hash.digest("hex");
}

function fileNameOf(entry) {
  return `${entry.make}_${entry.model}.${entry.ext}`.replace(/[^\w.-]+/g, "_");
}

let failed = 0;
for (const entry of corpus) {
  const target = join(outDir, fileNameOf(entry));
  const exists = await stat(target).then(() => true, () => false);
  if (exists && (await sha256Of(target)) === entry.sha) {
    console.log(`✓ ${fileNameOf(entry)} (đã có)`);
    continue;
  }
  process.stdout.write(`↓ ${fileNameOf(entry)} (${entry.mb} MB)… `);
  try {
    const res = await fetch(encodeURI(entry.url), { headers: { "User-Agent": "raw-corpus-test/1.0" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(target));
    const sum = await sha256Of(target);
    if (sum !== entry.sha) throw new Error(`sai SHA-256 (${sum.slice(0, 12)}…)`);
    console.log("ok");
  } catch (error) {
    failed += 1;
    console.log(`LỖI: ${error.message}`);
  }
}
process.exit(failed > 0 ? 1 : 0);
