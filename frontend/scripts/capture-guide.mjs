/**
 * Captures the screenshots the Guide tab renders, from the running app.
 *
 *   docker compose up -d                     # app on :3000, API on :4000
 *   npm i --no-save playwright               # not a project dependency
 *   node scripts/capture-guide.mjs
 *
 * Writes `public/guide/*.png`, plus the measured marker positions to
 * `scripts/hotspots.json`.
 *
 * Why a script and not hand-cropped images: every marker the guide draws is
 * the *measured* centre of the element it points at, taken from
 * `boundingBox()` at capture time and expressed as a percentage of the
 * cropped image. Re-run this after a layout change and the markers move with
 * the UI. A hand-placed arrow silently starts pointing at nothing.
 *
 * After a run, paste the numbers from `scripts/hotspots.json` into the `marks` arrays
 * in `src/components/GuideView.tsx`; they are inlined there so the page needs
 * no fetch to draw itself.
 *
 * It signs up a throwaway account on whatever database the app is pointed at,
 * so run it against a development stack, never production data.
 */
import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, "../public/guide");
const FIXTURE = resolve(here, "handbook.md");
const APP = process.env.GUIDE_APP_URL ?? "http://localhost:3000";

// Playwright's own chromium download is optional; CHROME_PATH lets you point
// at an installed browser instead.
const launch = process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH, headless: true }
  : { headless: true };

const W = 1380;
const H = 840;
// The app's own sidebar is cropped out of every shot: the guide is read with
// that sidebar already on screen beside it, so a second copy inside each
// picture only shrinks the part being pointed at.
const PANE = 264;
const hotspots = {};

mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch(launch);
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 2 });
const page = await ctx.newPage();

/** The current shot's crop box, or null for the whole viewport. */
let clip = null;
const setClip = (box) => {
  clip = box;
};

/**
 * Record a point on an element as a percentage of the *cropped* image.
 *
 * `at: "start"` is for full-width rows, where the control someone actually
 * clicks sits at the leading edge and the box's centre is empty space.
 */
async function hotspot(shot, name, locator, at = "center") {
  const box = await locator.boundingBox();
  if (!box) {
    console.log("MISSING", shot, name);
    return;
  }
  const c = clip ?? { x: 0, y: 0, width: W, height: H };
  const x = at === "start" ? box.x + box.height / 2 : box.x + box.width / 2;
  (hotspots[shot] ??= {})[name] = {
    x: +(((x - c.x) / c.width) * 100).toFixed(2),
    y: +((((box.y + box.height / 2) - c.y) / c.height) * 100).toFixed(2),
  };
}

const shot = (name) =>
  page.screenshot({ path: `${OUT}/${name}.png`, ...(clip ? { clip } : {}) });

await page.goto(`${APP}/signup`);
await page.getByLabel("Email").fill(`guide-${Date.now()}@example.com`);
await page.getByLabel("Password").fill("a quiet place to read documents");
await page.getByRole("button", { name: /create/i }).click();
await page.waitForURL(/chat/, { timeout: 20_000 });
await page.waitForTimeout(900);

// ── 1. Library, empty ──────────────────────────────────────────────────────
await page.getByRole("link", { name: "Library" }).click();
await page.waitForTimeout(800);
setClip({ x: PANE, y: 0, width: W - PANE, height: 430 });
await hotspot("library-empty", "upload", page.getByRole("button", { name: "Upload" }));
await shot("library-empty");

await page.locator("input[type=file]").setInputFiles(FIXTURE);
// Wait for the status to actually reach Ready rather than guessing a delay.
// `exact` matters: the page's own prose contains the word "ready".
await page.getByText("Ready", { exact: true }).first().waitFor({ timeout: 60_000 });
await page.waitForTimeout(500);

// ── 2. Library, document ready ─────────────────────────────────────────────
setClip({ x: PANE, y: 0, width: W - PANE, height: 300 });
await hotspot("library-ready", "status", page.getByText("Ready", { exact: true }).first());
await hotspot("library-ready", "history", page.getByRole("button", { name: /Show versions/ }).first());
await shot("library-ready");

// Upload the same file again: the history is only worth a screenshot once
// there is something to replace.
await page.locator("input[type=file]").setInputFiles(FIXTURE);
await page.getByText("Version 2", { exact: true }).first().waitFor({ timeout: 90_000 });
await page.waitForTimeout(1500);
await page.getByText("Ready", { exact: true }).first().waitFor({ timeout: 90_000 });
await page.waitForTimeout(500);

// ── 3. Version history ─────────────────────────────────────────────────────
await page.getByRole("button", { name: /Show versions/ }).first().click();
await page.waitForTimeout(700);
setClip({ x: PANE, y: 0, width: W - PANE, height: 440 });
await hotspot("library-versions", "live", page.getByText("Live", { exact: true }).first());
await shot("library-versions");
await page.getByRole("button", { name: /Hide versions/ }).first().click();

// ── 4. Ask, before any question ────────────────────────────────────────────
await page.getByRole("link", { name: "Ask" }).click();
await page.waitForTimeout(900);
setClip({ x: PANE, y: 0, width: W - PANE, height: H });
await hotspot("ask-empty", "composer", page.getByLabel("Your question"));
await hotspot("ask-empty", "scope", page.getByRole("button", { name: /All documents/ }));
await shot("ask-empty");

// ── 5. Scope picker ────────────────────────────────────────────────────────
await page.getByRole("button", { name: /All documents/ }).click();
await page.waitForTimeout(400);
// Stop at the Sources divider rather than mid-panel: a crop that ends
// inside a paragraph looks like a rendering fault.
setClip({ x: PANE, y: H - 460, width: 700, height: 460 });
await hotspot("ask-scope", "menu", page.getByRole("button", { name: "Handbook" }), "start");
await shot("ask-scope");
await page.keyboard.press("Escape");
await page.waitForTimeout(200);

// ── 6. An answer with citations ────────────────────────────────────────────
await page
  .getByLabel("Your question")
  .fill("What is the equipment spending limit and who approves it?");
await page.keyboard.press("Enter");
const chip = page.locator("main button[aria-pressed]").first();
await chip.waitFor({ timeout: 40_000 });
await page.waitForTimeout(1200);
setClip({ x: PANE, y: 0, width: W - PANE, height: 470 });
await hotspot("ask-answer", "citation", chip);
// Not `aside`: the navigation sidebar is one too.
await hotspot("ask-answer", "sources", page.getByRole("heading", { name: "Sources" }));
await shot("ask-answer");

// ── 7. Citation clicked, passage located ───────────────────────────────────
await chip.click();
await page.waitForTimeout(1000);
await hotspot("ask-located", "passage", page.locator("aside article").first());
await shot("ask-located");

// ── 8. The whole answer screen, labelled ───────────────────────────────────
//
// The steps above teach a sequence; this one is a map. It is the only shot
// that keeps the evidence panel and the answer in one frame, because the
// point being made is how they relate.
const panel = page.locator('section[aria-label="Sources"]');
setClip({ x: PANE, y: 0, width: W - PANE, height: H });
await hotspot("read-screen", "question", page.locator("main h2, main h3").first());
// No marker for the answer paragraph itself: the citation chip sits inside
// it, so the two captions would land on the same point and hide each other.
await hotspot("read-screen", "citation", chip);
await hotspot("read-screen", "scope", page.getByRole("button", { name: /All documents/ }));
await hotspot("read-screen", "panel", page.getByRole("heading", { name: "Sources" }));
await shot("read-screen");

// ── 9. One source card, part by part ───────────────────────────────────────
//
// Cropped to the panel alone and scaled up: the labels here point at things a
// few pixels across — a ref chip, a percentage — which are unreadable on a
// full-width screenshot.
const card = panel.locator("article").first();
const cardBox = await card.boundingBox();
const groupHeader = panel.locator("h3, header").first();
const headerBox = await groupHeader.boundingBox();
const top = Math.max(0, Math.min(headerBox?.y ?? cardBox.y, cardBox.y) - 18);
setClip({
  x: Math.max(0, cardBox.x - 14),
  y: top,
  width: Math.min(W - cardBox.x + 14, cardBox.width + 28),
  height: Math.min(H - top, cardBox.y + cardBox.height - top + 24),
});
await hotspot("read-card", "ref", card.locator("span").first());
await hotspot("read-card", "document", groupHeader);
await hotspot("read-card", "match", card.getByText(/% match/).first());
await hotspot("read-card", "excerpt", card.locator("blockquote").first());
await shot("read-card");
setClip({ x: PANE, y: 0, width: W - PANE, height: H });

// ── 10. A question the documents do not answer ─────────────────────────────
//
// The refusal is the product's whole claim, so the guide shows it happening
// rather than only describing it.
await page.getByRole("button", { name: /New question/i }).click();
await page.waitForTimeout(600);
await page
  .getByLabel("Your question")
  .fill("What is the policy on remote work in Portugal?");
await page.keyboard.press("Enter");
await page.waitForTimeout(6000);
// Shorter than the other full-width shots: a refusal is four lines over an
// empty panel, and the empty half would be most of the picture.
setClip({ x: PANE, y: 0, width: W - PANE, height: 320 });
await hotspot("read-refusal", "answer", page.locator("main p").first());
await shot("read-refusal");

writeFileSync(resolve(here, "hotspots.json"), `${JSON.stringify(hotspots, null, 2)}\n`);
console.log(JSON.stringify(hotspots, null, 2));
console.log(`\n${Object.keys(hotspots).length} shots written to ${OUT}`);
await browser.close();
