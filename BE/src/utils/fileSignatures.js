// Security sprint — kiểm tra CHỮ KÝ file (magic bytes), không tin đuôi file/MIME do client gửi.
// Dùng cho chunk đầu tiên của upload file gốc (RAW/JPG): file đổi đuôi .CR3 nhưng thực chất là
// .exe/.html sẽ bị từ chối trước khi lên Drive của PTG.

function startsWith(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) if (buffer[offset + i] !== bytes[i]) return false;
  return true;
}

const ascii = (text) => [...text].map((c) => c.charCodeAt(0));

function isJpeg(buffer) {
  return startsWith(buffer, [0xff, 0xd8, 0xff]);
}

/** TIFF little/big endian — nền của CR2, NEF, NRW, ARW, SRF, SR2, DNG, PEF, 3FR, IIQ, MOS, KDC, DCR, SRW... */
function isTiff(buffer) {
  return startsWith(buffer, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buffer, [0x4d, 0x4d, 0x00, 0x2a]);
}

const RAW_SIGNATURES = {
  cr3: (b) => startsWith(b, ascii("ftypcrx"), 4),
  raf: (b) => startsWith(b, ascii("FUJIFILMCCD-RAW")),
  orf: (b) => startsWith(b, ascii("IIRO")) || startsWith(b, ascii("IIRS")) || startsWith(b, ascii("MMOR")) || isTiff(b),
  rw2: (b) => startsWith(b, [0x49, 0x49, 0x55, 0x00]) || isTiff(b),
  x3f: (b) => startsWith(b, ascii("FOVb")),
  crw: (b) => startsWith(b, [0x49, 0x49, 0x1a, 0x00, 0x00, 0x00]) && startsWith(b, ascii("HEAPCCDR"), 6),
  mrw: (b) => startsWith(b, [0x00, 0x4d, 0x52, 0x4d]),
};

/** true nếu phần đầu file khớp định dạng RAW theo đuôi (định dạng chưa biết: chấp nhận nếu là TIFF). */
function looksLikeRaw(buffer, extension) {
  const check = RAW_SIGNATURES[String(extension).toLowerCase()];
  return check ? check(buffer) : isTiff(buffer);
}

module.exports = { isJpeg, isTiff, looksLikeRaw };
