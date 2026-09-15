/**
 * How easy is it to reach a tire? Measured, not eyeballed.
 *
 *   node scripts/measure-tire-finding.mjs before
 *   node scripts/measure-tire-finding.mjs after
 *
 * Needs the dev server (npm run dev) and Playwright. Records, on a 390x844 phone
 * and a 1440x900 desktop: whether a category is reachable with no scroll and no
 * tap, where the first tire card lands, how many tap targets miss the 44px
 * minimum, and whether the header carries categories at all.
 */

import process from "node:process";

const BASE = process.env.SHOT_BASE || "http://localhost:3000";
const label = process.argv[2] || "run";

const { chromium } = await import("playwright").catch(() => {
  console.error("Playwright missing: npm i -D playwright && npx playwright install chromium");
  process.exit(1);
});

function probe() {
  const vh = window.innerHeight;
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[hidden]");
  };
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= vh && r.left >= 0 && r.right <= window.innerWidth;
  };
  const catLinks = [...document.querySelectorAll('a[href*="category="]')];
  const winter = catLinks.filter((a) => /category=winter(&|$)/.test(a.getAttribute("href") || ""));
  const card = document.querySelector("main li > article");
  // Inline links inside running text are exempt from target-size rules (WCAG 2.5.8).
  const targets = [
    ...document.querySelectorAll(
      "main a, main button, main input:not([type=hidden]), main select, [role=tab], header a, header button, header input:not([type=hidden])",
    ),
  ].filter((el) => isVisible(el) && !el.closest("p"));
  // A stretched link (an absolutely positioned ::after filling its card) is
  // tapped through the whole card, not its line of text, so measure the card.
  const hitRect = (el) => {
    const after = getComputedStyle(el, "::after");
    if (el.tagName === "A" && after.position === "absolute" && after.content !== "none") {
      let box = el.parentElement;
      while (box && getComputedStyle(box).position === "static") box = box.parentElement;
      if (box) return box.getBoundingClientRect();
    }
    return el.getBoundingClientRect();
  };
  const small = targets.filter((el) => hitRect(el).height < 44);
  return {
    winterReachableNoScrollNoTap: winter.some((a) => isVisible(a) && inView(a)),
    categoryLinksInViewport: catLinks.filter((a) => isVisible(a) && inView(a)).length,
    headerCategoryLinks: document.querySelectorAll('header a[href*="category="]').length,
    firstTireCardTopPx: card ? Math.round(card.getBoundingClientRect().top + window.scrollY) : null,
    disabledButtons: document.querySelectorAll("main button[disabled]").length,
    tapTargets: targets.length,
    tapTargetsUnder44px: small.length,
    under44Examples: small.slice(0, 5).map((el) => {
      const r = hitRect(el);
      const name = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || "").trim().replace(/\s+/g, " ").slice(0, 22);
      return `${el.tagName.toLowerCase()} "${name}" ${Math.round(r.height)}px`;
    }),
  };
}

const browser = await chromium.launch();
const results = [];
for (const [device, viewport, mobile] of [
  ["phone", { width: 390, height: 844 }, true],
  ["desktop", { width: 1440, height: 900 }, false],
]) {
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 1 });
  const page = await context.newPage();
  for (const path of ["/", "/tires", "/fitment"]) {
    try {
      const res = await page.goto(BASE + path, { waitUntil: "networkidle", timeout: 60_000 });
      if (!res || res.status() >= 400) throw new Error(`HTTP ${res ? res.status() : "none"}`);
      results.push({ device, path, ...(await page.evaluate(probe)) });
    } catch (err) {
      results.push({ device, path, error: String(err.message).split("\n")[0] });
    }
  }
  await context.close();
}
await browser.close();

console.log(`\n== tire finding · ${label} ==`);
for (const r of results) {
  if (r.error) { console.log(`${r.device.padEnd(8)} ${r.path.padEnd(9)} ERROR ${r.error}`); continue; }
  console.log(
    `${r.device.padEnd(8)} ${r.path.padEnd(9)}` +
      ` winterNoScroll=${String(r.winterReachableNoScrollNoTap).padEnd(5)}` +
      ` catLinksInView=${String(r.categoryLinksInViewport).padStart(2)}` +
      ` headerCats=${String(r.headerCategoryLinks).padStart(2)}` +
      ` firstCardTop=${String(r.firstTireCardTopPx ?? "-").padStart(5)}` +
      ` disabledBtns=${r.disabledButtons}` +
      ` under44=${r.tapTargetsUnder44px}/${r.tapTargets}`,
  );
  if (r.device === "phone" && r.under44Examples.length) console.log(`         small: ${r.under44Examples.join(" | ")}`);
}
