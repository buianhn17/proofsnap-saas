// Giải mã RAW bằng LibRaw (bản WebAssembly, gói libraw-wasm) — phương án DỰ PHÒNG khi file RAW
// không có preview JPEG nhúng đủ lớn (ARW chỉ nhúng ~1616px, DNG từ điện thoại/Lightroom thường
// chỉ có preview 256-1024px). Chậm hơn đọc preview nhúng hàng chục lần (vài giây/ảnh), nên chỉ
// gọi khi thật cần. Module WASM (~1.4MB) nạp động ở lần đầu tiên, trang không dùng thì không tải.
//
// LibRaw tự chạy trong 1 Web Worker riêng (tạo lồng trong worker gọi nó — Chromium hỗ trợ).
// Mỗi lần giải mã tạo 1 instance mới rồi dispose: giải phóng ngay vài trăm MB bộ nhớ WASM.

export interface LibRawDecodeOptions {
  /** Giải mã nửa kích thước cảm biến (bỏ qua demosaic) — nhanh hơn ~4 lần, đủ cho phân tích
   * Cull (~2000px) và preset upload nhỏ. */
  halfSize: boolean;
}

/** Ảnh đã giải mã, ĐÃ xoay đúng chiều (LibRaw tự áp hướng xoay lưu trong file RAW). */
export async function decodeRawWithLibRaw(
  file: Blob,
  options: LibRawDecodeOptions
): Promise<ImageBitmap> {
  const { default: LibRaw } = await import("libraw-wasm");
  const raw = new LibRaw();
  try {
    await raw.open(new Uint8Array(await file.arrayBuffer()), {
      halfSize: options.halfSize,
      // Cân bằng trắng theo máy ảnh — màu gần với JPEG máy ảnh xuất ra nhất.
      useCameraWb: true,
      outputColor: 1, // sRGB
      outputBps: 8,
      // Nội suy bilinear: ảnh luôn bị thu nhỏ còn <= 3840px nên khác biệt với AHD không thấy
      // được, mà nhanh hơn nhiều lần.
      userQual: 0,
      userFlip: -1,
    });
    const image = await raw.imageData();
    if (!image || image.width <= 0 || image.height <= 0) {
      throw new Error("LibRaw không trả về dữ liệu ảnh");
    }
    return await createImageBitmap(toImageData(image));
  } finally {
    raw.dispose();
  }
}

/** RGB/xám 8 hoặc 16 bit (định dạng LibRaw trả về) -> RGBA 8 bit cho canvas. */
export function toImageData(image: {
  width: number;
  height: number;
  colors: number;
  bits: number;
  data: Uint8Array | Uint16Array;
}): ImageData {
  const { width, height, colors, bits, data } = image;
  const pixelCount = width * height;
  if (colors !== 1 && colors !== 3) throw new Error(`LibRaw trả ${colors} kênh màu, không hỗ trợ`);
  if (data.length < pixelCount * colors) throw new Error("Dữ liệu ảnh LibRaw bị thiếu");
  const shift = bits > 8 ? bits - 8 : 0;
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0, src = 0, dst = 0; i < pixelCount; i += 1, src += colors, dst += 4) {
    const r = data[src] >> shift;
    rgba[dst] = r;
    rgba[dst + 1] = colors === 3 ? data[src + 1] >> shift : r;
    rgba[dst + 2] = colors === 3 ? data[src + 2] >> shift : r;
    rgba[dst + 3] = 255;
  }
  return new ImageData(rgba, width, height);
}
