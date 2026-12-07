import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createApp, type CreateAppOptions } from "../src/app.js";

interface TestServer {
  baseUrl: string;
  close(): Promise<void>;
}

async function startServer(options: CreateAppOptions = {}): Promise<TestServer> {
  const server: Server = createApp(options).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () =>
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

const INDEX_HTML = '<!doctype html><title>__VACAB_SPA_INDEX__</title><div id="root"></div>';
const ASSET_JS = 'globalThis.__vacabAsset = "app-abc123";';

let staticDir: string;

before(async () => {
  staticDir = await mkdtemp(path.join(tmpdir(), "vacab-static-"));
  await writeFile(path.join(staticDir, "index.html"), INDEX_HTML, "utf8");
  const assetsDir = path.join(staticDir, "assets");
  await mkdir(assetsDir, { recursive: true });
  await writeFile(path.join(assetsDir, "app-abc123.js"), ASSET_JS, "utf8");
});

after(async () => {
  if (staticDir) {
    await rm(staticDir, { recursive: true, force: true });
  }
});

test("GET / serves index.html with a no-cache policy", async () => {
  const server = await startServer({ staticDir });
  try {
    const response = await fetch(`${server.baseUrl}/`);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assert.equal(await response.text(), INDEX_HTML);
  } finally {
    await server.close();
  }
});

test("GET /assets/* serves hashed assets with an immutable cache policy", async () => {
  const server = await startServer({ staticDir });
  try {
    const response = await fetch(`${server.baseUrl}/assets/app-abc123.js`);

    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.equal(await response.text(), ASSET_JS);
  } finally {
    await server.close();
  }
});

test("GET /wordbook deep links fall back to index.html", async () => {
  const server = await startServer({ staticDir });
  try {
    const response = await fetch(`${server.baseUrl}/wordbook`);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assert.equal(await response.text(), INDEX_HTML);
  } finally {
    await server.close();
  }
});

test("GET /api/unknown still returns the JSON 404 while static serving is enabled", async () => {
  const server = await startServer({ staticDir });
  try {
    const response = await fetch(`${server.baseUrl}/api/unknown`);

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), {
      error: { code: "NOT_FOUND", message: "Route not found" },
    });
  } finally {
    await server.close();
  }
});

test("same-origin API requests are allowed even outside the CORS allowlist", async () => {
  // No frontendOrigins override, so the default localhost:5173 allowlist applies;
  // the random test port is not in it, proving the same-origin branch is what allows it.
  const server = await startServer({ staticDir });
  try {
    const response = await fetch(`${server.baseUrl}/api/health`, {
      headers: { origin: server.baseUrl },
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), server.baseUrl);
  } finally {
    await server.close();
  }
});

test("cross-origin API requests outside the allowlist are rejected", async () => {
  const server = await startServer({ staticDir });
  try {
    const response = await fetch(`${server.baseUrl}/api/health`, {
      headers: { origin: "http://evil.example" },
    });

    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.deepEqual(await response.json(), {
      error: { code: "CORS_ORIGIN_DENIED", message: "Origin is not allowed" },
    });
  } finally {
    await server.close();
  }
});

test("without a static dir, non-API routes keep returning the JSON 404", async () => {
  const server = await startServer();
  try {
    const response = await fetch(`${server.baseUrl}/wordbook`);

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), {
      error: { code: "NOT_FOUND", message: "Route not found" },
    });
  } finally {
    await server.close();
  }
});

test("unknown non-API paths return HTTP 404 with 404.html when present, and pre-rendered routes serve their HTML", async () => {
  const seoDir = await mkdtemp(path.join(tmpdir(), "vacab-seo-static-"));
  try {
    const homeHtml = '<!doctype html><title>Home</title><div id="root">Home</div>';
    const appShellHtml = '<!doctype html><title>WeVocab</title><div id="root"></div>';
    const marketHtml = '<!doctype html><title>Market</title><div id="root">Market</div>';
    const notFoundHtml = '<!doctype html><meta name="robots" content="noindex, follow"><title>404</title><div id="root">404</div>';
    await writeFile(path.join(seoDir, "index.html"), homeHtml, "utf8");
    await writeFile(path.join(seoDir, "app.html"), appShellHtml, "utf8");
    await writeFile(path.join(seoDir, "404.html"), notFoundHtml, "utf8");
    await mkdir(path.join(seoDir, "marketplace"), { recursive: true });
    await writeFile(path.join(seoDir, "marketplace", "index.html"), marketHtml, "utf8");
    await writeFile(path.join(seoDir, "robots.txt"), "User-agent: *\nAllow: /\n", "utf8");
    await writeFile(path.join(seoDir, "sitemap.xml"), '<?xml version="1.0" encoding="UTF-8"?><urlset></urlset>', "utf8");
    await writeFile(path.join(seoDir, "llms.txt"), "# WeVocab\n", "utf8");

    const server = await startServer({ staticDir: seoDir });
    try {
      const market = await fetch(`${server.baseUrl}/marketplace`, { redirect: "manual" });
      assert.equal(market.status, 200);
      assert.equal(await market.text(), marketHtml);

      const upperMarket = await fetch(`${server.baseUrl}/Marketplace`, { redirect: "manual" });
      assert.equal(upperMarket.status, 200);
      assert.equal(await upperMarket.text(), marketHtml);

      const upperFlashcards = await fetch(`${server.baseUrl}/Flashcards`, { redirect: "manual" });
      assert.equal(upperFlashcards.status, 200);
      assert.equal(await upperFlashcards.text(), appShellHtml);

      const dynamicBook = await fetch(`${server.baseUrl}/marketplace/catalog-abc123`);
      assert.equal(dynamicBook.status, 200);
      assert.equal(await dynamicBook.text(), appShellHtml);

      const missing = await fetch(`${server.baseUrl}/nonexistent-route-check`);
      assert.equal(missing.status, 404);
      assert.equal(missing.headers.get("cache-control"), "no-cache");
      assert.equal(await missing.text(), notFoundHtml);

      const robots = await fetch(`${server.baseUrl}/robots.txt`);
      assert.equal(robots.status, 200);
      assert.match(robots.headers.get("content-type") ?? "", /^text\/plain/i);
      assert.equal(await robots.text(), "User-agent: *\nAllow: /\n");

      const sitemap = await fetch(`${server.baseUrl}/sitemap.xml`);
      assert.equal(sitemap.status, 200);
      assert.match(sitemap.headers.get("content-type") ?? "", /xml/i);

      const llms = await fetch(`${server.baseUrl}/llms.txt`);
      assert.equal(llms.status, 200);
      assert.match(llms.headers.get("content-type") ?? "", /^text\/plain/i);
      assert.equal(await llms.text(), "# WeVocab\n");
    } finally {
      await server.close();
    }
  } finally {
    await rm(seoDir, { recursive: true, force: true });
  }
});
