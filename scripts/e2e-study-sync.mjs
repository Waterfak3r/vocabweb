#!/usr/bin/env node
// Browser checks for local-first study sync: rapid answering never waits on the network, offline
// answers arrive after reconnecting, closing the page flushes the queue, replays are idempotent, and
// 记错了 takes an answer back. Run `npm run build` first.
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
const clientIdKey = "vocab-ielts:client-id:v1";
const step = (message) => process.stdout.write(`✓ ${message}\n`);

function findChrome() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROME_PATH,
    process.env.CHROME_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
    process.env["PROGRAMFILES(X86)"] && join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find(existsSync);
  if (!found) throw new Error("未找到系统 Chrome；请通过 PLAYWRIGHT_CHROME_PATH 指定可执行文件。");
  return found;
}

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

function words(prefix, count) {
  const letter = (index) => String.fromCharCode(97 + index);
  return Array.from({ length: count }, (_, index) => ({
    word: `${prefix}${letter(Math.floor(index / 26))}${letter(index % 26)}`,
    phonetic: "",
    meanings: [{ pos: "noun", definition: `${prefix} meaning ${index}` }],
    source: "user",
    zhMeaning: `${prefix} 释义 ${index}`,
    zhMeaningSource: "user",
  }));
}

async function api(page, path, init = {}) {
  return await page.evaluate(async ({ path, init, clientIdKey }) => {
    let clientId = localStorage.getItem(clientIdKey);
    if (!clientId) { clientId = crypto.randomUUID(); localStorage.setItem(clientIdKey, clientId); }
    const response = await fetch(path, { ...init, credentials: "include", headers: { "Content-Type": "application/json", "X-Vocab-Client-Id": clientId } });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }, { path, init, clientIdKey });
}

async function createBook(page, title, count, perDay = count) {
  const created = await api(page, "/api/my/wordbooks", { method: "POST", body: JSON.stringify({ title, words: words(title.replace(/[^a-z]/g, ""), count) }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  // One exercise per word and a daily plan large enough for the whole group.
  const mode = { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["self-rating"] };
  const patched = await api(page, `/api/my/wordbooks/${created.body.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      studyPreferences: {
        plan: { newWords: perDay, dictation: 0, backlogReviews: 0, groupSize: Math.max(5, perDay) },
        modes: { new: mode, review: mode, dictation: { meaningPreference: "zh", showExamples: true, showPhonetic: false, autoPlayAudio: false, underlineMistakes: true, showMeaning: true, showCharacterMask: false } },
      },
    }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  return created.body;
}

async function openNewWords(page, title) {
  await page.goto("/wordbook");
  const picker = page.locator('button[aria-controls="workspace-book-picker"]');
  if (await picker.isVisible() && await picker.getAttribute("aria-expanded") === "false") await picker.click();
  await page.locator(".workspace-book-list > button", { hasText: title }).click();
  await page.getByRole("heading", { name: title, exact: true }).waitFor();
  const roundResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/study/rounds" && response.request().method() === "POST");
  await page.locator(".plan-card", { hasText: "新词学习" }).first().locator("button:not(.plan-card-settings)").first().click();
  const dialog = page.getByRole("dialog", { name: "新词学习悬浮窗口" });
  await dialog.locator("button.study-verdict.known").waitFor();
  const round = (await (await roundResponse).json()).round;
  return { dialog, roundId: round.id };
}

const cardWord = (dialog) => dialog.locator("button[aria-pressed]").first().getAttribute("aria-label").then((label) => label?.split("，")[0] ?? "");

async function serverRound(page, roundId) {
  const result = await api(page, `/api/study/rounds/${roundId}`);
  assert.equal(result.status, 200);
  return result.body;
}

async function waitFor(check, message, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function main() {
  assert(existsSync(resolve(repoRoot, "frontend", "dist", "index.html")) && existsSync(resolve(repoRoot, "backend", "dist", "server.js")), "缺少构建产物；请先运行 npm run build");
  const tempDir = await mkdtemp(join(tmpdir(), "vacabweb-sync-e2e-"));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs = [];
  const server = spawn(process.execPath, ["scripts/start-prod.mjs"], {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: "production", PORT: String(port), DATABASE_FILE: join(tempDir, "study.sqlite"), DATA_FILE: join(tempDir, "legacy.json") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => logs.push(String(chunk)));
  server.stderr.on("data", (chunk) => logs.push(String(chunk)));
  let browser;
  const errors = [];
  try {
    for (let attempt = 0; ; attempt += 1) {
      try { if ((await fetch(`${baseUrl}/api/health`)).ok) break; } catch { /* starting */ }
      if (server.exitCode !== null || attempt > 200) throw new Error(`生产服务未启动\n${logs.join("")}`);
      await new Promise((done) => setTimeout(done, 100));
    }
    step(`临时生产服务已启动 (${baseUrl})`);
    browser = await chromium.launch({ executablePath: findChrome(), headless: true, args: ["--disable-background-networking"] });
    const context = await browser.newContext({ baseURL: baseUrl, locale: "zh-CN", viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      // Offline steps deliberately fail requests; Chromium logs those as resource errors.
      if (/Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(text)) return;
      errors.push(`console.error: ${text}`);
    });
    await page.goto("/");

    // 1. Twenty rapid answers: every press moves to the next word without waiting for a response.
    await createBook(page, "rapidbook", 20);
    let { dialog, roundId } = await openNewWords(page, "rapidbook");
    const syncBodies = [];
    const onRequest = (request) => {
      if (/\/api\/study\/rounds\/[^/]+\/sync$/.test(new URL(request.url()).pathname)) syncBodies.push(request.postData());
    };
    page.on("request", onRequest);
    let previous = await cardWord(dialog);
    const seen = new Set([previous]);
    const started = Date.now();
    let slowest = 0;
    for (let index = 0; index < 20; index += 1) {
      const pressed = Date.now();
      await page.keyboard.press("3");
      if (index === 19) break;
      // The next word must be on screen almost at once; a network round trip would show up here.
      previous = await waitFor(async () => {
        const word = await cardWord(dialog);
        return word !== previous ? word : null;
      }, `第 ${index + 1} 次作答后没有立即换词`, 1_000);
      slowest = Math.max(slowest, Date.now() - pressed);
      seen.add(previous);
    }
    await dialog.locator(".synced-round-summary").waitFor({ timeout: 5_000 });
    const elapsed = Date.now() - started;
    assert.equal(seen.size, 20, "每次按键都应立即换到新词");
    assert.ok(elapsed < 4_000, `连续 20 次作答耗时 ${elapsed}ms`);
    await dialog.getByText(/已完成 20 词/).waitFor();
    const synced = await waitFor(async () => {
      const round = await serverRound(page, roundId);
      return round.completedWordIds.length === 20 ? round : null;
    }, "20 次作答未全部同步");
    assert.ok(syncBodies.length <= 3, `20 次作答应合并成少量请求，实际 ${syncBodies.length}`);
    step(`连续快速作答 20 词无阻塞（总 ${elapsed}ms，单次最慢 ${slowest}ms），后台合并为 ${syncBodies.length} 个同步请求`);

    // 2. Idempotency: replaying a captured batch changes nothing.
    const replay = await api(page, `/api/study/rounds/${roundId}/sync`, { method: "POST", body: syncBodies[0] });
    assert.equal(replay.status, 200);
    const afterReplay = await serverRound(page, roundId);
    assert.equal(afterReplay.revision, synced.revision);
    assert.deepEqual(afterReplay.completedWordIds, synced.completedWordIds);
    const dashboard = await api(page, `/api/study/dashboard/${synced.wordbookId}`);
    assert.equal(dashboard.body.todayPlan.new.completed, 20);
    page.off("request", onRequest);
    step("重复提交同一批作答不会重复计数");
    await dialog.getByRole("button", { name: "关闭窗口" }).click();
    await dialog.waitFor({ state: "hidden" });

    // 3. 记错了 and offline: answers keep flowing offline and arrive once the network is back.
    await createBook(page, "offlinebook", 8);
    ({ dialog, roundId } = await openNewWords(page, "offlinebook"));
    const first = await cardWord(dialog);
    await page.keyboard.press("1");
    await dialog.getByRole("button", { name: /^记错了/ }).waitFor();
    assert.equal(await dialog.getByText("下次复习", { exact: false }).count(), 0, "不认识后不再弹出确认底栏");
    await page.keyboard.press("z");
    await dialog.locator("button.study-verdict.known").waitFor();
    assert.equal(await cardWord(dialog), first, "记错了回到同一个词重新判断");
    await context.setOffline(true);
    for (let index = 0; index < 4; index += 1) {
      await page.keyboard.press("3");
    }
    await page.keyboard.press("1");
    await dialog.getByRole("button", { name: /^下一词/ }).waitFor();
    await page.keyboard.press("Enter");
    await dialog.getByText(/已完成 4 \/ 8 词/).waitFor();
    await dialog.getByText("离线中，进度已存在本机").waitFor({ timeout: 15_000 });
    const queued = await page.evaluate(() => JSON.parse(localStorage.getItem("vocab-ielts:study-outbox:v1") ?? "{}"));
    assert.equal(Object.values(queued)[0]?.ops.length, 5, "离线作答应先写入本机队列");
    await context.setOffline(false);
    const recovered = await waitFor(async () => {
      const round = await serverRound(page, roundId);
      return round.completedWordIds.length === 4 && round.unknownWordIds.length === 1 ? round : null;
    }, "恢复网络后未同步离线作答", 40_000);
    assert.equal(recovered.revision, 5);
    await waitFor(async () => (await dialog.getByText("离线中，进度已存在本机").count()) === 0, "同步后离线提示未消失");
    step("记错了可撤回刚才的判断；断网时照常作答，联网后自动补传");

    // 4. Closing the page flushes queued answers with a keepalive request.
    await page.keyboard.press("3");
    await page.keyboard.press("3");
    await dialog.getByText(/已完成 6 \/ 8 词/).waitFor();
    await page.close({ runBeforeUnload: true });
    const checker = await context.newPage();
    await checker.goto("/privacy");
    const flushed = await waitFor(async () => {
      const round = await serverRound(checker, roundId);
      return round.completedWordIds.length === 6 ? round : null;
    }, "关闭页面后排队的作答没有送达", 15_000);
    assert.equal(flushed.revision, 7);
    step("关闭页面时排队的作答通过 keepalive 送达");

    // 5. Holding a key down answers once; key repeat must not rate the next words too.
    await createBook(checker, "holdbook", 6);
    ({ dialog, roundId } = await openNewWords(checker, "holdbook"));
    await checker.keyboard.down("3");
    await checker.keyboard.down("3");
    await checker.keyboard.down("3");
    await checker.keyboard.up("3");
    await dialog.getByText(/已完成 1 \/ 6 词/).waitFor();
    await new Promise((done) => setTimeout(done, 400));
    assert.equal(await dialog.getByText(/已完成 1 \/ 6 词/).count(), 1, "按住按键只应作答一次");
    step("按住快捷键只作答一次（忽略自动重复）");

    // 6. A background page prefetch that fails while offline must not reload the page.
    const offlineContext = await browser.newContext({ baseURL: baseUrl, locale: "zh-CN" });
    const offlinePage = await offlineContext.newPage();
    let documentLoads = 0;
    offlinePage.on("load", () => { documentLoads += 1; });
    await offlinePage.goto("/");
    await offlinePage.getByRole("heading").first().waitFor();
    await offlinePage.evaluate(() => { window.__stayed = true; });
    await offlineContext.setOffline(true);
    const prefetchFailed = offlinePage.waitForEvent("requestfailed", { predicate: (request) => /\.js$/.test(new URL(request.url()).pathname), timeout: 15_000 });
    await prefetchFailed;
    await new Promise((done) => setTimeout(done, 2_000));
    assert.equal(documentLoads, 1, "后台预取失败不应刷新页面");
    assert.equal(await offlinePage.evaluate(() => window.__stayed === true), true, "页面状态应保留");
    await offlineContext.close();
    step("离线时后台预取失败不会整页刷新");

    // 7. After an ahead group, the summary's 提前学习 deals the next ahead group in the same window.
    const aheadPage = await context.newPage();
    aheadPage.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
    await aheadPage.goto("/");
    await createBook(aheadPage, "aheadbook", 15, 5);
    ({ dialog, roundId } = await openNewWords(aheadPage, "aheadbook"));
    const dealt = new Set();
    const finishGroup = async (label) => {
      for (const wordId of (await serverRound(aheadPage, roundId)).wordIds) dealt.add(wordId);
      for (let index = 0; index < 5; index += 1) {
        await aheadPage.keyboard.press("3");
        if (index < 4) await dialog.getByText(`已完成 ${index + 1} / 5 词`).waitFor();
      }
      await dialog.locator(".synced-round-summary").waitFor({ timeout: 5_000 });
      await dialog.getByText(/已完成 5 词/).waitFor();
      const next = dialog.locator(".synced-round-summary").getByRole("button", { name: "提前学习" });
      await waitFor(async () => await next.isEnabled(), `${label}后「提前学习」未就绪`);
      return next;
    };
    for (const label of ["今日新词", "第 1 组提前学习"]) {
      const next = await finishGroup(label);
      const started = aheadPage.waitForResponse((response) => new URL(response.url()).pathname === "/api/study/rounds" && response.request().method() === "POST", { timeout: 5_000 });
      await next.click();
      const round = (await (await started).json()).round;
      assert.equal(round.scope, "ahead");
      assert.notEqual(round.id, roundId, `${label}后应开新的一组`);
      roundId = round.id;
      await dialog.locator("button.study-verdict.known").waitFor();
    }
    await finishGroup("第 2 组提前学习");
    assert.equal(dealt.size, 15, "三组共 15 个不同的词");
    await aheadPage.close();
    step("提前学习完成后，结算页「提前学习」可在原窗口接着开下一组");

    assert.deepEqual(errors, []);
    step("无 console.error / pageerror");
  } finally {
    await browser?.close();
    server.kill();
    await new Promise((done) => setTimeout(done, 300));
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
