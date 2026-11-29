// Hợp đồng postMessage giữa PhotoUploadPanel (qua uploadPrepClient.ts) và
// uploadPrep.worker.ts. Chỉ chứa kiểu dữ liệu thuần, như cullingWorkerProtocol.ts.

import type { NormalizedFaceBox } from "../culling/types";
import type { PhotoMetadata } from "../culling/exifMetadata";
import type { SourceKind } from "../raw/decodeImage";

/** Vị trí 1 vùng cắt khuôn mặt, chuẩn hoá 0-1 theo kích thước ảnh (có thể tràn mép ảnh). */
export interface FaceCropRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PrepareUploadRequest {
  type: "prepare";
  jobId: number;
  file: File;
  maxLongEdgePx: number;
  /** 1-100, như CompressionPreset.jpegQuality. */
  jpegQuality: number;
  /** Hộp khuôn mặt trang Cull đã dò trên chính ảnh này (DetectedFace.box — hộp landmark đã
   * đệm thêm). null: worker tự dò bằng SCRFD. */
  faceBoxes: NormalizedFaceBox[] | null;
}

export interface PreparedUpload {
  /** Preview: JPEG đã nén theo preset của album, giữ EXIF của file gốc (nguồn JPG). */
  blob: Blob;
  /** Thumbnail JPEG ~480px — BE lưu thành file Drive riêng (lưới ảnh không tải bản preview). */
  thumbnailBlob: Blob;
  width: number;
  height: number;
  /** ISO 8601 từ EXIF DateTimeOriginal theo đồng hồ máy ảnh (chưa cộng độ lệch giờ của máy);
   * null nếu file không có giờ chụp. */
  capturedAt: string | null;
  /** SHA-256 (hex) của nguyên file gốc (RAW hoặc JPG) — BE chống upload trùng theo nội dung. */
  checksum: string;
  /** Preview tạo từ JPG, từ preview nhúng trong RAW, hay giải mã RAW. */
  sourceKind: SourceKind;
  /** Máy ảnh, ống kính, thông số chụp đọc từ EXIF file gốc. */
  exif: Pick<
    PhotoMetadata,
    "cameraMake" | "cameraModel" | "cameraSerial" | "lensModel" | "focalLengthMm" | "fNumber" | "exposureTimeS" | "iso"
  >;
  /** Vùng cắt quanh từng khuôn mặt, lấy từ ảnh GỐC full-res — BE trích embedding Face Search
   * từ đây thay vì từ ảnh đã nén (mặt nhỏ trong ảnh tập thể bị nén mất chi tiết). */
  faceCrops: Blob[];
  faceCropRegions: FaceCropRegion[];
  /** false: không dò được khuôn mặt (model lỗi) — BE tự dò trên ảnh đã upload. */
  faceCropsProvided: boolean;
}

export type PrepareUploadResponse =
  | { type: "prepared"; jobId: number; result: PreparedUpload }
  | { type: "error"; jobId: number; message: string };
