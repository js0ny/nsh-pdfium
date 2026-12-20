import { type App, describe, expect, open, test } from "nsh/test";

// Headless apps see `asset:/` URLs relative to their entry; a test file's own URL has its full path.
const SAMPLE = new URL("./sample.pdf", import.meta.url.replace("asset:", "file:")).href;
const OPEN_OPTS = {
  width: 1400,
  height: 1000,
  platform: "linux" as const,
  host: { params: { document: SAMPLE } },
};
const PAGE_HEIGHT = 841.89;

type Point = { x: number; y: number };

async function dragOnPage(app: App, from: Point, to: Point) {
  const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  await app.touch([
    {
      id: 1,
      actions: [
        { type: "down", target: "id:interaction-layer", position: from },
        { type: "move", position: middle },
        { type: "move", position: to },
        { type: "up" },
      ],
    },
  ]);
}

describe("nsh-pdf example", () => {
  test("opens the document and navigates by outline, buttons and links", async () => {
    const app = await open("./App.tsx", OPEN_OPTS);
    expect(app.shows("id:error")).toBe(false);
    expect(app.texts()).toContain("Structured Documents, Native Views");
    expect(app.texts()).toContain("Page 1 of 3");

    await app.press("id:toc-2-0");
    expect(app.texts()).toContain("Page 3 of 3");
    expect(app.enabled("id:page-next")).toBe(false);
    await app.press("id:page-prev");
    expect(app.texts()).toContain("Page 2 of 3");

    await app.press("id:toc-0");
    const link = { x: 80, y: 346 };
    await dragOnPage(app, link, link);
    expect(app.texts()).toContain("Page 2 of 3");

    expect(app.shows("id:toc-1-0")).toBe(true);
    await app.press("id:toc-toggle-1");
    expect(app.shows("id:toc-1-0")).toBe(false);
    await app.press("id:toggle-toc");
    expect(app.shows("id:toc-0")).toBe(false);
  });

  test("zooms the page surface in logical points", async () => {
    const app = await open("./App.tsx", OPEN_OPTS);
    const height = () => app.layout("id:page-surface")!.height;
    expect(Math.abs(height() - PAGE_HEIGHT)).toBeLessThan(1);
    await app.press("id:zoom-150");
    expect(Math.abs(height() - PAGE_HEIGHT * 1.5)).toBeLessThan(1);

    await app.press("id:zoom-75");
    const viewport = app.layout("id:viewport")!;
    const surface = app.layout("id:page-surface")!;
    const centre = (view: { x: number; width: number }) => view.x + view.width / 2;
    expect(Math.abs(centre(viewport) - centre(surface))).toBeLessThan(1);
    expect(Math.abs(height() - PAGE_HEIGHT * 0.75)).toBeLessThan(1);
  });

  test("scrolls sideways to both edges of a page wider than the viewport", async () => {
    const app = await open("./App.tsx", { ...OPEN_OPTS, width: 1100 });
    await app.press("id:zoom-150");
    const viewport = app.layout("id:viewport")!;
    expect(app.layout("id:page-surface")!.x).toBeGreaterThanOrEqual(viewport.x);
    await app.scroll("id:viewport-horizontal", 2000);
    const surface = app.layout("id:page-surface")!;
    expect(surface.x + surface.width).toBeLessThanOrEqual(viewport.x + viewport.width);
  });

  test("searches the document and highlights matches on their page", async () => {
    const app = await open("./App.tsx", OPEN_OPTS);
    await app.type("id:search-input", "bounding box");
    expect(app.texts()).toContain("1 of 2");
    expect(app.count("id:search-highlight")).toBe(1);

    await app.press("id:match-1");
    expect(app.texts()).toContain("2 of 2");
    expect(app.texts()).toContain("Page 3 of 3");
    expect(app.count("id:search-highlight")).toBe(2);

    await app.clear("id:search-input");
    await app.type("id:search-input", "absent phrase");
    expect(app.texts()).toContain("No matches");
    expect(app.count("id:search-highlight")).toBe(0);
  });

  test("selects text and cites its source", async () => {
    const app = await open("./App.tsx", OPEN_OPTS);
    const word = { x: 80, y: 90 };
    await dragOnPage(app, word, word);
    expect(app.texts()).toContain("Structured");

    await dragOnPage(app, { x: 66, y: 137 }, { x: 110, y: 155 });
    expect(app.count("id:selection-highlight")).toBe(2);

    await app.press("id:copy-citation");
    const citation = JSON.parse(app.clipboard()!);
    expect(citation.uri).toMatch(/^file:\/\/\/.*sample\.pdf#page=1$/);
    expect(citation.locator.page).toBe(1);
    expect(citation.locator.rects).toHaveLength(2);
    expect(citation.inline_text).toMatch(
      /^A page is more than a picture\. .*\nheading can$/,
    );
  });

  test("crops a figure with its labels", async () => {
    const app = await open("./App.tsx", OPEN_OPTS);
    await app.press("id:toc-1-0");
    await app.press("id:mode-crop");
    await dragOnPage(app, { x: 60, y: 248 }, { x: 362, y: 304 });
    expect(app.shows("id:crop-preview")).toBe(true);
    expect(app.texts()).toContain("906 × 168 px");
    expect(app.texts().some((text) => /^Parse\s+Extract$/.test(text))).toBe(true);
    expect(app.texts().some((text) => text.endsWith("sample.pdf#page=2"))).toBe(true);
    expect(app.shows("id:crop-outline")).toBe(true);
  });

  test("reports an unreadable file and keeps the current document", async () => {
    const app = await open("./App.tsx", OPEN_OPTS);
    await app.dropFiles("id:page-surface", ["file:///no/such/file.pdf"]);
    expect(app.texts().some((text) => text.includes("cannot open"))).toBe(true);
    expect(app.texts()).toContain("Page 1 of 3");
  });
});
