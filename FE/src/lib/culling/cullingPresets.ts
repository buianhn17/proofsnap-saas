// Sprint 2 — preset chấm điểm theo THỂ LOẠI nhiếp ảnh. Mỗi thể loại có tiêu chí "ảnh hỏng"
// khác nhau: ảnh cưới chỉ cần cô dâu/chú rể mở mắt (khách phía sau chớp mắt không sao); ảnh
// thể thao ưu tiên độ nét chủ thể, VĐV nheo mắt khi thi đấu là bình thường; ảnh kỷ yếu/tập
// thể thì chụp lại nhiều kiểu nên khắt khe tỉ lệ người nhắm mắt; phong cảnh/sản phẩm bỏ qua
// mặt người, chỉ chấm độ nét toàn khung.

import { DEFAULT_SCORING_CONFIG, type ScoringConfig } from "./burstScoring";

export type CullingPresetId =
  | "general"
  | "wedding"
  | "portrait"
  | "event"
  | "sports"
  | "group"
  | "landscape";

export interface CullingPreset {
  id: CullingPresetId;
  label: string;
  /** 1 câu cho PTG biết preset này khác mặc định ở chỗ nào. */
  description: string;
  config: ScoringConfig;
}

const base = DEFAULT_SCORING_CONFIG;

export const CULLING_PRESETS: readonly CullingPreset[] = [
  {
    id: "general",
    label: "Tổng quát",
    description: "Mọi người chính đều phải mở mắt, nét — cân bằng độ nét và mắt.",
    config: base,
  },
  {
    id: "wedding",
    label: "Cưới hỏi",
    description:
      "Ưu tiên tối đa 2 chủ thể (cô dâu, chú rể). Khách mời phía sau nhắm mắt chỉ đưa ảnh vào Xem lại, không loại.",
    config: { ...base, subjectMode: "priority", maxPrioritySubjects: 2, focusWeight: 0.5, eyeWeight: 0.5 },
  },
  {
    id: "portrait",
    label: "Chân dung",
    description: "1 chủ thể, khắt khe về độ nét trên mặt và mắt mở to.",
    config: {
      ...base,
      subjectMode: "priority",
      maxPrioritySubjects: 1,
      focusWeight: 0.5,
      eyeWeight: 0.5,
      outOfFocusBelow: 0.32,
      squintBelow: 0.55,
      reviewScoreBelow: 0.62,
    },
  },
  {
    id: "event",
    label: "Sự kiện",
    description:
      "Tối đa 3 chủ thể (diễn giả, khách chính). Nới ngưỡng nét vì ánh sáng hội trường yếu.",
    config: {
      ...base,
      subjectMode: "priority",
      maxPrioritySubjects: 3,
      outOfFocusBelow: 0.2,
      reviewScoreBelow: 0.5,
    },
  },
  {
    id: "sports",
    label: "Thể thao / hành động",
    description:
      "1 chủ thể, độ nét quan trọng nhất. Nheo mắt khi thi đấu là bình thường — chỉ loại khi nhắm hẳn.",
    config: {
      ...base,
      subjectMode: "priority",
      maxPrioritySubjects: 1,
      focusWeight: 0.75,
      eyeWeight: 0.15,
      blinkBelow: 0.12,
      squintBelow: 0.3,
      outOfFocusBelow: 0.3,
      reviewScoreBelow: 0.5,
    },
  },
  {
    id: "group",
    label: "Tập thể / kỷ yếu",
    description:
      "Từ 4 người là ảnh tập thể. Hơn 35% nhắm mắt thì loại, hơn 10% thì xem lại — thường đã chụp nhiều kiểu.",
    config: {
      ...base,
      subjectMode: "all_main",
      groupMinFaces: 4,
      groupRejectClosedRatio: 0.35,
      groupReviewClosedRatio: 0.1,
    },
  },
  {
    id: "landscape",
    label: "Phong cảnh / sản phẩm",
    description: "Bỏ qua khuôn mặt, chỉ chấm độ nét toàn khung với ngưỡng khắt khe hơn.",
    config: {
      ...base,
      subjectMode: "none",
      globalSharpnessHalfPoint: 120,
      outOfFocusBelow: 0.3,
    },
  },
];

export const DEFAULT_PRESET_ID: CullingPresetId = "general";

export function getCullingPreset(id: string | null | undefined): CullingPreset {
  return CULLING_PRESETS.find((preset) => preset.id === id) ?? CULLING_PRESETS[0];
}
