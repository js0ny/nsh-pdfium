import { Clipboard, computed, host, Image, keymap, mount, openUrl, Scroll, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { PdfPage } from "nsh-pdfium";
import { MAX_ZOOM, MIN_ZOOM, type Rect } from "./geometry";
import chevronRight from "./icons/chevron-right.svg";
import contents from "./icons/contents.svg";
import minus from "./icons/minus.svg";
import plus from "./icons/plus.svg";
import { type Highlight, type Mode, PageLayer, type SpanRange } from "./page-layer";
import {
  closePdf,
  cropRegion,
  type CroppedRegion,
  lineRects,
  openPdf,
  pageLayout,
  type PageLayout,
  type PdfLink,
  searchPdf,
  type SearchResults,
  spansText,
  type TocNode,
} from "./pdf";
import { Button, Code, IconButton, RowButton, SectionTitle, Slider, TextField } from "./ui";
import { createViewer, type Viewer, ViewerViewport } from "./viewer";

const { document: requested } = host.params as { document?: string };
const INITIAL_DOCUMENT = requested ?? new URL("./sample.pdf", import.meta.url).href;
const CROP_SCALE = 3;

const EMPTY_LAYOUT: PageLayout = { width_pt: 0, height_pt: 0, spans: [], links: [] };
const NO_RESULTS: SearchResults = { matches: [], truncated: false };

type TocRow = { node: TocNode; depth: number; path: string };

/** Pretty-printed JSON with each rectangle kept on one line. */
const formatCitation = (citation: object) =>
  JSON.stringify(citation, null, 2).replace(/\[[\d\s,.-]+\]/g, (rect) => rect.replace(/\s+/g, ""));

function ZoomControls(props: { viewer: Viewer }) {
  const { zoom, zoomMode, setZoom, stepZoom } = props.viewer;
  const draft = signal<string | null>(null);
  const percent = () => String(Math.round(zoom() * 1000) / 10);

  const commit = () => {
    const value = Number.parseFloat(draft() ?? "");
    draft.set(null);
    if (Number.isFinite(value)) setZoom(value / 100);
  };

  return (
    <View class="flex-row items-center gap-1.5">
      <IconButton testID="zoom-out" label="Zoom out" icon={minus} disabled={zoom() <= MIN_ZOOM} onPress={() => stepZoom(-1)} />
      <View class="w-28">
        <Slider
          testID="zoom-slider"
          accessibilityLabel="Zoom"
          min={MIN_ZOOM}
          max={MAX_ZOOM}
          step={0}
          scale="logarithmic"
          value={zoom()}
          onChange={({ value }) => typeof value === "number" && setZoom(value)}
        />
      </View>
      <IconButton testID="zoom-in" label="Zoom in" icon={plus} disabled={zoom() >= MAX_ZOOM} onPress={() => stepZoom(1)} />
      <TextField
        testID="zoom-input"
        accessibilityLabel="Zoom percentage"
        value={draft() ?? percent()}
        onChange={(e) => draft.set(e.value)}
        onSubmit={commit}
        onBlur={commit}
        class="w-14 text-right"
      />
      <Text class="text-xs text-muted-foreground">%</Text>
      <Button testID="fit-width" label="Fit width" selected={zoomMode() === "width"} onPress={() => setZoom("width")} />
      <Button testID="fit-page" label="Fit page" selected={zoomMode() === "page"} onPress={() => setZoom("page")} />
    </View>
  );
}

function App() {
  const viewer = createViewer();
  const { document: doc, currentPage } = viewer;
  const error = signal("");
  const mode = signal<Mode>("select");
  const tocOpen = signal(true);
  const collapsed = signal<ReadonlySet<string>>(new Set());
  const query = signal("");
  const results = signal(NO_RESULTS);
  const searching = signal(false);
  const activeMatch = signal(0);
  const selection = signal<({ page: number } & SpanRange) | null>(null);
  const cropDraft = signal<{ page: number; rect: Rect } | null>(null);
  const crop = signal<CroppedRegion | null>(null);
  const copied = signal("");

  const layouts = new Map<number, PageLayout>();
  let searchTurn = 0;

  const report = (err: unknown) => error.set(err instanceof Error ? err.message : String(err));
  const guard = <T,>(fallback: T, run: () => T): T => {
    try {
      return run();
    } catch (err) {
      report(err);
      return fallback;
    }
  };

  const layoutOf = (page: number): PageLayout => {
    const current = doc();
    const known = layouts.get(page);
    if (known || !current) return known ?? EMPTY_LAYOUT;
    const layout = guard(EMPTY_LAYOUT, () => pageLayout(current.doc_id, page));
    layouts.set(page, layout);
    return layout;
  };

  const highlights = computed(() => {
    const pages = new Map<number, Highlight[]>();
    results().matches.forEach((match, index) => {
      const onPage = pages.get(match.page_index) ?? [];
      onPage.push(...match.rects.map((rect) => ({ rect, active: index === activeMatch() })));
      pages.set(match.page_index, onPage);
    });
    return pages;
  });
  const selected = computed(() => {
    const range = selection();
    if (!range) return null;
    const start = Math.min(range.anchor, range.focus);
    const end = Math.max(range.anchor, range.focus) + 1;
    const spans = layoutOf(range.page).spans.slice(start, end);
    return spans.length > 0 ? { page: range.page, spans, rects: lineRects(spans) } : null;
  });
  const citation = computed(() => {
    const current = doc();
    const text = selected();
    if (!current || !text) return null;
    return {
      type: "resource",
      uri: `${current.uri}#page=${text.page + 1}`,
      locator: {
        page: text.page + 1,
        rects: text.rects.map((r) => [r.x, r.y, r.width, r.height].map(Math.round)),
      },
      inline_text: spansText(text.spans),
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

  const load = (path: string) => {
    error.set("");
    const opened = guard(null, () => openPdf(path));
    if (!opened) return;
    const previous = doc();
    layouts.clear();
    void search("");
    selection.set(null);
    cropDraft.set(null);
    crop.set(null);
    collapsed.set(new Set<string>());
    viewer.show(opened);
    if (previous) closePdf(previous.doc_id);
  };

  const showMatch = (index: number) => {
    const { matches } = results();
    if (matches.length === 0) return;
    const next = (index + matches.length) % matches.length;
    activeMatch.set(next);
    viewer.reveal(matches[next].page_index, matches[next].rects[0]);
  };

  const search = async (text: string) => {
    const current = doc();
    const turn = ++searchTurn;
    const wanted = text.trim();
    query.set(text);
    searching.set(!!current && !!wanted);
    if (!current || !wanted) {
      results.set(NO_RESULTS);
      return;
    }
    try {
      const found = await searchPdf(current.doc_id, wanted);
      if (turn !== searchTurn) return;
      results.set(found);
      showMatch(0);
    } catch (err) {
      if (turn !== searchTurn) return;
      results.set(NO_RESULTS);
      report(err);
    }
    searching.set(false);
  };

  const toggleSection = (path: string) =>
    collapsed.update((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  const followLink = (link: PdfLink) => {
    if (link.kind === "page") viewer.reveal(link.page_index);
    else void openUrl(link.uri).catch((err) => error.set(String(err)));
  };

  const cropPage = async (page: number, area: Rect) => {
    const current = doc();
    if (!current) return;
    try {
      const region = await cropRegion(current.doc_id, page, area, CROP_SCALE);
      if (doc() === current) crop.set(region);
    } catch (err) {
      if (doc() === current) report(err);
    }
  };

  const copy = async (text: string, what: string) => {
    await Clipboard.writeText(text);
    copied.set(what);
    setTimeout(() => copied.set(""), 1500);
  };

  const matchSummary = () => {
    const { matches, truncated } = results();
    if (!query().trim()) return "";
    if (searching()) return "Searching…";
    if (matches.length === 0) return "No matches";
    return `${activeMatch() + 1} of ${matches.length}${truncated ? "+" : ""}`;
  };

  keymap.bind({
    "mod+=": () => viewer.stepZoom(1),
    "mod+-": () => viewer.stepZoom(-1),
    "mod+0": () => viewer.setZoom("width"),
  });

  load(INITIAL_DOCUMENT);

  const toolbar = (
    <View class="flex-row flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-background px-3 py-2">
      <View class="min-w-40 flex-1 flex-row items-center gap-2">
        <IconButton testID="toggle-toc" label="Contents" icon={contents} selected={tocOpen()} onPress={() => tocOpen.update((open) => !open)} />
        <Text testID="document-title" class="line-clamp-1 min-w-0 flex-1 text-sm font-semibold text-foreground">
          {doc()?.title ?? doc()?.uri.split("/").pop() ?? "No document"}
        </Text>
      </View>
      <Text testID="page-indicator" class="text-xs text-muted-foreground">
        {`Page ${currentPage() + 1} of ${doc()?.page_count ?? 0}`}
      </Text>
      <ZoomControls viewer={viewer} />
      <View class="flex-row items-center gap-1.5">
        <Button testID="mode-select" label="Select text" selected={mode() === "select"} onPress={() => mode.set("select")} />
        <Button testID="mode-crop" label="Crop region" selected={mode() === "crop"} onPress={() => mode.set("crop")} />
      </View>
      <View class="flex-row items-center gap-2">
        <TextField
          testID="search-input"
          accessibilityLabel="Search document"
          value={query()}
          placeholder="Search document"
          onChange={(e) => void search(e.value)}
          onSubmit={() => showMatch(activeMatch() + 1)}
          class="w-44"
        />
        <Text testID="search-summary" class="w-16 text-xs text-muted-foreground">{matchSummary()}</Text>
      </View>
    </View>
  );

  const sidebar = (
    <Scroll class="w-60 flex-none border-r border-border bg-background" contentClass="gap-4 p-3">
      <View class="gap-0.5">
        <Each of={tocRows()} key={(row) => row.path}>
          {(row) => (
            <View class="flex-row items-center gap-1" style={{ paddingLeft: row().depth * 14 }}>
              <If when={row().node.children.length > 0} else={<View class="w-7" />}>
                <IconButton
                  testID={`toc-toggle-${row().path}`}
                  label={`Toggle ${row().node.title}`}
                  variant="ghost"
                  icon={chevronRight}
                  iconClass={collapsed().has(row().path) ? "" : "rotate-90"}
                  onPress={() => toggleSection(row().path)}
                />
              </If>
              <RowButton
                testID={`toc-${row().path}`}
                disabled={row().node.page_index == null}
                selected={row().node.page_index === currentPage()}
                onPress={() => viewer.reveal(row().node.page_index ?? 0)}
              >
                <Text class="line-clamp-1 text-sm">{row().node.title}</Text>
              </RowButton>
            </View>
          )}
        </Each>
      </View>
      <If when={results().matches.length > 0}>
        <View class="gap-1">
          <SectionTitle>Search results</SectionTitle>
          <Each of={results().matches} key="index">
            {(match, index) => (
              <View class="flex-row">
                <RowButton testID={`match-${index()}`} selected={index() === activeMatch()} onPress={() => showMatch(index())}>
                  <Text class="text-xs text-muted-foreground">{`Page ${match().page_index + 1}`}</Text>
                  <Text class="line-clamp-3 text-xs">{match().excerpt}</Text>
                </RowButton>
              </View>
            )}
          </Each>
        </View>
      </If>
    </Scroll>
  );

  const viewport = (
    <ViewerViewport viewer={viewer}>
      {(page) => (
        <>
          <PdfPage docId={doc()?.doc_id ?? ""} pageIndex={page()} zoom={viewer.zoom()} />
          <PageLayer
            page={page}
            zoom={viewer.zoom()}
            mode={mode()}
            highlights={highlights().get(page()) ?? []}
            selection={selected()?.page === page() ? (selected()?.rects ?? []) : []}
            crop={cropDraft()?.page === page() ? (cropDraft()?.rect ?? null) : null}
            layout={() => layoutOf(page())}
            onSelect={(range) => selection.set(range && { page: page(), ...range })}
            onCropChange={(rect) => cropDraft.set(rect && { page: page(), rect })}
            onCrop={(area) => void cropPage(page(), area)}
            onLink={followLink}
          />
        </>
      )}
    </ViewerViewport>
  );

  const inspector = (
    <Scroll class="w-72 flex-none border-l border-border bg-background" contentClass="gap-5 p-3">
      <View class="gap-2">
        <SectionTitle>Selected text</SectionTitle>
        <If
          when={citation()}
          else={<Text class="text-xs text-muted-foreground">Click a word or drag across the page in Select text mode.</Text>}
        >
          {(resource) => (
            <View class="gap-2">
              <Text testID="selected-text" class="select-text text-sm text-foreground">{resource().inline_text}</Text>
              <View class="flex-row gap-2">
                <Button testID="copy-text" label="Copy text" onPress={() => void copy(resource().inline_text, "Text copied")} />
                <Button testID="copy-citation" label="Copy citation" onPress={() => void copy(JSON.stringify(resource()), "Citation copied")} />
              </View>
              <Code testID="citation">{formatCitation(resource())}</Code>
            </View>
          )}
        </If>
        <Text testID="copied" class="text-xs text-primary">{copied()}</Text>
      </View>
      <View class="gap-2">
        <SectionTitle>Cropped region</SectionTitle>
        <If
          when={crop()}
          else={<Text class="text-xs text-muted-foreground">Choose Crop region, then drag a rectangle around a figure.</Text>}
        >
          {(region) => (
            <View class="gap-2">
              <Image
                testID="crop-preview"
                src={region().data_uri}
                class="w-full rounded-md bg-paper object-contain"
                style={{ aspectRatio: region().width_px / region().height_px }}
              />
              <Text testID="crop-size" class="text-xs text-muted-foreground">
                {`${region().width_px} × ${region().height_px} px`}
              </Text>
              <Code testID="crop-text">{region().extracted_text || "No text in this region"}</Code>
              <Text testID="crop-citation" class="select-text font-mono text-xs text-muted-foreground">{region().citation}</Text>
            </View>
          )}
        </If>
      </View>
    </Scroll>
  );

  return (
    <View class="flex-1 bg-background" onFileDrop={(e) => e.uris[0] && load(e.uris[0])}>
      {toolbar}
      <If when={error()}>
        <Text testID="error" class="bg-destructive/15 px-3 py-2 text-xs text-destructive">{error()}</Text>
      </If>
      <View class="min-h-0 flex-1 flex-row">
        <If when={tocOpen()}>{sidebar}</If>
        {viewport}
        {inspector}
      </View>
    </View>
  );
}

mount(() => (
  <Window
    id="main"
    title="PDF Viewer"
    defaultSize={{ width: 1400, height: 900 }}
    minSize={{ width: 960, height: 600 }}
  >
    <App />
  </Window>
));
