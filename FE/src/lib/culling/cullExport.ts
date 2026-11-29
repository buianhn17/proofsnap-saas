// Sprint 2 — xuất kết quả culling ra ngoài để PTG tiếp tục ở phần mềm hậu kỳ:
// - XMP sidecar (.xmp cạnh file ảnh): rating sao + nhãn màu, Lightroom/Bridge/Capture One/
//   Photo Mechanic đều đọc. Ảnh "Loại" ghi xmp:Rating = -1 (quy ước Reject của Bridge/Photo
//   Mechanic). File .xmp có sẵn (camera/Lightroom tạo) được GỘP — chỉ sửa đúng 2 trường
//   Rating/Label, giữ nguyên mọi dữ liệu khác (crop, develop settings, keyword...).
// - TXT: danh sách tên file (1 dòng/ảnh) — dán vào ô lọc của Lightroom/Capture One.
// - CSV: báo cáo đầy đủ (quyết định, gợi ý AI, điểm, lý do loại, buổi chụp/burst...).
// Phần dựng nội dung là hàm thuần (test được trong Node); phần ghi file dùng File System
// Access API trên thư mục PTG đã chọn.

import { buildCsv } from "./csvExport";
import type { ColorLabel } from "./cullHistory";
import type { CullingFlag } from "./cullingFlag";

const XMP_NS = "http://ns.adobe.com/xap/1.0/";

export const XMP_LABEL_NAME: Record<ColorLabel, string> = {
  red: "Red",
  yellow: "Yellow",
  green: "Green",
  blue: "Blue",
  purple: "Purple",
};

export interface XmpFields {
  /** -1 (Reject) | 0 (không sao) | 1-5. */
  rating: number;
  label: ColorLabel | null;
}

/** Rating ghi vào XMP: ảnh Loại -> -1 nếu bật markRejected, còn lại là số sao PTG chấm. */
export function xmpRatingFor(decision: CullingFlag, stars: number, markRejected: boolean): number {
  if (markRejected && decision === "red") return -1;
  return Math.max(0, Math.min(5, Math.round(stars)));
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Dựng 1 file .xmp mới (khi ảnh chưa có sidecar). */
export function buildXmpSidecar(fields: XmpFields): string {
  const attrs = [`xmp:Rating="${fields.rating}"`];
  if (fields.label) attrs.push(`xmp:Label="${escapeXmlAttr(XMP_LABEL_NAME[fields.label])}"`);
  return [
    '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="LensProof">',
    ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '  <rdf:Description rdf:about=""',
    `    xmlns:xmp="${XMP_NS}"`,
    `    ${attrs.join("\n    ")}/>`,
    " </rdf:RDF>",
    "</x:xmpmeta>",
    '<?xpacket end="w"?>',
    "",
  ].join("\n");
}

/** Đặt (value != null) hoặc xoá (value == null) 1 thuộc tính xmp:<name> trong XMP có sẵn —
 * hỗ trợ cả dạng thuộc tính (xmp:Rating="3") lẫn dạng phần tử (<xmp:Rating>3</xmp:Rating>).
 * Trả về null nếu không tìm được chỗ để ghi (không có rdf:Description). */
export function setXmpProperty(xml: string, name: string, value: string | null): string | null {
  const attrRe = new RegExp(`\\s+xmp:${name}\\s*=\\s*(["'])[^"']*\\1`);
  if (attrRe.test(xml)) {
    return xml.replace(attrRe, value === null ? "" : ` xmp:${name}="${escapeXmlAttr(value)}"`);
  }
  const elementRe = new RegExp(`[ \\t]*<xmp:${name}(?:\\s*/>|>[\\s\\S]*?</xmp:${name}>)[ \\t]*\\r?\\n?`);
  if (elementRe.test(xml)) {
    return xml.replace(elementRe, (match) => {
      if (value === null) return "";
      const indent = /^[ \t]*/.exec(match)?.[0] ?? "";
      const newline = /\r?\n$/.exec(match)?.[0] ?? "";
      return `${indent}<xmp:${name}>${escapeXmlAttr(value)}</xmp:${name}>${newline}`;
    });
  }
  if (value === null) return xml;
  const descriptionRe = /<rdf:Description\b/;
  if (!descriptionRe.test(xml)) return null;
  const nsDecl = /xmlns:xmp\s*=/.test(xml) ? "" : ` xmlns:xmp="${XMP_NS}"`;
  return xml.replace(descriptionRe, `<rdf:Description${nsDecl} xmp:${name}="${escapeXmlAttr(value)}"`);
}

/** Gộp rating/nhãn vào nội dung .xmp có sẵn. null nếu file không phải XMP hợp lệ.
 * KHÔNG phá dữ liệu cũ: rating 0 / không nhãn nghĩa là "LensProof không có ý kiến" — giữ
 * nguyên rating/nhãn PTG đã đặt từ Lightroom, chỉ ghi đè khi LensProof có giá trị. */
export function mergeXmpSidecar(existing: string, fields: XmpFields): string | null {
  if (!/<rdf:Description\b/.test(existing)) return null;
  let xml: string | null = existing;
  if (fields.rating !== 0) xml = setXmpProperty(xml, "Rating", String(fields.rating));
  if (xml !== null && fields.label) xml = setXmpProperty(xml, "Label", XMP_LABEL_NAME[fields.label]);
  return xml;
}

/** Ảnh có gì để ghi ra XMP không (có sao, có nhãn, hoặc bị loại và đang ghi Reject). */
export function hasXmpContent(fields: XmpFields): boolean {
  return fields.rating !== 0 || fields.label !== null;
}

/** Tên sidecar theo quy ước Adobe: cùng tên gốc với ảnh, đuôi .xmp (IMG_0001.CR3 -> IMG_0001.xmp).
 * Cặp RAW+JPG dùng chung 1 sidecar. */
export function sidecarNameFor(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return `${dot > 0 ? fileName.slice(0, dot) : fileName}.xmp`;
}

export interface XmpWriteTarget {
  /** Thư mục chứa ảnh (handle con của thư mục gốc đã chọn). */
  dir: FileSystemDirectoryHandle;
  /** Tên file ảnh dùng đặt tên sidecar — file RAW nếu có (Lightroom chỉ đọc sidecar của RAW). */
  imageFileName: string;
  fields: XmpFields;
}

export interface XmpWriteResult {
  created: number;
  merged: number;
  /** Sidecar có sẵn nhưng không đọc được dạng XMP — để nguyên, không ghi đè. */
  skipped: string[];
}

export async function writeXmpSidecars(
  targets: XmpWriteTarget[],
  onProgress?: (done: number, total: number) => void
): Promise<XmpWriteResult> {
  const result: XmpWriteResult = { created: 0, merged: 0, skipped: [] };
  let done = 0;
  for (const target of targets) {
    const name = sidecarNameFor(target.imageFileName);
    const handle = await target.dir.getFileHandle(name, { create: true });
    const existingFile = await handle.getFile();
    let content: string | null;
    if (existingFile.size > 0) {
      content = mergeXmpSidecar(await existingFile.text(), target.fields);
      if (content === null) {
        result.skipped.push(name);
      } else {
        result.merged += 1;
      }
    } else {
      content = buildXmpSidecar(target.fields);
      result.created += 1;
    }
    if (content !== null) {
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
    }
    done += 1;
    onProgress?.(done, targets.length);
  }
  return result;
}

/** Danh sách tên file, mỗi dòng 1 ảnh, không trùng. stripExtension: bỏ đuôi để 1 dòng khớp
 * cả RAW lẫn JPG cùng tên khi lọc trong Lightroom. */
export function buildFileListTxt(fileNames: string[], stripExtension: boolean): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const fileName of fileNames) {
    const dot = fileName.lastIndexOf(".");
    const name = stripExtension && dot > 0 ? fileName.slice(0, dot) : fileName;
    if (seen.has(name)) continue;
    seen.add(name);
    lines.push(name);
  }
  return lines.join("\r\n") + (lines.length ? "\r\n" : "");
}

export interface CullExportRow {
  fileName: string;
  relativePath: string;
  rawFileName: string | null;
  decision: CullingFlag;
  aiFlag: CullingFlag;
  rating: number;
  label: ColorLabel | null;
  /** 0-100, null nếu ảnh phân tích lỗi. */
  score: number | null;
  rejectReasons: string[];
  eyeStatus: string;
  faceCount: number;
  sharpness: number;
  sceneNumber: number | null;
  burstNumber: number | null;
  burstSize: number;
  isBestPick: boolean;
  capturedAt: string | null;
  camera: string;
  preset: string;
  error: string | null;
}

const DECISION_TEXT: Record<CullingFlag, string> = { green: "Giữ", yellow: "Xem lại", red: "Loại" };
const LABEL_TEXT: Record<ColorLabel, string> = {
  red: "Đỏ",
  yellow: "Vàng",
  green: "Xanh lá",
  blue: "Xanh dương",
  purple: "Tím",
};

export function buildCullCsv(rows: CullExportRow[]): string {
  return buildCsv(
    [
      "Tên file",
      "Đường dẫn",
      "File RAW",
      "Quyết định",
      "AI gợi ý",
      "Sao",
      "Nhãn màu",
      "Điểm AI",
      "Lý do loại",
      "Mắt",
      "Số mặt",
      "Độ nét (Laplacian)",
      "Buổi",
      "Cụm burst",
      "Số ảnh trong cụm",
      "Đẹp nhất cụm",
      "Giờ chụp",
      "Máy ảnh",
      "Preset",
      "Lỗi",
    ],
    rows.map((row) => [
      row.fileName,
      row.relativePath,
      row.rawFileName ?? "",
      DECISION_TEXT[row.decision],
      DECISION_TEXT[row.aiFlag],
      row.rating,
      row.label ? LABEL_TEXT[row.label] : "",
      row.score ?? "",
      row.rejectReasons.join("; "),
      row.eyeStatus,
      row.faceCount,
      Math.round(row.sharpness * 10) / 10,
      row.sceneNumber ?? "",
      row.burstNumber ?? "",
      row.burstSize,
      row.isBestPick ? "Có" : "",
      row.capturedAt ?? "",
      row.camera,
      row.preset,
      row.error ?? "",
    ])
  );
}
