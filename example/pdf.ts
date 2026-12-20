import { PdfDocument } from "nsh-pdfium";
import type { Point, Rect } from "./geometry";

export type TocNode = { title: string; page_index?: number; uri?: string; children: TocNode[] };
export type TextSpan = Rect & { text: string; line: number; space_after: boolean };
export type PdfLink = Rect & ({ kind: "page"; page_index: number } | { kind: "uri"; uri: string });
export type SearchMatch = { page_index: number; text: string; excerpt: string; rects: Rect[] };

export type DocumentInfo = {
  doc_id: string;
  uri: string;
  page_count: number;
  title?: string;
  author?: string;
  pages: { index: number; width_pt: number; height_pt: number }[];
  outlines: TocNode[];
};
export type PageLayout = { width_pt: number; height_pt: number; spans: TextSpan[]; links: PdfLink[] };
export type SearchResults = { matches: SearchMatch[]; truncated: boolean };
export type CroppedRegion = {
  data_uri: string;
  width_px: number;
  height_px: number;
  scale: number;
  rect: Rect;
  extracted_text: string;
  citation: string;
};

type Payload<T> = ({ ok: true } & T) | { ok: false; error: string };

function unwrap<T>(json: string): T {
  const payload = JSON.parse(json) as Payload<T>;
  if (!payload.ok) {
    throw new Error(payload.error);
  }
  return payload;
}

export const openPdf = (path: string) => unwrap<DocumentInfo>(PdfDocument.openJson(path));
export const closePdf = (docId: string) => unwrap<object>(PdfDocument.closeJson(docId));
export const pageLayout = (docId: string, page: number) =>
  unwrap<PageLayout>(PdfDocument.pageLayoutJson(docId, page));
export const searchPdf = async (docId: string, query: string) =>
  unwrap<SearchResults>(await PdfDocument.searchJson(docId, query));
export const cropRegion = async (docId: string, page: number, r: Rect, scale: number) =>
  unwrap<CroppedRegion>(
    await PdfDocument.cropRegionJson(docId, page, r.x, r.y, r.width, r.height, scale),
  );

/** The span under `p`, or the closest one, favouring spans on the same line. */
export function nearestSpan(spans: TextSpan[], p: Point): number {
  let best = -1;
  let bestDistance = Infinity;
  spans.forEach((span, index) => {
    const dx = Math.max(span.x - p.x, 0, p.x - span.x - span.width);
    const dy = Math.max(span.y - p.y, 0, p.y - span.y - span.height);
    const distance = dx + dy * 8;
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

export function spansText(spans: TextSpan[]): string {
  return spans
    .map((span, index) => {
      const next = spans[index + 1];
      if (!next) return span.text;
      return span.text + (next.line !== span.line ? "\n" : span.space_after ? " " : "");
    })
    .join("");
}

/** One highlight rectangle per line of `spans`. */
export function lineRects(spans: TextSpan[]): Rect[] {
  const lines = new Map<number, Rect>();
  for (const { line, x, y, width, height } of spans) {
    const box = lines.get(line);
    if (!box) {
      lines.set(line, { x, y, width, height });
      continue;
    }
    const left = Math.min(box.x, x);
    const top = Math.min(box.y, y);
    lines.set(line, {
      x: left,
      y: top,
      width: Math.max(box.x + box.width, x + width) - left,
      height: Math.max(box.y + box.height, y + height) - top,
    });
  }
  return [...lines.values()];
}
