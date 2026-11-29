// Sprint 2 — nhận diện CHỦ THỂ ƯU TIÊN trong 1 ảnh: trong số các mặt "người chính"
// (isMainSubject, eyeStatus.ts), chọn ra 1-vài người mà khung hình thật sự xoay quanh (cô
// dâu/chú rể, người mẫu, VĐV đang thi đấu) dựa trên độ nổi bật trong khung: diện tích mặt ×
// độ gần tâm bố cục, mặt quá ít pixel (lowDetail) bị giảm trọng số.
//
// Pipeline culling không có embedding nhận dạng danh tính, nên "ưu tiên" là theo vai trò
// trong bố cục từng khung, không phải "đúng người A trên mọi ảnh". Đủ cho mục đích chấm
// điểm: khách mời nhắm mắt phía sau cô dâu không còn khiến ảnh bị đề xuất loại.

import type { DetectedFace } from "./types";

/** Cách chọn những mặt được phép QUYẾT ĐỊNH việc đề xuất loại ảnh:
 * - "all_main": mọi người chính (hành vi Sprint 1 — 1 người chính nhắm mắt là đủ loại).
 * - "priority": chỉ chủ thể ưu tiên; người chính khác có lỗi chỉ đẩy ảnh sang "Xem lại".
 * - "none": bỏ qua mặt người, chấm theo độ nét toàn ảnh (phong cảnh/sản phẩm). */
export type SubjectMode = "all_main" | "priority" | "none";

/** Mặt có độ nổi bật >= tỉ lệ này × mặt nổi bật nhất thì được coi là "ngang hàng" với nó. */
export const PRIORITY_PROMINENCE_RATIO = 0.6;
/** Điểm lấy làm tâm bố cục — hơi cao hơn tâm hình học vì mặt người thường nằm ở 1/3 trên. */
const COMPOSITION_CENTER = { x: 0.5, y: 0.42 };
/** Khoảng cách tới tâm bố cục mà từ đó trở ra, độ gần tâm chỉ còn hệ số tối thiểu. */
const CENTER_FALLOFF = 0.6;
const MIN_CENTRALITY = 0.5;
const LOW_DETAIL_PENALTY = 0.5;

/** Độ nổi bật của 1 mặt trong khung (không chuẩn hoá — chỉ dùng để so giữa các mặt). */
export function faceProminence(face: DetectedFace): number {
  const area = face.box.width * face.box.height;
  const cx = face.box.x + face.box.width / 2;
  const cy = face.box.y + face.box.height / 2;
  const distance = Math.hypot(cx - COMPOSITION_CENTER.x, cy - COMPOSITION_CENTER.y);
  const centrality = 1 - (1 - MIN_CENTRALITY) * Math.min(1, distance / CENTER_FALLOFF);
  return area * centrality * (face.lowDetail ? LOW_DETAIL_PENALTY : 1);
}

export interface PriorityResult {
  /** Index (theo metrics.faces) của các chủ thể ưu tiên, sắp theo độ nổi bật giảm dần. */
  indices: number[];
  /** true khi có nhiều người chính nổi bật NGANG NHAU hơn số chủ thể cho phép — tức là ảnh
   * tập thể/nhóm không có nhân vật trung tâm, khi đó nên chấm theo tỉ lệ người (burstScoring). */
  noClearLead: boolean;
}

/** Chọn chủ thể ưu tiên trong số người chính: những mặt có độ nổi bật >= 60% mặt nổi bật
 * nhất, tối đa `maxSubjects` người (2 cho ảnh cưới — cô dâu + chú rể). */
export function selectPrioritySubjects(faces: DetectedFace[], maxSubjects: number): PriorityResult {
  const ranked = faces
    .map((face, index) => ({ index, prominence: face.isMainSubject ? faceProminence(face) : 0 }))
    .filter((entry) => entry.prominence > 0)
    .sort((a, b) => b.prominence - a.prominence);
  if (ranked.length === 0 || maxSubjects <= 0) return { indices: [], noClearLead: false };
  const cutoff = ranked[0].prominence * PRIORITY_PROMINENCE_RATIO;
  const leads = ranked.filter((entry) => entry.prominence >= cutoff);
  return {
    indices: leads.slice(0, maxSubjects).map((entry) => entry.index),
    noClearLead: leads.length > maxSubjects,
  };
}
