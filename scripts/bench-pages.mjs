#!/usr/bin/env node
// Page-load timings for key routes on the built production server (run `npm run build` first).
// Usage: node scripts/bench-pages.mjs [--latency=60] [--runs=3] [--base=http://127.0.0.1:3000]
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=")));
const latency = Number(args.latency ?? 60);
const runs = Number(args.runs ?? 3);
const chrome = [process.env.PLAYWRIGHT_CHROME_PATH, process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(existsSync);

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}
const median = (values) => { const s = [...values].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

const tempDir = await mkdtemp(join(tmpdir(), "vw-pages-"));
let server;
let base = args.base;
if (!base) {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["scripts/start-prod.mjs"], { cwd: repoRoot, env: { ...process.env, NODE_ENV: "production", PORT: String(port), DATABASE_FILE: join(tempDir, "s.sqlite"), DATA_FILE: join(tempDir, "l.json") }, stdio: "ignore" });
  for (let i = 0; i < 200; i += 1) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
}
const browser = await chromium.launch({ executablePath: chrome, headless: true });
const results = {};
try {
  // Seed one anonymous wordbook so /wordbook has real content.
  const seedContext = await browser.newContext({ baseURL: base });
  const seed = await seedContext.newPage();
  await seed.goto("/");
  const storage = await seed.evaluate(async () => {
    const id = crypto.randomUUID(); localStorage.setItem("vocab-ielts:client-id:v1", id);
    const words = Array.from({ length: 300 }, (_, i) => ({ word: `seed${String.fromCharCode(97 + Math.floor(i / 26) % 26)}${String.fromCharCode(97 + i % 26)}${String.fromCharCode(97 + Math.floor(i / 676))}`, phonetic: "", source: "user", meanings: [{ pos: "noun", definition: `meaning ${i}` }], zhMeaning: `释义 ${i}`, zhMeaningSource: "user" }));
    const r = await fetch("/api/my/wordbooks", { method: "POST", headers: { "Content-Type": "application/json", "X-Vocab-Client-Id": id }, body: JSON.stringify({ title: "Bench", words }) });
    if (!r.ok) throw new Error(String(r.status));
    return id;
  });
  await seedContext.close();
  for (const route of ["/", "/wordbook", "/marketplace", "/account"]) {
    const samples = [];
    for (let run = 0; run < runs + 1; run += 1) {
      const context = await browser.newContext({ baseURL: base, viewport: { width: 1280, height: 800 } });
      await context.addInitScript((id) => { try { localStorage.setItem("vocab-ielts:client-id:v1", id); } catch { /* ignore */ } }, storage);
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      if (latency) await cdp.send("Network.emulateNetworkConditions", { offline: false, latency, downloadThroughput: 1.25e6, uploadThroughput: 5e5 });
      await page.addInitScript(() => {
        window.__lcp = 0; window.__cls = 0;
        // The wordbook is usable once its plan cards render (in-page time, not Playwright polling).
        new MutationObserver(() => {
          if (!window.__plan && document.querySelector(".plan-card")) window.__plan = performance.now();
        }).observe(document, { subtree: true, childList: true });
        new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
        new PerformanceObserver((list) => { for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cls += e.value; }).observe({ type: "layout-shift", buffered: true });
      });
      let bytes = 0; let requests = 0; let api = 0;
      page.on("response", async (response) => {
        requests += 1;
        if (new URL(response.url()).pathname.startsWith("/api/")) api += 1;
        const length = Number(response.headers()["content-length"] ?? 0); bytes += length;
      });
      const started = Date.now();
      await page.goto(route, { waitUntil: "networkidle" });
      const loadedMs = Date.now() - started;
      if (route === "/wordbook") await page.locator(".plan-card").first().waitFor();
      const metrics = await page.evaluate(() => ({ planCard: window.__plan ?? 0, lcp: window.__lcp, cls: window.__cls, fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0, dcl: performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd ?? 0 }));
      if (run > 0 || runs === 0) samples.push({ ...metrics, networkIdleMs: loadedMs, requests, api, bytes });
      await context.close();
    }
    const pick = (key) => +median(samples.map((s) => s[key])).toFixed(key === "cls" ? 4 : 0);
    results[route] = { ...(route === "/wordbook" ? { planCard: pick("planCard") } : {}), fcp: pick("fcp"), lcp: pick("lcp"), cls: pick("cls"), dcl: pick("dcl"), networkIdleMs: pick("networkIdleMs"), requests: pick("requests"), apiRequests: pick("api"), bytesUncompressed: pick("bytes") };
  }
  // Client-side navigation: home → 我的单词本 link → plan cards, measured in the page.
  const navSamples = [];
  for (let run = 0; run < runs + 1; run += 1) {
    const context = await browser.newContext({ baseURL: base, viewport: { width: 1280, height: 800 } });
    await context.addInitScript((id) => { try { localStorage.setItem("vocab-ielts:client-id:v1", id); } catch { /* ignore */ } }, storage);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    if (latency) await cdp.send("Network.emulateNetworkConditions", { offline: false, latency, downloadThroughput: 1.25e6, uploadThroughput: 5e5 });
    await page.goto("/", { waitUntil: "networkidle" });
    await page.waitForTimeout(5000); // a reader spends a few seconds on the home page (idle prefetch runs 3s after load)
    const startedAt = await page.evaluate(() => {
      window.__navPlan = 0;
      new MutationObserver((_, observer) => { if (document.querySelector(".plan-card")) { window.__navPlan = performance.now(); observer.disconnect(); } }).observe(document, { subtree: true, childList: true });
      return performance.now();
    });
    await page.locator('header a[href="/wordbook"]').first().click();
    await page.locator(".plan-card").first().waitFor();
    const ms = await page.evaluate((start) => window.__navPlan - start, startedAt);
    if (run > 0) navSamples.push(ms);
    await context.close();
  }
  results["nav / → /wordbook"] = { planCard: +median(navSamples).toFixed(0) };
  console.log(JSON.stringify({ latency, runs, results }, null, 2));
} finally {
  await browser.close();
  server?.kill();
  await new Promise((r) => setTimeout(r, 300));
  await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
}
