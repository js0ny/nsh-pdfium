import {
  Clipboard,
  computed,
  host,
  Image,
  mount,
  openUrl,
  Scroll,
  type ScrollRef,
  signal,
  Text,
  View,
} from "nsh";
import { Button, Input } from "nsh/base";
import { PdfPage } from "nsh-pdf";
import {
  closePdf,
  contains,
  cropRegion,
  type CroppedRegion,
  type DocumentInfo,
  lineRects,
  nearestSpan,
  openPdf,
  pageLayout,
  type PageLayout,
  type PdfLink,
  type Point,
  type Rect,
  rectBetween,
  searchPdf,
  type SearchResults,
  spansText,
  type TocNode,
} from "./pdf";

const { document: requested } = host.params as { document?: string };
const INITIAL_DOCUMENT = requested ?? new URL("./sample.pdf", import.meta.url).href;
const ZOOM_LEVELS = [0.75, 1, 1.5] as const;
const CROP_SCALE = 3;
const DRAG_THRESHOLD = 4;
const PAGE_MARGIN = 24;

const EMPTY_LAYOUT: PageLayout = { width_pt: 0, height_pt: 0, spans: [], links: [] };
const NO_RESULTS: SearchResults = { matches: [], truncated: false };

type Mode = "select" | "crop";
type TocRow = { node: TocNode; depth: number; path: string };

const button =
  "rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-40";
const activeButton =
  "rounded-md border border-teal-500 bg-teal-500/20 px-2.5 py-1 text-xs font-medium text-teal-200";
const label = "text-xs font-semibold text-zinc-400";
const codeBlock =
  "select-text rounded-md border border-zinc-800 bg-zinc-950 p-2 font-mono text-xs text-zinc-300";

/** Pretty-printed JSON with each rectangle kept on one line. */
const formatCitation = (citation: object) =>
  JSON.stringify(citation, null, 2).replace(/\[[\d\s,.-]+\]/g, (rect) => rect.replace(/\s+/g, ""));

function App() {
  const doc = signal<DocumentInfo | null>(null);
  const error = signal("");
  const page = signal(0);
  const zoom = signal<number>(1);
  const mode = signal<Mode>("select");
  const tocOpen = signal(true);
  const collapsed = signal<ReadonlySet<string>>(new Set());
  const query = signal("");
  const activeMatch = signal(0);
  const selection = signal<{ anchor: number; focus: number } | null>(null);
  const cropDraft = signal<Rect | null>(null);
  const crop = signal<CroppedRegion | null>(null);
  const hoveredLink = signal<PdfLink | null>(null);
  const copied = signal("");

  let scroller: ScrollRef | undefined;
  let dragStart: Point | null = null;
  let dragged = false;

  const guard = <T,>(fallback: T, run: () => T): T => {
    try {
      return run();
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
      return fallback;
    }
  };

  const layout = computed(() => {
    const current = doc();
    return current ? guard(EMPTY_LAYOUT, () => pageLayout(current.doc_id, page())) : EMPTY_LAYOUT;
  });
  const results = computed(() => {
    const current = doc();
    const text = query().trim();
    return current && text
      ? guard(NO_RESULTS, () => searchPdf(current.doc_id, text))
      : NO_RESULTS;
  });
  const pageHighlights = computed(() =>
    results().matches.flatMap((match, index) =>
      match.page_index === page()
        ? match.rects.map((rect) => ({ rect, active: index === activeMatch() }))
        : [],
    ),
  );
  const selectedSpans = computed(() => {
    const range = selection();
    if (!range) return [];
    const start = Math.min(range.anchor, range.focus);
    return layout().spans.slice(start, Math.max(range.anchor, range.focus) + 1);
  });
  const citation = computed(() => {
    const current = doc();
    const spans = selectedSpans();
    if (!current || spans.length === 0) return null;
    return {
      type: "resource",
      uri: `${current.uri}#page=${page() + 1}`,
      locator: {
        page: page() + 1,
        rects: lineRects(spans).map((r) => [r.x, r.y, r.width, r.height].map(Math.round)),
      },
      inline_text: spansText(spans),
    };
  });
  const tocRows = computed(() => {
    const rows: TocRow[] = [];
    const visit = (nodes: TocNode[], depth: number, parent: string) =>
      nodes.forEach((node, index) => {
        const path = parent ? `${parent}-${index}` : `${index}`;
        rows.push({ node, depth, path });
        if (!collapsed().has(path)) visit(node.children, depth + 1, path);
      });
    visit(doc()?.outlines ?? [], 0, "");
    return rows;
  });

  const goTo = (target: number, y = 0) => {
    const last = (doc()?.page_count ?? 1) - 1;
    const next = Math.min(Math.max(target, 0), last);
    if (next !== page()) {
      page.set(next);
      selection.set(null);
      cropDraft.set(null);
      hoveredLink.set(null);
    }
    scroller?.scrollTo({ y: Math.max(0, y * zoom() - 120), animated: false });
  };

  const load = (path: string) => {
    error.set("");
    const opened = guard(null, () => openPdf(path));
    if (!opened) return;
    const previous = doc();
    query.set("");
    selection.set(null);
    cropDraft.set(null);
    crop.set(null);
    collapsed.set(new Set<string>());
    page.set(0);
    doc.set(opened);
    if (previous) closePdf(previous.doc_id);
  };

  const showMatch = (index: number) => {
    const { matches } = results();
    if (matches.length === 0) return;
    const next = (index + matches.length) % matches.length;
    activeMatch.set(next);
    goTo(matches[next].page_index, matches[next].rects[0]?.y);
  };

  const search = (text: string) => {
    query.set(text);
    showMatch(0);
  };

  const toggleSection = (path: string) =>
    collapsed.update((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  const followLink = (link: PdfLink) => {
    if (link.kind === "page") goTo(link.page_index);
    else void openUrl(link.uri).catch((err) => error.set(String(err)));
  };

  const copy = async (text: string, what: string) => {
    await Clipboard.writeText(text);
    copied.set(what);
    setTimeout(() => copied.set(""), 1500);
  };

  const toPage = (e: { locationX: number; locationY: number }): Point => ({
    x: e.locationX / zoom(),
    y: e.locationY / zoom(),
  });

  const beginDrag = (point: Point) => {
    dragStart = point;
    dragged = false;
    if (mode() === "crop") {
      cropDraft.set(null);
    }
  };

  const updateDrag = (point: Point) => {
    if (!dragStart) return;
    dragged ||= Math.hypot(point.x - dragStart.x, point.y - dragStart.y) * zoom() > DRAG_THRESHOLD;
    if (!dragged) return;
    if (mode() === "crop") {
      cropDraft.set(rectBetween(dragStart, point));
      return;
    }
    const { spans } = layout();
    if (spans.length > 0) {
      selection.set({ anchor: nearestSpan(spans, dragStart), focus: nearestSpan(spans, point) });
    }
  };

  const endDrag = (point: Point) => {
    if (!dragStart) return;
    updateDrag(point);
    dragStart = null;
    if (mode() === "crop") {
      const area = cropDraft();
      const current = doc();
      if (dragged && area && current) {
        crop.set(guard(null, () => cropRegion(current.doc_id, page(), area, CROP_SCALE)));
      }
      return;
    }
    if (dragged) return;
    const link = layout().links.find((candidate) => contains(candidate, point));
    if (link) {
      followLink(link);
      return;
    }
    const hit = layout().spans.findIndex((span) => contains(span, point));
    selection.set(hit < 0 ? null : { anchor: hit, focus: hit });
  };

  const cancelDrag = () => {
    dragStart = null;
    cropDraft.set(null);
  };

  const box = (rect: Rect) => ({
    position: "absolute" as const,
    left: rect.x * zoom(),
    top: rect.y * zoom(),
    width: rect.width * zoom(),
    height: rect.height * zoom(),
  });

  const cursor = () =>
    mode() === "crop" ? "crosshair" : hoveredLink() ? "pointer" : "text";

  const matchSummary = () => {
    const { matches, truncated } = results();
    if (!query().trim()) return "";
    if (matches.length === 0) return "No matches";
    return `${activeMatch() + 1} of ${matches.length}${truncated ? "+" : ""}`;
  };

  load(INITIAL_DOCUMENT);

  const toolbar = (
    <View class="flex-row flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-3 py-2">
      <Button testID="toggle-toc" onPress={() => tocOpen.update((open) => !open)} class={tocOpen() ? activeButton : button}>
        <Text>Contents</Text>
      </Button>
      <Text testID="document-title" class="line-clamp-1 min-w-0 flex-1 text-sm font-semibold text-zinc-100">
        {doc()?.title ?? doc()?.uri.split("/").pop() ?? "No document"}
      </Text>
      <Button testID="page-prev" disabled={page() === 0} onPress={() => goTo(page() - 1)} class={button}>
        <Text>Previous</Text>
      </Button>
      <Text testID="page-indicator" class="text-xs text-zinc-300">
        {`Page ${page() + 1} of ${doc()?.page_count ?? 0}`}
      </Text>
      <Button testID="page-next" disabled={page() + 1 >= (doc()?.page_count ?? 0)} onPress={() => goTo(page() + 1)} class={button}>
        <Text>Next</Text>
      </Button>
      <Each of={ZOOM_LEVELS}>
        {(level) => (
          <Button testID={`zoom-${level() * 100}`} selected={zoom() === level()} onPress={() => zoom.set(level())} class={zoom() === level() ? activeButton : button}>
            <Text>{`${level() * 100}%`}</Text>
          </Button>
        )}
      </Each>
      <Button testID="mode-select" selected={mode() === "select"} onPress={() => mode.set("select")} class={mode() === "select" ? activeButton : button}>
        <Text>Select text</Text>
      </Button>
      <Button testID="mode-crop" selected={mode() === "crop"} onPress={() => mode.set("crop")} class={mode() === "crop" ? activeButton : button}>
        <Text>Crop region</Text>
      </Button>
      <Input
        testID="search-input"
        value={query()}
        placeholder="Search document"
        onChange={(e) => search(e.value)}
        onSubmit={() => showMatch(activeMatch() + 1)}
        class="w-48 rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-100"
      />
      <Text testID="search-summary" class="w-20 text-xs text-zinc-400">{matchSummary()}</Text>
    </View>
  );

  const sidebar = (
    <Scroll class="w-60 flex-none border-r border-zinc-800 bg-zinc-900/60" contentClass="gap-4 p-3">
      <View class="gap-0.5">
        <Each of={tocRows()} key={(row) => row.path}>
          {(row) => (
            <View class="flex-row items-center gap-1" style={{ paddingLeft: row().depth * 14 }}>
              <If when={row().node.children.length > 0} else={<View class="w-5" />}>
                <Button
                  testID={`toc-toggle-${row().path}`}
                  accessibilityLabel={`Toggle ${row().node.title}`}
                  onPress={() => toggleSection(row().path)}
                  class="w-5 items-center rounded text-xs text-zinc-400 hover:bg-zinc-800"
                >
                  <Text>{collapsed().has(row().path) ? "+" : "−"}</Text>
                </Button>
              </If>
              <Button
                testID={`toc-${row().path}`}
                disabled={row().node.page_index == null}
                onPress={() => goTo(row().node.page_index ?? 0)}
                class="min-w-0 flex-1 rounded px-1.5 py-1 hover:bg-zinc-800"
              >
                <Text class={row().node.page_index === page() ? "line-clamp-1 text-sm text-teal-300" : "line-clamp-1 text-sm text-zinc-300"}>
                  {row().node.title}
                </Text>
              </Button>
            </View>
          )}
        </Each>
      </View>
      <If when={results().matches.length > 0}>
        <View class="gap-1">
          <Text class={label}>Search results</Text>
          <Each of={results().matches} key="index">
            {(match, index) => (
              <Button
                testID={`match-${index()}`}
                onPress={() => showMatch(index())}
                class={`gap-0.5 rounded-md px-2 py-1.5 hover:bg-zinc-800 ${index() === activeMatch() ? "bg-zinc-800" : ""}`}
              >
                <Text class="text-xs text-zinc-500">{`Page ${match().page_index + 1}`}</Text>
                <Text class="line-clamp-3 text-xs text-zinc-300">{match().excerpt}</Text>
              </Button>
            )}
          </Each>
        </View>
      </If>
    </Scroll>
  );

  const viewport = (
    <Scroll
      testID="viewport"
      ref={(node: ScrollRef) => {
        scroller = node;
      }}
      class="min-w-0 flex-1 bg-zinc-950"
    >
      <Scroll
        testID="viewport-horizontal"
        horizontal
        contentClass="grow items-center"
        contentStyle={{ padding: PAGE_MARGIN }}
      >
        <If when={doc()}>
          {(current) => (
            <View
              testID="page-surface"
              class="flex-none bg-white"
              style={{ width: layout().width_pt * zoom(), height: layout().height_pt * zoom() }}
            >
              <PdfPage docId={current().doc_id} pageIndex={page()} zoom={zoom()} />
              <Each of={pageHighlights()} key="index">
                {(highlight) => (
                  <View
                    testID="search-highlight"
                    class={highlight().active ? "bg-orange-400/50" : "bg-yellow-300/40"}
                    style={box(highlight().rect)}
                  />
                )}
              </Each>
              <Each of={lineRects(selectedSpans())} key="index">
                {(rect) => <View testID="selection-highlight" class="bg-sky-400/35" style={box(rect())} />}
              </Each>
              <If when={cropDraft()}>
                {(rect) => (
                  <View testID="crop-outline" class="border border-teal-500 bg-teal-400/15" style={box(rect())} />
                )}
              </If>
              <View
                testID="interaction-layer"
                class="absolute inset-0"
                style={{ cursor: cursor() }}
                onTouchStart={(e) => beginDrag(toPage(e))}
                onTouchMove={(e) => updateDrag(toPage(e))}
                onTouchEnd={(e) => endDrag(toPage(e))}
                onTouchCancel={cancelDrag}
                onMouseMove={(e) => {
                  const point = { x: e.position.x / zoom(), y: e.position.y / zoom() };
                  hoveredLink.set(layout().links.find((link) => contains(link, point)) ?? null);
                }}
              />
            </View>
          )}
        </If>
      </Scroll>
    </Scroll>
  );

  const inspector = (
    <Scroll class="w-72 flex-none border-l border-zinc-800 bg-zinc-900/60" contentClass="gap-5 p-3">
      <View class="gap-2">
        <Text class={label}>Selected text</Text>
        <If
          when={citation()}
          else={<Text class="text-xs text-zinc-500">Click a word or drag across the page in Select text mode.</Text>}
        >
          {(resource) => (
            <View class="gap-2">
              <Text testID="selected-text" class="select-text text-sm text-zinc-100">{resource().inline_text}</Text>
              <View class="flex-row gap-2">
                <Button testID="copy-text" onPress={() => void copy(resource().inline_text, "Text copied")} class={button}>
                  <Text>Copy text</Text>
                </Button>
                <Button testID="copy-citation" onPress={() => void copy(JSON.stringify(resource()), "Citation copied")} class={button}>
                  <Text>Copy citation</Text>
                </Button>
              </View>
              <Text testID="citation" class={codeBlock}>{formatCitation(resource())}</Text>
            </View>
          )}
        </If>
        <Text testID="copied" class="text-xs text-teal-300">{copied()}</Text>
      </View>
      <View class="gap-2">
        <Text class={label}>Cropped region</Text>
        <If
          when={crop()}
          else={<Text class="text-xs text-zinc-500">Choose Crop region, then drag a rectangle around a figure.</Text>}
        >
          {(region) => (
            <View class="gap-2">
              <Image
                testID="crop-preview"
                src={region().data_uri}
                class="w-full rounded-md bg-white object-contain"
                style={{ aspectRatio: region().width_px / region().height_px }}
              />
              <Text testID="crop-size" class="text-xs text-zinc-400">
                {`${region().width_px} × ${region().height_px} px`}
              </Text>
              <Text testID="crop-text" class={codeBlock}>
                {region().extracted_text || "No text in this region"}
              </Text>
              <Text testID="crop-citation" class="select-text font-mono text-xs text-zinc-500">{region().citation}</Text>
            </View>
          )}
        </If>
      </View>
    </Scroll>
  );

  return (
    <View class="flex-1 bg-zinc-950" onFileDrop={(e) => e.uris[0] && load(e.uris[0])}>
      {toolbar}
      <If when={error()}>
        <Text testID="error" class="bg-red-950 px-3 py-2 text-xs text-red-200">{error()}</Text>
      </If>
      <View class="min-h-0 flex-1 flex-row">
        <If when={tocOpen()}>{sidebar}</If>
        {viewport}
        {inspector}
      </View>
    </View>
  );
}

mount(App);
