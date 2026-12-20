import { type App, describe, expect, open, test } from "nsh/test";

// Headless apps see `asset:/` URLs relative to their entry; a test file's own URL has its full path.
const SAMPLE = new URL("./sample.pdf", import.meta.url.replace("asset:", "file:")).href;
const OPEN_OPTS = {
  width: 1400,
  height: 1000,
  platform: "linux" as const,
  host: { params: { document: SAMPLE } },
};
const PAGE = { width: 595.28, height: 841.89 };
const PAGE_GAP = 20;

type Point = { x: number; y: number };
type Box = Point & { width: number; height: number };

const box = (app: App, selector: string): Box => app.layout(selector)!;
const zoomOf = (app: App, page: number) => box(app, `id:page-${page}`).width / PAGE.width;
const near = (actual: number, expected: number, tolerance = 1) =>
  expect(Math.abs(actual - expected)).toBeLessThan(tolerance);

/** The page point under a point of the viewport. */
function pointUnder(app: App, page: number, at: Point): Point {
  const viewport = box(app, "id:viewport");
  const frame = box(app, `id:page-${page}`);
  const zoom = zoomOf(app, page);
  return { x: (viewport.x + at.x - frame.x) / zoom, y: (viewport.y + at.y - frame.y) / zoom };
}

/** Drags between two page points, or clicks where both are the same. */
async function dragOnPage(app: App, page: number, from: Point, to: Point) {
  const zoom = zoomOf(app, page);
  const scaled = (p: Point) => ({ x: p.x * zoom, y: p.y * zoom });
  const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  await app.touch([
    {
      id: 1,
      actions: [
        { type: "down", target: `id:page-input-${page}`, position: scaled(from) },
        { type: "move", position: scaled(middle) },
        { type: "move", position: scaled(to) },
        { type: "up" },
      ],
    },
  ]);
}

async function setZoom(app: App, percent: string) {
  await app.clear("id:zoom-input");
  await app.type("id:zoom-input", percent);
  await app.submit("id:zoom-input");
}

const openSample = (options = {}) => open("./App.tsx", { ...OPEN_OPTS, ...options });
const showsPage = (app: App, page: number) =>
  app.waitUntil(() => app.texts().includes(`Page ${page} of 3`));

describe("continuous scrolling", () => {
  test("stacks exactly scaled pages and tracks the current one", async () => {
    const app = await openSample();
    expect(app.shows("id:error")).toBe(false);
    expect(app.texts()).toContain("Structured Documents, Native Views");
    await setZoom(app, "100");
    expect(app.texts()).toContain("Page 1 of 3");
    const first = box(app, "id:page-1");
    const second = box(app, "id:page-2");
    near(first.height, PAGE.height);
    near(second.y - first.y - first.height, PAGE_GAP);

    await app.scroll("id:scroll-y", 300);
    expect(app.texts()).toContain("Page 1 of 3");
    await app.wheel("id:viewport", { x: 0, y: 300 });
    expect(app.texts()).toContain("Page 2 of 3");
    await app.scroll("id:scroll-y", 5000);
    expect(app.texts()).toContain("Page 3 of 3");
    const viewport = box(app, "id:viewport");
    const last = box(app, "id:page-3");
    near(last.y + last.height + PAGE_GAP, viewport.y + viewport.height);
  });

  test("keeps only pages near the viewport", async () => {
    const app = await openSample();
    await setZoom(app, "300");
    expect(app.count("id:page-1")).toBe(1);
    expect(app.count("id:page-3")).toBe(0);
    await app.scroll("id:scroll-y", 10000);
    expect(app.count("id:page-1")).toBe(0);
    expect(app.count("id:page-3")).toBe(1);
  });

  test("jumps to outline entries and internal links", async () => {
    const app = await openSample();
    const atTop = (page: number) =>
      near(box(app, `id:page-${page}`).y - box(app, "id:viewport").y, PAGE_GAP);
    await setZoom(app, "137");

    await app.press("id:toc-1-0");
    await showsPage(app, 2);
    await app.waitUntil(() => box(app, "id:page-2").y - box(app, "id:viewport").y < PAGE_GAP + 1);
    atTop(2);

    await app.press("id:toc-0");
    await app.waitUntil(() => app.count("id:page-1") === 1 && box(app, "id:page-1").y > 0);
    await showsPage(app, 1);
    const link = { x: 80, y: 346 };
    await dragOnPage(app, 1, link, link);
    await app.waitUntil(() => box(app, "id:page-2").y - box(app, "id:viewport").y < PAGE_GAP + 1);
    atTop(2);

    // At a zoom that shows every page at once, the page asked for is the current one.
    await setZoom(app, "25");
    await app.press("id:toc-2");
    expect(app.texts()).toContain("Page 3 of 3");

    expect(app.shows("id:toc-1-0")).toBe(true);
    await app.press("id:toc-toggle-1");
    expect(app.shows("id:toc-1-0")).toBe(false);
    await app.press("id:toggle-toc");
    expect(app.shows("id:toc-0")).toBe(false);
  });

  test("brings a search match into view in both axes", async () => {
    const app = await openSample({ width: 1100 });
    await setZoom(app, "263");
    await app.type("id:search-input", "labels inside");
    expect(app.texts()).toContain("1 of 1");
    const visible = () => {
      if (app.count("id:search-highlight") !== 1) return false;
      const viewport = box(app, "id:viewport");
      const match = box(app, "id:search-highlight");
      return (
        match.x >= viewport.x &&
        match.x + match.width <= viewport.x + viewport.width &&
        match.y >= viewport.y &&
        match.y + match.height <= viewport.y + viewport.height
      );
    };
    await app.waitUntil(visible);
    expect(app.texts()).toContain("Page 2 of 3");

    await app.clear("id:search-input");
    await app.type("id:search-input", "bounding box");
    expect(app.texts()).toContain("1 of 2");
    await app.press("id:match-1");
    expect(app.texts()).toContain("2 of 2");
    await showsPage(app, 3);
    await app.waitUntil(() => app.count("id:search-highlight") === 2);

    await app.clear("id:search-input");
    await app.type("id:search-input", "absent phrase");
    expect(app.texts()).toContain("No matches");
    expect(app.count("id:search-highlight")).toBe(0);
  });
});

describe("zoom", () => {
  test("fits the width as the viewport changes, or the whole page", async () => {
    const app = await openSample();
    const fitsWidth = () =>
      near(box(app, "id:page-1").width, box(app, "id:viewport").width - 2 * PAGE_GAP);
    fitsWidth();
    await app.setViewport(1240, 900);
    fitsWidth();
    await app.press("id:toggle-toc");
    fitsWidth();

    await app.press("id:fit-page");
    const viewport = box(app, "id:viewport");
    const page = box(app, "id:page-1");
    near(page.height, viewport.height - 2 * PAGE_GAP);
    near(page.x + page.width / 2, viewport.x + viewport.width / 2);
  });

  test("takes any percentage, steps and clamps", async () => {
    const app = await openSample();
    const percentIs = (percent: number) => near(zoomOf(app, 1) * 100, percent, 0.1);
    await setZoom(app, "137");
    percentIs(137);
    await app.press("id:zoom-in");
    percentIs(140);
    await app.press("id:zoom-out");
    percentIs(135);
    await setZoom(app, "112.6");
    percentIs(112.6);
    await setZoom(app, "1000");
    percentIs(400);
    expect(app.enabled("id:zoom-in")).toBe(false);
    await setZoom(app, "nonsense");
    percentIs(400);
    await setZoom(app, "3");
    percentIs(25);
    expect(app.enabled("id:zoom-out")).toBe(false);
  });

  test("zooms around the pointer with Ctrl and the wheel", async () => {
    const app = await openSample();
    await setZoom(app, "137");
    await app.scroll("id:scroll-y", 1300);
    const viewport = box(app, "id:viewport");
    const pointer = { x: viewport.width / 2, y: viewport.height / 2 };
    const before = pointUnder(app, 2, pointer);

    await app.keyboard.down("ctrl");
    for (let turn = 0; turn < 6; turn++) await app.wheel("id:viewport", { x: 0, y: -40 });
    await app.keyboard.up("ctrl");
    const zoomed = zoomOf(app, 2);
    expect(zoomed).toBeGreaterThan(1.6);
    const after = pointUnder(app, 2, pointer);
    near(after.x, before.x);
    near(after.y, before.y);

    await app.wheel("id:viewport", { x: 0, y: 100 });
    near(zoomOf(app, 2), zoomed, 1e-6);
    near(pointUnder(app, 2, pointer).y, after.y + 100 / zoomed);
  });

  test("scrolls sideways to both edges of a page wider than the viewport", async () => {
    const app = await openSample({ width: 1100 });
    await setZoom(app, "173");
    const viewport = box(app, "id:viewport");
    await app.scroll("id:scroll-x", -2000);
    near(box(app, "id:page-1").x - viewport.x, PAGE_GAP);
    await app.wheel("id:viewport", { x: 2000, y: 0 });
    const page = box(app, "id:page-1");
    near(page.x + page.width + PAGE_GAP, viewport.x + viewport.width);
  });
});

describe("page coordinates", () => {
  test("selects and cites text", async () => {
    const app = await openSample();
    const word = { x: 80, y: 90 };
    await dragOnPage(app, 1, word, word);
    expect(app.texts()).toContain("Structured");

    await dragOnPage(app, 1, { x: 66, y: 137 }, { x: 110, y: 155 });
    expect(app.count("id:selection-highlight")).toBe(2);
    await app.press("id:copy-citation");
    const citation = JSON.parse(app.clipboard()!);
    expect(citation.uri).toMatch(/^file:\/\/\/.*sample\.pdf#page=1$/);
    expect(citation.locator.rects).toHaveLength(2);
    expect(citation.inline_text).toMatch(
      /^A page is more than a picture\. .*\nheading can$/,
    );
  });

  test("stay exact on a later page, scrolled both ways at an arbitrary zoom", async () => {
    const app = await openSample({ width: 1100 });
    await setZoom(app, "137");
    await app.press("id:toc-1");
    await showsPage(app, 2);
    await setZoom(app, "213.7");
    await app.scroll("id:scroll-x", 150);
    const zoom = zoomOf(app, 2);
    near(zoom, 2.137, 1e-3);
    expect(box(app, "id:page-2").x).toBeLessThan(box(app, "id:viewport").x);

    await dragOnPage(app, 2, { x: 70, y: 126 }, { x: 150, y: 126 });
    await app.press("id:copy-citation");
    const citation = JSON.parse(app.clipboard()!);
    expect(citation.locator.page).toBe(2);
    expect(citation.inline_text).toBe("The figure below is");
    const [x, y, width, height] = citation.locator.rects[0];
    const page = box(app, "id:page-2");
    const highlight = box(app, "id:selection-highlight");
    near(highlight.x, page.x + x * zoom, zoom);
    near(highlight.y, page.y + y * zoom, zoom);
    near(highlight.width, width * zoom, 2 * zoom);
    near(highlight.height, height * zoom, 2 * zoom);

    await app.press("id:mode-crop");
    const area = { x: 60, y: 248, width: 302, height: 56 };
    await dragOnPage(app, 2, area, { x: area.x + area.width, y: area.y + area.height });
    expect(app.texts()).toContain("906 × 168 px");
    expect(app.texts().some((text) => /^Parse\s+Extract$/.test(text))).toBe(true);
    expect(app.texts().some((text) => text.endsWith("sample.pdf#page=2"))).toBe(true);
    const outline = box(app, "id:crop-outline");
    near(outline.x, page.x + area.x * zoom);
    near(outline.y, page.y + area.y * zoom);
    near(outline.width, area.width * zoom);

    // The outline stays on the figure when the zoom changes under it.
    await setZoom(app, "87.3");
    const moved = box(app, "id:crop-outline");
    near(moved.x, box(app, "id:page-2").x + area.x * 0.873);
    near(moved.height, area.height * 0.873);
  });

  test("reports an unreadable file and keeps the current document", async () => {
    const app = await openSample();
    await app.dropFiles("id:viewport", ["file:///no/such/file.pdf"]);
    expect(app.texts().some((text) => text.includes("cannot open"))).toBe(true);
    expect(app.texts()).toContain("Page 1 of 3");
  });
});
