import { type Accessor, signal, View } from "nsh";
import { contains, type Point, type Rect, rectBetween } from "./geometry";
import { nearestSpan, type PageLayout, type PdfLink } from "./pdf";

export type Mode = "select" | "crop";
export type SpanRange = { anchor: number; focus: number };
export type Highlight = { rect: Rect; active: boolean };

const DRAG_THRESHOLD = 4;

/** What is drawn over a page, and the gestures on it. Everything is in page points. */
export function PageLayer(props: {
  page: Accessor<number>;
  zoom: number;
  mode: Mode;
  highlights: Highlight[];
  selection: Rect[];
  crop: Rect | null;
  layout: () => PageLayout;
  onSelect: (range: SpanRange | null) => void;
  onCropChange: (area: Rect | null) => void;
  onCrop: (area: Rect) => void;
  onLink: (link: PdfLink) => void;
}) {
  const hoveringLink = signal(false);
  let start: Point | null = null;
  let dragged = false;

  const linkAt = (point: Point) => props.layout().links.find((link) => contains(link, point));
  const toPage = (x: number, y: number): Point => ({ x: x / props.zoom, y: y / props.zoom });
  const box = (rect: Rect) => ({
    position: "absolute" as const,
    left: rect.x * props.zoom,
    top: rect.y * props.zoom,
    width: rect.width * props.zoom,
    height: rect.height * props.zoom,
  });

  const drag = (point: Point) => {
    if (!start) return;
    dragged ||= Math.hypot(point.x - start.x, point.y - start.y) * props.zoom > DRAG_THRESHOLD;
    if (!dragged) return;
    if (props.mode === "crop") {
      props.onCropChange(rectBetween(start, point));
      return;
    }
    const { spans } = props.layout();
    if (spans.length > 0) {
      props.onSelect({ anchor: nearestSpan(spans, start), focus: nearestSpan(spans, point) });
    }
  };

  const finish = (point: Point) => {
    if (!start) return;
    drag(point);
    const from = start;
    start = null;
    if (props.mode === "crop") {
      if (dragged) props.onCrop(rectBetween(from, point));
      return;
    }
    if (dragged) return;
    const link = linkAt(point);
    if (link) {
      props.onLink(link);
      return;
    }
    const hit = props.layout().spans.findIndex((span) => contains(span, point));
    props.onSelect(hit < 0 ? null : { anchor: hit, focus: hit });
  };

  const cursor = () =>
    props.mode === "crop" ? "crosshair" : hoveringLink() ? "pointer" : "text";

  return (
    <View class="absolute inset-0">
      <Each of={props.highlights} key="index">
        {(highlight) => (
          <View
            testID="search-highlight"
            class={highlight().active ? "bg-match-active/50" : "bg-match/40"}
            style={box(highlight().rect)}
          />
        )}
      </Each>
      <Each of={props.selection} key="index">
        {(rect) => <View testID="selection-highlight" class="bg-selection/35" style={box(rect())} />}
      </Each>
      <If when={props.crop}>
        {(rect) => (
          <View testID="crop-outline" class="border border-crop bg-crop/15" style={box(rect())} />
        )}
      </If>
      <View
        testID={`page-input-${props.page() + 1}`}
        class="absolute inset-0"
        style={{ cursor: cursor() }}
        onTouchStart={(e) => {
          start = toPage(e.locationX, e.locationY);
          dragged = false;
          if (props.mode === "crop") props.onCropChange(null);
        }}
        onTouchMove={(e) => drag(toPage(e.locationX, e.locationY))}
        onTouchEnd={(e) => finish(toPage(e.locationX, e.locationY))}
        onTouchCancel={() => {
          start = null;
          if (props.mode === "crop") props.onCropChange(null);
        }}
        onMouseMove={(e) =>
          hoveringLink.set(!!linkAt(toPage(e.position.x, e.position.y)))
        }
        onMouseLeave={() => hoveringLink.set(false)}
      />
    </View>
  );
}
