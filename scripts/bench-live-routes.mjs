#!/usr/bin/env node
// Time until the routed page is rendered by React (not the SEO prerender, not the 加载中 fallback),
// for cold and warm loads of a deployed site. Read-only: anonymous visits, no data is written.
// Usage: node scripts/bench-live-routes.mjs [--base=https://wevocab.wonderfaker.online] [--runs=5]
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=")));
const base = args.base ?? "https://wevocab.wonderfaker.online";
const runs = Number(args.runs ?? 5);
const routes = (args.routes ?? "home,wordbook,marketplace").split(",").map((name) => (name === "home" ? "/" : `/${name}`));
const chrome = [process.env.PLAYWRIGHT_CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(existsSync);
const median = (values) => { const s = [...values].sort((a, b) => a - b); return Math.round(s[Math.floor(s.length / 2)]); };

const browser = await chromium.launch({ executablePath: chrome, headless: true });
const results = {};
try {
  for (const route of routes) {
    const cold = []; const warm = []; const ttfb = [];
    for (let run = 0; run < runs; run += 1) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await context.addInitScript(() => {
        const tick = () => {
          const main = document.getElementById("main-content");
          const first = main?.firstElementChild;
          const reactRendered = first && Object.keys(first).some((key) => key.startsWith("__reactFiber")) && !first.classList.contains("page-loading");
          if (reactRendered) { window.__pageAt = performance.now(); return; }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      const page = await context.newPage();
      for (const [index, bucket] of [[0, cold], [1, warm]]) {
        await page.goto(base + route, { waitUntil: "load" });
        await page.waitForFunction(() => window.__pageAt, null, { timeout: 15000 });
        const { at, firstByte } = await page.evaluate(() => ({ at: window.__pageAt, firstByte: performance.getEntriesByType("navigation")[0].responseStart }));
        bucket.push(at - firstByte); // from the HTML's first byte, so the network path to this machine drops out
        if (index === 1) ttfb.push(firstByte);
      }
      await context.close();
    }
    results[route] = { coldPageAfterHtmlMs: median(cold), warmPageAfterHtmlMs: median(warm), warmTtfbMs: median(ttfb) };
  }
  console.log(JSON.stringify({ base, runs, results }, null, 2));
} finally {
  await browser.close();
}
