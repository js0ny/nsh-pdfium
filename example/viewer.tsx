import {
  type Accessor,
  batch,
  computed,
  type JSX,
  pixelRatio,
  reduceMotion,
  Scroll,
  type ScrollRef,
  signal,
  View,
  type ViewRef,
  type WheelEvent,
} from "nsh";
import { Scrollbar } from "nsh/base";
import {
  clamp,
  MAX_ZOOM,
  MIN_ZOOM,
  PAGE_GAP,
  PageSizes,
  type Point,
  type Rect,
  type Size,
  snapToPixel,
} from "./geometry";
import type { DocumentInfo } from "./pdf";

/** A fit mode that follows the viewport, or a fixed number of screen points per page point. */
export type Zoom = "width" | "page" | number;

const ZOOM_STEP = 0.05;
const ZOOM_PER_WHEEL_LINE = 0.1;
const ZOOM_PER_WHEEL_POINT = 0.005;
const POINTS_PER_WHEEL_LINE = 40;

/** Scroll position and zoom of a document whose pages are stacked in one continuous column. */
export function createViewer() {
  const document = signal<DocumentInfo | null>(null);
  const zoomMode = signal<Zoom>("width");
  const size = signal<Size>({ width: 0, height: 0 });
  const offset = signal<Point>({ x: 0, y: 0 });
  // Keeps a page that was jumped to current where larger neighbours, or the end of the document,
  // leave it with less of the viewport than another.
  const landing = signal<{ page: number; y: number } | null>(null);

  let root: ViewRef | undefined;
  let vertical: ScrollRef | undefined;
  let horizontal: ScrollRef | undefined;
  let origin: Point = { x: 0, y: 0 };

  const sizes = computed(() => {
    const pages = document()?.pages;
    return pages?.length
      ? new PageSizes(pages.map((page) => ({ width: page.width_pt, height: page.height_pt })))
      : null;
  });
  const zoom = computed(() => {
    const mode = zoomMode();
    if (typeof mode === "number") return mode;
    const pages = sizes();
    if (!pages || size().width === 0) return 1;
    return mode === "width" ? pages.fitWidth(size()) : pages.fitPage(size());
  });
  const stack = computed(() =>
    size().width > 0 ? (sizes()?.stack(zoom(), size().width, pixelRatio()) ?? null) : null,
  );

  const firstMounted = computed(() => stack()?.mounted(offset().y, size().height)[0] ?? 0);
  const lastMounted = computed(() => stack()?.mounted(offset().y, size().height)[1] ?? -1);
  const mountedPages = computed(() => {
    const first = firstMounted();
    return Array.from({ length: lastMounted() - first + 1 }, (_, index) => first + index);
  });
  const currentPage = computed(() => {
    const landed = landing();
    if (landed && Math.abs(landed.y - offset().y) < 1) return landed.page;
    return stack()?.dominant(offset().y, size().height) ?? 0;
  });

  const within = (value: number, content = 0, viewport: number) =>
    clamp(snapToPixel(value, pixelRatio()), 0, Math.max(0, content - viewport));
  const clampX = (x: number) => within(x, stack()?.width, size().width);
  const clampY = (y: number) => within(y, stack()?.height, size().height);

  const scrollTo = (to: Point, animated = false): Point => {
    const target = { x: clampX(to.x), y: clampY(to.y) };
    if (!animated) offset.set(target);
    horizontal?.scrollTo({ x: target.x, animated });
    vertical?.scrollTo({ y: target.y, animated });
    return target;
  };

  const scrollX = (to: number) => {
    const x = clampX(to);
    offset.set({ x, y: offset().y });
    horizontal?.scrollTo({ x, animated: false });
  };

  /** Applies a change of zoom or size, keeping the page point under `anchor` where it is. */
  const relayout = (anchor: Point, change: () => void) => {
    const start = offset();
    const held = stack()?.locate({ x: start.x + anchor.x, y: start.y + anchor.y });
    batch(() => {
      change();
      const point = held && stack()?.place(held);
      if (!point) return;
      const x = clampX(point.x - anchor.x);
      const y = clampY(point.y - anchor.y);
      // Scrolling an axis that has not moved would stop a jump still gliding along it.
      const movesX = Math.abs(x - start.x) >= 1;
      const movesY = Math.abs(y - start.y) >= 1;
      offset.set({ x: movesX ? x : start.x, y: movesY ? y : start.y });
      if (movesX) horizontal?.scrollTo({ x, animated: false });
      if (movesY) vertical?.scrollTo({ y, animated: false });
    });
  };

  const setZoom = (next: Zoom, anchor?: Point) =>
    relayout(anchor ?? { x: size().width / 2, y: size().height / 2 }, () =>
      zoomMode.set(typeof next === "number" ? clamp(next, MIN_ZOOM, MAX_ZOOM) : next),
    );

  const stepZoom = (direction: 1 | -1) => {
    const steps = zoom() / ZOOM_STEP;
    // Moves to the neighbouring multiple of the step, from wherever a fit or the wheel left it.
    const next = direction > 0 ? Math.floor(steps + 1.001) : Math.ceil(steps - 1.001);
    setZoom(next * ZOOM_STEP);
  };

  const resize = (next: Size) => {
    void root?.measure().then((frame) => {
      if (frame) origin = frame.pagePosition;
    });
    if (next.width !== size().width || next.height !== size().height) {
      relayout({ x: size().width / 2, y: 0 }, () => size.set(next));
    }
  };

  // Relative to the viewport: `position` is in content that may have moved since the event.
  const pointer = (e: { pagePosition: Point }): Point => ({
    x: e.pagePosition.x - origin.x,
    y: e.pagePosition.y - origin.y,
  });

  const wheel = (e: WheelEvent) => {
    const lines = e.deltaMode === "lines";
    if (e.modifiers.control) {
      const rate = lines ? ZOOM_PER_WHEEL_LINE : ZOOM_PER_WHEEL_POINT;
      setZoom(zoom() * Math.exp(-e.delta.y * rate), pointer(e));
    } else if (Math.abs(e.delta.x) > Math.abs(e.delta.y)) {
      // Vertical wheels are heard here too, but the scroll view has already taken them.
      scrollX(offset().x + e.delta.x * (lines ? POINTS_PER_WHEEL_LINE : 1));
    }
  };

  return {
    document,
    zoomMode,
    zoom,
    stack,
    size,
    mountedPages,
    currentPage,
    setZoom,
    stepZoom,

    show(next: DocumentInfo) {
      batch(() => {
        document.set(next);
        landing.set(null);
        scrollTo({ x: 0, y: 0 });
      });
    },

    /** Scrolls to the top of a page, or to a rectangle on it. */
    reveal(page: number, rect?: Rect) {
      const pages = stack();
      if (!pages) return;
      const frame = pages.frame(page);
      const viewport = size();
      const target = { x: offset().x, y: frame.y - PAGE_GAP };
      if (rect) {
        const left = frame.x + rect.x * zoom();
        const width = rect.width * zoom();
        target.y = frame.y + rect.y * zoom() - viewport.height / 3;
        if (left < target.x || left + width > target.x + viewport.width) {
          target.x = left + width / 2 - viewport.width / 2;
        }
      }
      const near = Math.abs(target.y - offset().y) < 2 * viewport.height;
      const { y } = scrollTo(target, near && !reduceMotion());
      landing.set({ page, y });
    },

    attach: {
      root: (node: ViewRef) => (root = node),
      vertical: (node: ScrollRef) => (vertical = node),
      horizontal: (node: ScrollRef) => (horizontal = node),
      verticalRef: () => vertical,
      resize,
      wheel,
      pinch: (e: { delta: number; pagePosition: Point }) =>
        setZoom(zoom() * (1 + e.delta), pointer(e)),
      // A report from before the latest zoom describes content that no longer exists.
      scrolledY: (y: number, contentHeight: number) => {
        if (Math.abs(contentHeight - (stack()?.height ?? 0)) < 1) offset.set({ x: offset().x, y });
      },
      scrolledX: (x: number, contentWidth: number) => {
        if (Math.abs(contentWidth - (stack()?.width ?? 0)) < 1) offset.set({ x, y: offset().y });
      },
    },
  };
}

export type Viewer = ReturnType<typeof createViewer>;

/** The scrolling viewport. `children` draws a page into its frame; only pages near it are made. */
export function ViewerViewport(props: {
  viewer: Viewer;
  children: (page: Accessor<number>) => JSX.Element;
}) {
  const { stack, size, mountedPages, attach } = props.viewer;
  return (
    <View
      testID="viewport"
      ref={attach.root}
      class="min-h-0 min-w-0 flex-1 bg-canvas"
      onLayout={(e) => attach.resize(e.bounds.size)}
    >
      <If when={stack()}>
        {(pages) => (
          <>
            <Scroll
              testID="scroll-x"
              horizontal
              ref={attach.horizontal}
              class="absolute inset-0"
              onScroll={(e) => attach.scrolledX(e.offset.x, e.contentSize.width)}
            >
              <Scroll
                testID="scroll-y"
                ref={attach.vertical}
                scrollbar={false}
                style={{ width: pages().width, height: size().height }}
                onScroll={(e) => attach.scrolledY(e.offset.y, e.contentSize.height)}
              >
                <View
                  testID="page-stack"
                  style={{ width: pages().width, height: pages().height }}
                  // Takes Ctrl+wheel and sideways wheels, leaving vertical ones to the scroll view.
                  panActivation={{ activeOffsetX: 10 }}
                  onWheel={attach.wheel}
                  onPinch={attach.pinch}
                >
                  <Each of={mountedPages()}>
                    {(page) => (
                      <View
                        testID={`page-${page() + 1}`}
                        class="absolute bg-paper shadow-md"
                        style={{
                          left: pages().frame(page()).x,
                          top: pages().frame(page()).y,
                          width: pages().frame(page()).width,
                          height: pages().frame(page()).height,
                        }}
                      >
                        {props.children(page)}
                      </View>
                    )}
                  </Each>
                </View>
              </Scroll>
            </Scroll>
            <Scrollbar
              scroll={attach.verticalRef()}
              mode="always"
              class="absolute inset-y-0 right-0 w-2.5 p-0.5"
              thumbClass="w-full rounded-full bg-muted-foreground/70 hover:bg-muted-foreground"
            />
          </>
        )}
      </If>
    </View>
  );
}
