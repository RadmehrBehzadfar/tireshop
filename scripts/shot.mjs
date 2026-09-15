/**
 * Page screenshotter — for design review and client hand-offs.
 *
 *   node scripts/shot.mjs --url / --out home
 *   node scripts/shot.mjs --url /tires --out tires --width 1440
 *   node scripts/shot.mjs --url / --out home-mobile --preset mobile
 *   node scripts/shot.mjs --all
 *
 * Needs the dev server up (npm run dev) and Playwright installed
 * (npm i -D playwright && npx playwright install chromium).
 *
 * Pages carrying the 3D tire need a real settle before capture: the canvas is
 * drawn on an animation loop, and networkidle fires long before the first
 * lit frame lands. Hence the explicit canvas wait plus a settle delay.
 */

import { mkdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const OUT_DIR = process.env.SHOT_DIR || "screens";
const BASE = process.env.SHOT_BASE || "http://localhost:3000";

const PRESETS = {
  desktop: { width: 1440, height: 900, isMobile: false },
  laptop: { width: 1280, height: 800, isMobile: false },
  mobile: { width: 390, height: 844, isMobile: true },
};

/** The demo walk-through, in the order you would show it. */
const ALL = [
  ["/", "01-home"],
  ["/tires", "02-catalogue"],
  ["/fitment", "03-fitment"],
  ["/storage", "04-storage"],
  ["/services", "05-services"],
  ["/cart", "06-cart"],
  ["/login", "07-login"],
];

/** The owner walk-through. Needs --login owner. */
const ADMIN = [
  ["/admin", "10-dashboard"],
  ["/admin/orders", "11-orders"],
  ["/admin/customers", "12-customers"],
  ["/admin/promotions", "13-promotions"],
  ["/admin/promotions/new", "14-promotion-editor"],
  ["/admin/products", "15-products"],
  ["/admin/storage", "16-storage"],
  ["/admin/reports", "17-reports"],
  ["/admin/integrations", "18-pos"],
];

const LOGINS = {
  owner: "owner@fahrenheittire.ca",
  staff: "staff@fahrenheittire.ca",
};

/** Sign in through the real form, so the session cookie is genuinely issued. */
async function signIn(page, who) {
  const email = LOGINS[who] ?? who;
  await page.goto(new URL("/login", BASE).toString(), { waitUntil: "networkidle" });
  await page.fill('input[type="email"], input[name="email"]', email);
  await page.fill('input[type="password"], input[name="password"]', "demo1234");
  await page.click('button[type="submit"]');
  /* Sign-in is a Server Action, so the redirect lands after the click resolves
     — waiting on a load state races it. Wait for the path to actually move. */
  await page.waitForFunction(() => !location.pathname.startsWith("/login"), {
    timeout: 30_000,
  });
  await page.waitForLoadState("networkidle");
  const landed = new URL(page.url()).pathname;
  if (landed.startsWith("/login")) throw new Error(`sign-in as ${email} failed`);
  console.log(`  signed in as ${email} -> ${landed}`);
}

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith("--") ? next : true;
}

async function main() {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    console.error(
      "\nPlaywright is not installed. Run:\n" +
        "  npm i -D playwright && npx playwright install chromium\n",
    );
    process.exit(1);
  }

  const presetName = String(arg("preset", "desktop"));
  const preset = PRESETS[presetName] ?? PRESETS.desktop;
  const width = Number(arg("width", preset.width));
  const height = Number(arg("height", preset.height));
  const fullPage = arg("viewport") ? false : true;

  const jobs = arg("admin")
    ? ADMIN
    : arg("all")
      ? ALL
      : [[String(arg("url", "/")), String(arg("out", "shot"))]];

  await mkdir(OUT_DIR, { recursive: true });

  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    isMobile: preset.isMobile,
    hasTouch: preset.isMobile,
    colorScheme: "dark",
  });

  const page = await context.newPage();
  const failures = [];

  const login = arg("login");
  if (login) await signIn(page, login === true ? "owner" : String(login));

  for (const [url, name] of jobs) {
    const target = new URL(url, BASE).toString();
    const file = path.join(OUT_DIR, `${name}.png`);
    try {
      const res = await page.goto(target, {
        waitUntil: "networkidle",
        timeout: 60_000,
      });
      if (res && res.status() >= 400) {
        failures.push(`${url} -> HTTP ${res.status()}`);
        continue;
      }

      // Let webfonts settle so display type is never captured mid-swap.
      await page.evaluate(() => document.fonts.ready).catch(() => {});

      // If the page mounts a 3D stage, wait for a canvas that has actually
      // been painted rather than a zero-sized placeholder.
      const hasStage = await page.locator("three-d-stage").count();
      if (hasStage) {
        await page
          .waitForFunction(
            () => {
              const c = document
                .querySelector("three-d-stage")
                ?.shadowRoot?.querySelector("canvas");
              return !!c && c.width > 32 && c.height > 32;
            },
            { timeout: 30_000 },
          )
          .catch(() => {});
        await page.waitForTimeout(3500);
      }

      await page.screenshot({ path: file, fullPage });
      console.log(`  ${String(name).padEnd(16)} ${url}  ->  ${file}`);
    } catch (err) {
      failures.push(`${url} -> ${err.message.split("\n")[0]}`);
    }
  }

  await browser.close();

  if (failures.length) {
    console.error("\nFailed:");
    for (const f of failures) console.error("  " + f);
    process.exit(1);
  }
}

main();
