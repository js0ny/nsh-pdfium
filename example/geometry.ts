export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type Rect = Point & Size;

export const PAGE_GAP = 20;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;

const MAX_BUFFERED_PAGES = 2;

export const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), max);

/** Bitmaps placed or scrolled between device pixels would be resampled, and look soft. */
export const snapToPixel = (value: number, pixelRatio: number) =>
  Math.round(value * pixelRatio) / pixelRatio;

export const rectBetween = (a: Point, b: Point): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(a.x - b.x),
  height: Math.abs(a.y - b.y),
});

export const contains = (r: Rect, p: Point) =>
  p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;

/** A place on a page in page points; `below` is how far past its bottom edge, in screen points. */
export type PagePoint = Point & { page: number; below: number };

/** Pages stacked vertically at one zoom, in content coordinates. */
export type PageStack = Size & {
  zoom: number;
  frame(page: number): Rect;
  /** The last page starting at or above `y`. */
  pageAt(y: number): number;
  /** The pages within `height` of `top`, extended by the render buffer. */
  mounted(top: number, height: number): [first: number, last: number];
  /** The page filling most of the viewport, the earlier one on a tie. */
  dominant(top: number, height: number): number;
  locate(point: Point): PagePoint;
  place(point: PagePoint): Point;
};

/** Page sizes with the heights before each, so that a stack at any zoom costs nothing to make. */
export class PageSizes {
  readonly widest: number;
  readonly tallest: number;
  private readonly heightBefore: number[] = [0];

  constructor(private readonly sizes: Size[]) {
    this.widest = Math.max(...sizes.map((size) => size.width));
    this.tallest = Math.max(...sizes.map((size) => size.height));
    for (const { height } of sizes) {
      this.heightBefore.push(this.heightBefore[this.heightBefore.length - 1] + height);
    }
  }

  fitWidth(viewport: Size): number {
    return clamp((viewport.width - 2 * PAGE_GAP) / this.widest, MIN_ZOOM, MAX_ZOOM);
  }

  fitPage(viewport: Size): number {
    const height = (viewport.height - 2 * PAGE_GAP) / this.tallest;
    return clamp(Math.min(this.fitWidth(viewport), height), MIN_ZOOM, MAX_ZOOM);
  }

  stack(zoom: number, viewportWidth: number, pixelRatio: number): PageStack {
    const { sizes, heightBefore } = this;
    const last = sizes.length - 1;
    const snap = (value: number) => snapToPixel(value, pixelRatio);
    const width = snap(Math.max(viewportWidth, this.widest * zoom + 2 * PAGE_GAP));
    const top = (page: number) => snap(heightBefore[page] * zoom + (page + 1) * PAGE_GAP);

    const frame = (page: number): Rect => ({
      x: snap((width - sizes[page].width * zoom) / 2),
      y: top(page),
      width: sizes[page].width * zoom,
      height: sizes[page].height * zoom,
    });
    const pageAt = (y: number) => {
      let low = 0;
      let high = last;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (top(middle) <= y) low = middle;
        else high = middle - 1;
      }
      return low;
    };

    return {
      zoom,
      width,
      height: snap(heightBefore[sizes.length] * zoom + (sizes.length + 1) * PAGE_GAP),
      frame,
      pageAt,
      mounted: (from, height) => [
        Math.max(pageAt(from - height), pageAt(from) - MAX_BUFFERED_PAGES),
        Math.min(pageAt(from + 2 * height), pageAt(from + height) + MAX_BUFFERED_PAGES),
      ],
      dominant: (from, height) => {
        let best = pageAt(from);
        let most = 0;
        for (let page = best; page <= pageAt(from + height); page++) {
          const box = frame(page);
          const shown = Math.min(box.y + box.height, from + height) - Math.max(box.y, from);
          if (shown > most + 1) {
            best = page;
            most = shown;
          }
        }
        return best;
      },
      locate: (point) => {
        const page = pageAt(point.y);
        const box = frame(page);
        const y = Math.min(point.y - box.y, box.height);
        return {
          page,
          x: (point.x - box.x) / zoom,
          y: y / zoom,
          below: point.y - box.y - y,
        };
      },
      place: ({ page, x, y, below }) => {
        const box = frame(page);
        return { x: box.x + x * zoom, y: box.y + y * zoom + below };
      },
    };
  }
}
