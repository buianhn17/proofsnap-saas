// Sprint 2 — Undo/Redo cho thao tác của PTG trong màn hình culling: đổi màu Giữ/Xem lại/Loại,
// rating sao, nhãn màu. Mỗi bước là 1 NHÓM thay đổi (vd. "loại 7 ảnh còn lại của chùm" là 1
// bước) để Ctrl+Z hoàn tác đúng 1 thao tác của người dùng. Gợi ý của AI (gán màu ban đầu,
// chấm lại theo chùm, đổi preset) KHÔNG đi vào lịch sử — đó không phải thao tác của PTG.
// Thuần dữ liệu, không React — trang gọi các hàm này rồi tự áp `edits` vào state.

import type { CullingFlag } from "./cullingFlag";

/** Nhãn màu kiểu Lightroom/Bridge — độc lập với quyết định Giữ/Xem lại/Loại. */
export type ColorLabel = "red" | "yellow" | "green" | "blue" | "purple";

export type CullEdit =
  | {
      path: string;
      field: "decision";
      before: CullingFlag;
      after: CullingFlag;
      beforeOverride?: boolean;
      afterOverride?: boolean;
    }
  | { path: string; field: "rating"; before: number; after: number }
  | { path: string; field: "label"; before: ColorLabel | null; after: ColorLabel | null };

export interface CullHistory {
  past: CullEdit[][];
  future: CullEdit[][];
}

export const EMPTY_HISTORY: CullHistory = { past: [], future: [] };

/** Giữ tối đa bao nhiêu bước — đủ dài cho 1 buổi cull, không phình bộ nhớ vô hạn. */
export const HISTORY_LIMIT = 500;

/** Bỏ các thay đổi không đổi gì (before === after). */
export function effectiveEdits(edits: CullEdit[]): CullEdit[] {
  return edits.filter((edit) =>
    edit.before !== edit.after ||
    (edit.field === "decision" && edit.beforeOverride !== edit.afterOverride)
  );
}

/** Ghi 1 bước mới. Thao tác mới xoá nhánh redo (như mọi trình soạn thảo). */
export function recordStep(history: CullHistory, edits: CullEdit[], limit = HISTORY_LIMIT): CullHistory {
  const step = effectiveEdits(edits);
  if (step.length === 0) return history;
  const past = [...history.past, step];
  return { past: past.length > limit ? past.slice(past.length - limit) : past, future: [] };
}

/** Thay đổi cần áp để hoàn tác — mỗi edit đảo before/after, áp theo thứ tự ngược. */
function invert(step: CullEdit[]): CullEdit[] {
  return step
    .slice()
    .reverse()
    .map((edit) => edit.field === "decision" && edit.afterOverride !== undefined
      ? {
          ...edit, before: edit.after, after: edit.before,
          beforeOverride: edit.afterOverride, afterOverride: edit.beforeOverride,
        }
      : ({ ...edit, before: edit.after, after: edit.before }) as CullEdit
    );
}

export function undoStep(history: CullHistory): { history: CullHistory; apply: CullEdit[] } | null {
  const step = history.past[history.past.length - 1];
  if (!step) return null;
  return {
    history: { past: history.past.slice(0, -1), future: [...history.future, step] },
    apply: invert(step),
  };
}

export function redoStep(history: CullHistory): { history: CullHistory; apply: CullEdit[] } | null {
  const step = history.future[history.future.length - 1];
  if (!step) return null;
  return {
    history: { past: [...history.past, step], future: history.future.slice(0, -1) },
    apply: step,
  };
}

/** Mô tả ngắn 1 bước để hiện trên nút/toast Undo ("Hoàn tác: Loại 3 ảnh"). */
export function describeStep(step: CullEdit[] | undefined): string {
  if (!step || step.length === 0) return "";
  const first = step[0];
  const count = new Set(step.map((edit) => edit.path)).size;
  const suffix = count > 1 ? ` ${count} ảnh` : "";
  switch (first.field) {
    case "decision":
      return `${{ green: "Giữ", yellow: "Xem lại", red: "Loại" }[first.after]}${suffix}`;
    case "rating":
      return first.after === 0 ? `Bỏ sao${suffix}` : `${first.after}★${suffix}`;
    case "label":
      return first.after === null ? `Bỏ nhãn màu${suffix}` : `Nhãn màu${suffix}`;
  }
}
