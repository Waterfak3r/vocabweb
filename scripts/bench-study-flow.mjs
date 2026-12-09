#!/usr/bin/env node
// Measures how long the study surface takes to show the next card after a rating, and what each
// sync request costs the server. Usage: node scripts/bench-study-flow.mjs [--latency=80] [--words=20]
// It starts the built production server on a temporary database (run `npm run build` first).
import assert from "node:assert/strict";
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
const latency = Number(args.latency ?? 0);
const wordCount = Number(args.words ?? 20);
const clientIdKey = "vocab-ielts:client-id:v1";

function findChrome() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROME_PATH,
    process.env.CHROME_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
    process.env["PROGRAMFILES(X86)"] && join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].filter(Boolean);
  const found = candidates.find(existsSync);
  if (!found) throw new Error("Chrome not found; set PLAYWRIGHT_CHROME_PATH");
  return found;
}

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

function percentile(values, p) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}
const fmt = (values) => values.length
  ? `n=${values.length} p50=${percentile(values, 50).toFixed(1)}ms p95=${percentile(values, 95).toFixed(1)}ms max=${Math.max(...values).toFixed(1)}ms`
  : "n=0";

async function main() {
  const tempDir = await mkdtemp(join(tmpdir(), "vacabweb-bench-"));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs = [];
  const server = spawn(process.execPath, ["scripts/start-prod.mjs"], {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: "production", PORT: String(port), DATABASE_FILE: join(tempDir, "study.sqlite"), DATA_FILE: join(tempDir, "legacy.json"), RATE_LIMIT_MAX: "100000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => logs.push(String(chunk)));
  server.stderr.on("data", (chunk) => logs.push(String(chunk)));
  let browser;
  try {
    for (let i = 0; ; i += 1) {
      try { if ((await fetch(`${baseUrl}/api/health`)).ok) break; } catch { /* not yet */ }
      if (i > 200) throw new Error(`server did not start\n${logs.join("")}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    browser = await chromium.launch({ executablePath: findChrome(), headless: true });
    const context = await browser.newContext({ baseURL: baseUrl, locale: "zh-CN", viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto("/");
    const words = Array.from({ length: wordCount }, (_, index) => ({
      word: `bench${String.fromCharCode(97 + Math.floor(index / 26) % 26)}${String.fromCharCode(97 + (index % 26))}`,
      phonetic: "",
      meanings: [{ pos: "noun", definition: `bench definition number ${index}` }],
      source: "user",
      zhMeaning: `测试释义${index}`,
      zhMeaningSource: "user",
    }));
    await page.evaluate(async ({ words, clientIdKey }) => {
      let clientId = localStorage.getItem(clientIdKey);
      if (!clientId) { clientId = crypto.randomUUID(); localStorage.setItem(clientIdKey, clientId); }
      const response = await fetch("/api/my/wordbooks", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Vocab-Client-Id": clientId },
        body: JSON.stringify({ title: "Bench book", words }),
      });
      if (!response.ok) throw new Error(`create failed ${response.status}`);
    }, { words, clientIdKey });

    const cdp = await context.newCDPSession(page);
    if (latency > 0) {
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency, downloadThroughput: -1, uploadThroughput: -1 });
    }
    const serverTimes = [];
    const studyRequests = [];
    page.on("requestfinished", async (request) => {
      const url = new URL(request.url());
      if (!url.pathname.startsWith("/api/study/") && !url.pathname.startsWith("/api/my/")) return;
      const timing = request.timing();
      const waiting = timing.responseStart - timing.requestStart;
      studyRequests.push(`${request.method()} ${url.pathname.replace(/[0-9a-f-]{36}/g, ":id")}`);
      if (/\/answers(\/batch)?$|\/sync$/.test(url.pathname) && request.method() === "POST") serverTimes.push(waiting);
    });

    await page.goto("/wordbook");
    const trigger = page.locator(".plan-card", { hasText: "新词学习" }).first().locator("button:not(.plan-card-settings)").first();
    await trigger.waitFor();
    studyRequests.length = 0;
    const openStarted = Date.now();
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "新词学习悬浮窗口" });
    await dialog.locator("button.study-verdict.known").waitFor();
    const openMs = Date.now() - openStarted;

    const currentWord = () => page.evaluate(() => document.querySelector('[role="dialog"] .flashcard-word, [role="dialog"] h2')?.textContent ?? "");
    // Time from the keypress to the moment a different word is painted.
    const dialogHandle = await dialog.elementHandle();
    const measure = async (action) => page.evaluate(async ([dialog, action]) => {
      const word = () => dialog.querySelector("button[aria-pressed]")?.getAttribute("aria-label")?.split("，")[0] ?? "";
      const read = () => {
        const known = dialog.querySelector(".study-verdict.known");
        if (dialog.querySelector(".synced-round-summary")) return "__summary__";
        return known && !known.disabled && !dialog.querySelector(".study-answer-feedback, .study-reveal") ? word() : null;
      };
      const before = word();
      const started = performance.now();
      const press = (key) => document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      for (const key of action) {
        press(key);
        await new Promise((r) => requestAnimationFrame(() => r()));
      }
      return await new Promise((resolveMeasure) => {
        const check = () => {
          const text = read();
          if (text !== null && text !== before) {
            requestAnimationFrame(() => resolveMeasure(performance.now() - started));
            return;
          }
          if (performance.now() - started > 10_000) { resolveMeasure(Number.NaN); return; }
          requestAnimationFrame(check);
        };
        check();
      });
    }, [dialogHandle, action]);

    const knownTimes = [];
    const unknownTimes = [];
    // Pattern: mostly 认识 with an occasional 不认识 (+ continue) like a real session.
    let answered = 0;
    while (answered < wordCount + 4) {
      const done = await dialog.locator(".synced-round-summary").count();
      if (done) break;
      const useUnknown = answered % 5 === 2;
      const ms = useUnknown ? await measure(["1", "Enter"]) : await measure(["3"]);
      if (!Number.isFinite(ms)) break;
      (useUnknown ? unknownTimes : knownTimes).push(ms);
      answered += 1;
    }
    await dialog.locator(".synced-round-summary").waitFor({ timeout: 30_000 }).catch(() => undefined);
    await page.waitForTimeout(6000);
    const counts = studyRequests.reduce((acc, key) => { acc[key] = (acc[key] ?? 0) + 1; return acc; }, {});
    const result = {
      latencyMs: latency,
      openRoundMs: openMs,
      knownToNextWord: fmt(knownTimes),
      unknownThenContinueToNextWord: fmt(unknownTimes),
      syncPostServerWait: fmt(serverTimes),
      requestsDuringRound: counts,
    };
    console.log(JSON.stringify(result, null, 2));
    assert(knownTimes.length > 0);
    void currentWord;
  } finally {
    await browser?.close();
    server.kill();
    await new Promise((r) => setTimeout(r, 300));
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
