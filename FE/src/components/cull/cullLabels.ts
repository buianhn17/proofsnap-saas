// Sprint 2 — hằng số hiển thị nhãn màu / Survey dùng chung giữa trang Cull và CompareSurveyView
// (tách khỏi file component để Fast Refresh của Vite hoạt động).

import type { ColorLabel } from "../../lib/culling/cullHistory";

export const SURVEY_MAX = 12;

export const LABEL_SWATCH: Record<ColorLabel, string> = {
  red: "bg-red-500",
  yellow: "bg-yellow-400",
  green: "bg-green-500",
  blue: "bg-blue-500",
  purple: "bg-purple-500",
};

export const LABEL_NAME: Record<ColorLabel, string> = {
  red: "Đỏ",
  yellow: "Vàng",
  green: "Xanh lá",
  blue: "Xanh dương",
  purple: "Tím",
};

/** Phím 6-9 như Lightroom (tím không có phím). */
export const LABEL_KEYS: Record<string, ColorLabel> = { "6": "red", "7": "yellow", "8": "green", "9": "blue" };

export const LABEL_ORDER: ColorLabel[] = ["red", "yellow", "green", "blue", "purple"];
