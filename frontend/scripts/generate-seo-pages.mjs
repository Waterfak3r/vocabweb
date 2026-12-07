import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const distDir = resolve(root, "dist");
const seoContent = JSON.parse(
  await readFile(resolve(root, "src", "data", "seoContent.json"), "utf8"),
);

const { site, routes, homeGuide, staticPages } = seoContent;
const SITE_URL = site.url.replace(/\/+$/, "");

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function serializeJsonLd(graph) {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": graph,
  }).replaceAll("<", "\\u003c");
}

function absoluteUrl(routePath) {
  return routePath === "/" ? `${SITE_URL}/` : `${SITE_URL}${routePath}`;
}

const PERSON_ID = `${site.authorUrl.replace(/\/+$/, "")}/#person`;
const WEBSITE_ID = `${SITE_URL}/#website`;
const APP_ID = `${SITE_URL}/#webapp`;

const sharedNodes = [
  {
    "@type": "Person",
    "@id": PERSON_ID,
    name: site.authorName,
    alternateName: ["Waterfak3r", "Wonderfaker"],
    url: site.authorUrl,
    sameAs: ["https://github.com/Waterfak3r", site.authorUrl],
  },
  {
    "@type": "WebSite",
    "@id": WEBSITE_ID,
    url: `${SITE_URL}/`,
    name: site.name,
    alternateName: site.alternateNames,
    description: routes["/"].description,
    inLanguage: "zh-CN",
    author: { "@id": PERSON_ID },
    publisher: { "@id": PERSON_ID },
  },
  {
    "@type": "WebApplication",
    "@id": APP_ID,
    url: `${SITE_URL}/`,
    name: site.name,
    alternateName: site.alternateNames,
    description: homeGuide.lead,
    applicationCategory: "EducationalApplication",
    operatingSystem: "Web",
    inLanguage: ["zh-CN", "en"],
    isAccessibleForFree: true,
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "CNY",
    },
    featureList: homeGuide.features.map((item) => item.title),
    author: { "@id": PERSON_ID },
    sameAs: [site.authorProjectUrl, site.repo],
    softwareHelp: {
      "@type": "CreativeWork",
      url: `${SITE_URL}/sources`,
    },
  },
  {
    "@type": "SoftwareSourceCode",
    "@id": `${SITE_URL}/#source-code`,
    name: site.name,
    codeRepository: site.repo,
    license: "https://opensource.org/license/mit",
    author: { "@id": PERSON_ID },
    targetProduct: { "@id": APP_ID },
  },
];

function jsonLdForRoute(routePath) {
  const meta = routes[routePath];
  if (!meta || !meta.canonicalPath) return null;
  const url = absoluteUrl(meta.canonicalPath);
  const pageNode = {
    "@type": routePath === "/marketplace" ? "CollectionPage" : "WebPage",
    "@id": `${url}#webpage`,
    url,
    name: meta.title,
    description: meta.description,
    inLanguage: "zh-CN",
    isPartOf: { "@id": WEBSITE_ID },
    about: { "@id": APP_ID },
    dateModified: site.lastModified,
  };
  const nodes = [...sharedNodes, pageNode];
  if (routePath === "/") {
    nodes.push({
      "@type": "FAQPage",
      "@id": `${SITE_URL}/#faq`,
      isPartOf: { "@id": `${url}#webpage` },
      mainEntity: homeGuide.faqs.map((item) => ({
        "@type": "Question",
        name: item.q,
        acceptedAnswer: {
          "@type": "Answer",
          text: item.a,
        },
      })),
    });
  }
  return serializeJsonLd(nodes);
}

function buildHeadTags(routePath) {
  const meta = routes[routePath];
  const canonicalUrl = meta.canonicalPath ? absoluteUrl(meta.canonicalPath) : null;
  const lines = [
    `<title>${escapeHtml(meta.title)}</title>`,
    `<meta name="description" content="${escapeHtml(meta.description)}" />`,
    `<meta name="author" content="${escapeHtml(site.authorName)}" />`,
    `<meta name="robots" content="${escapeHtml(meta.robots)}" />`,
    `<link rel="alternate" type="text/plain" href="/llms.txt" title="LLMs.txt" />`,
  ];
  if (canonicalUrl) {
    lines.push(`<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />`);
  }
  lines.push(
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${escapeHtml(site.name)}" />`,
    `<meta property="og:locale" content="zh_CN" />`,
    `<meta property="og:title" content="${escapeHtml(meta.title)}" />`,
    `<meta property="og:description" content="${escapeHtml(meta.description)}" />`,
    `<meta property="og:image" content="${escapeHtml(site.ogImage)}" />`,
    `<meta property="og:image:alt" content="${escapeHtml(site.ogImageAlt)}" />`,
  );
  if (canonicalUrl) {
    lines.push(`<meta property="og:url" content="${escapeHtml(canonicalUrl)}" />`);
  }
  lines.push(
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${escapeHtml(meta.title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(meta.description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(site.ogImage)}" />`,
  );
  const ld = jsonLdForRoute(routePath);
  if (ld) {
    lines.push(`<script type="application/ld+json">${ld}</script>`);
  }
  return lines.map((line) => `    ${line}`).join("\n");
}

function buildDynamicShellHeadTags() {
  const description = routes["/"].description;
  const lines = [
    `<title>${escapeHtml(site.name)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}" />`,
    `<meta name="author" content="${escapeHtml(site.authorName)}" />`,
    `<meta name="robots" content="index, follow" />`,
    `<link rel="alternate" type="text/plain" href="/llms.txt" title="LLMs.txt" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${escapeHtml(site.name)}" />`,
    `<meta property="og:locale" content="zh_CN" />`,
    `<meta property="og:title" content="${escapeHtml(site.name)}" />`,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
    `<meta property="og:image" content="${escapeHtml(site.ogImage)}" />`,
    `<meta property="og:image:alt" content="${escapeHtml(site.ogImageAlt)}" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${escapeHtml(site.name)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(site.ogImage)}" />`,
  ];
  return lines.map((line) => `    ${line}`).join("\n");
}

function renderStaticShell(innerHtml) {
  return [
    `<div class="seo-static-fallback app-shell">`,
    `  <header class="site-header">`,
    `    <a class="brand" href="/"><span class="brand-mark" aria-hidden="true">W</span><span class="brand-name">${escapeHtml(site.name)}</span></a>`,
    `    <nav class="main-nav" aria-label="主导航">`,
    `      <a class="nav-link" href="/">查词</a>`,
    `      <a class="nav-link" href="/marketplace">单词广场</a>`,
    `      <a class="nav-link" href="/wordbook">我的单词本</a>`,
    `      <a class="nav-link" href="/messages">留言</a>`,
    `      <a class="nav-link" href="/sources">词典来源</a>`,
    `      <a class="nav-link" href="/privacy">隐私说明</a>`,
    `    </nav>`,
    `  </header>`,
    `  <main id="main-content" class="site-main">`,
    innerHtml,
    `  </main>`,
    `  <footer class="site-footer">`,
    `    <span class="footer-copy">${escapeHtml(site.name)} — ${escapeHtml(site.tagline)}`,
    `      <a href="/marketplace">单词广场</a>`,
    `      <a href="/sources">词典来源</a>`,
    `      <a href="/privacy">隐私说明</a>`,
    `      <a href="${escapeHtml(site.authorProjectUrl)}">项目介绍（${escapeHtml(site.authorName)}）</a>`,
    `      <a href="${escapeHtml(site.repo)}">GitHub</a>`,
    `    </span>`,
    `  </footer>`,
    `</div>`,
  ].join("\n");
}

function renderHomeStaticBody() {
  const featuresHtml = homeGuide.features
    .map(
      (feature) =>
        `      <li class="home-guide-feature"><h4>${escapeHtml(feature.title)}</h4><p>${escapeHtml(feature.body)}</p></li>`,
    )
    .join("\n");
  const faqsHtml = homeGuide.faqs
    .map(
      (item) =>
        `      <div class="home-guide-faq-item"><dt>${escapeHtml(item.q)}</dt><dd>${escapeHtml(item.a)}</dd></div>`,
    )
    .join("\n");
  return renderStaticShell(
    [
      `    <section class="page" aria-labelledby="home-title">`,
      `      <div>`,
      `        <h1 class="seo-static-title" id="home-title">${escapeHtml(site.name)} — ${escapeHtml(homeGuide.title)}</h1>`,
      `        <p class="seo-static-subtitle">查词、收藏、复习，按你的节奏来</p>`,
      `      </div>`,
      `      <section class="home-product-guide" aria-labelledby="home-guide-title">`,
      `        <div class="home-guide-intro">`,
      `          <p class="home-guide-eyebrow">${escapeHtml(homeGuide.eyebrow)}</p>`,
      `          <h2 id="home-guide-title">${escapeHtml(homeGuide.title)}</h2>`,
      `          <p>${escapeHtml(homeGuide.lead)}</p>`,
      `        </div>`,
      `        <div class="home-guide-block">`,
      `          <h3>${escapeHtml(homeGuide.featuresTitle)}</h3>`,
      `          <ul class="home-guide-features">`,
      featuresHtml,
      `          </ul>`,
      `        </div>`,
      `        <div class="home-guide-block">`,
      `          <h3>${escapeHtml(homeGuide.faqTitle)}</h3>`,
      `          <dl class="home-guide-faq">`,
      faqsHtml,
      `          </dl>`,
      `        </div>`,
      `      </section>`,
      `    </section>`,
    ].join("\n"),
  );
}

function renderStaticPageBody(routePath) {
  const page = staticPages[routePath];
  if (!page) {
    const meta = routes[routePath];
    return renderStaticShell(
      `    <section class="sources-page"><h1>${escapeHtml(meta.title)}</h1><p>${escapeHtml(meta.description)}</p></section>`,
    );
  }
  const sectionsHtml = page.sections
    .map(
      (section) =>
        `      <article><h2>${escapeHtml(section.title)}</h2><p>${escapeHtml(section.body)}</p></article>`,
    )
    .join("\n");
  return renderStaticShell(
    [
      `    <section class="sources-page">`,
      `      <h1>${escapeHtml(page.heading)}</h1>`,
      `      <p>${escapeHtml(page.subtitle)}</p>`,
      sectionsHtml,
      `    </section>`,
    ].join("\n"),
  );
}

function applyTemplate(baseHtml, routePath) {
  const headMarker = /<!-- SEO_HEAD_START -->[\s\S]*?<!-- SEO_HEAD_END -->/;
  if (!headMarker.test(baseHtml)) {
    throw new Error("Missing <!-- SEO_HEAD_START --> ... <!-- SEO_HEAD_END --> markers in dist/index.html");
  }
  const rootMarker = /<div id="root"><\/div>/;
  if (!rootMarker.test(baseHtml)) {
    throw new Error('Missing <div id="root"></div> placeholder in dist/index.html');
  }
  const staticBody =
    routePath === "/" ? renderHomeStaticBody() : renderStaticPageBody(routePath);
  return baseHtml
    .replace(headMarker, () => buildHeadTags(routePath))
    .replace(rootMarker, () => `<div id="root">\n${staticBody}\n    </div>`);
}

function applyDynamicShellTemplate(baseHtml) {
  const headMarker = /<!-- SEO_HEAD_START -->[\s\S]*?<!-- SEO_HEAD_END -->/;
  if (!headMarker.test(baseHtml)) {
    throw new Error("Missing <!-- SEO_HEAD_START --> ... <!-- SEO_HEAD_END --> markers in dist/index.html");
  }
  return baseHtml.replace(headMarker, () => buildDynamicShellHeadTags());
}

function buildRobotsTxt() {
  const userAgents = [
    "GPTBot",
    "OAI-SearchBot",
    "ChatGPT-User",
    "ClaudeBot",
    "Claude-SearchBot",
    "Claude-User",
    "PerplexityBot",
    "Perplexity-User",
    "Google-Extended",
    "Applebot-Extended",
    "Googlebot",
    "bingbot",
    "Bytespider",
    "Baiduspider",
    "*",
  ];
  const rules = [
    "Allow: /",
    "Allow: /api/catalog/",
    "Allow: /api/auth/me",
    "Allow: /api/searches/popular",
    "Allow: /api/messages",
    "Allow: /api/words/",
    "Allow: /api/site-settings",
    "Disallow: /api/",
    "Disallow: /account",
    "Disallow: /marketplace/contributions",
  ].join("\n");
  const blocks = userAgents.map((ua) => `User-agent: ${ua}\n${rules}`);
  return `${blocks.join("\n\n")}\n\nSitemap: ${SITE_URL}/sitemap.xml\n`;
}

function buildSitemapXml() {
  const urls = Object.entries(routes)
    .filter(([, meta]) => meta.sitemap && meta.canonicalPath)
    .map(([routePath, meta]) => {
      const loc = absoluteUrl(meta.canonicalPath);
      const priority = routePath === "/" ? "1.0" : routePath === "/marketplace" ? "0.9" : "0.7";
      return [
        "  <url>",
        `    <loc>${escapeHtml(loc)}</loc>`,
        `    <lastmod>${escapeHtml(site.lastModified)}</lastmod>`,
        `    <priority>${priority}</priority>`,
        "  </url>",
      ].join("\n");
    });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    "</urlset>",
    "",
  ].join("\n");
}

function buildLlmsTxt() {
  const publicLinks = Object.entries(routes)
    .filter(([, meta]) => meta.sitemap && meta.canonicalPath)
    .map(([, meta]) => `- [${meta.title}](${absoluteUrl(meta.canonicalPath)}): ${meta.description}`);

  return [
    `# ${site.name}`,
    "",
    `> ${homeGuide.lead}`,
    "",
    "## 产品定位与访问方式",
    "",
    "- 定位：面向所有英语学习者公开免费的在线查词与背单词网站（又称 WeCreate Vocab）。",
    "- 免登录使用：打开网页即可直接查词、建立单词本、使用单词卡与听写练习。",
    "- 公开注册：账号注册面向所有人公开开放；登录后自动合并匿名数据并支持跨设备同步与词书发布。",
    "",
    "## 核心页面",
    "",
    ...publicLinks,
    "",
    "## 开发者与开源仓库",
    "",
    `- 作者主页（${site.authorName}）: ${site.authorUrl}`,
    `- 项目设计说明: ${site.authorProjectUrl}`,
    `- GitHub 开源仓库（MIT）: ${site.repo}`,
    "",
    "## Optional",
    "",
    `- [llms-full.txt](${SITE_URL}/llms-full.txt): 完整功能说明、词典来源与常见问题`,
    "",
  ].join("\n");
}

function buildLlmsFullTxt() {
  const featuresMd = homeGuide.features
    .map((feature) => `### ${feature.title}\n\n${feature.body}`)
    .join("\n\n");
  const sourcesMd = staticPages["/sources"].sections
    .map((section) => `### ${section.title}\n\n${section.body}`)
    .join("\n\n");
  const faqMd = homeGuide.faqs
    .map((item) => `### ${item.q}\n\n${item.a}`)
    .join("\n\n");
  const publicLinks = Object.entries(routes)
    .filter(([, meta]) => meta.sitemap && meta.canonicalPath)
    .map(([, meta]) => `- [${meta.title}](${absoluteUrl(meta.canonicalPath)}): ${meta.description}`)
    .join("\n");

  return [
    `# ${site.name}（WeCreate Vocab）完整说明`,
    "",
    `> ${homeGuide.lead}`,
    "",
    `- 线上地址：${SITE_URL}/`,
    `- 开发者：${site.authorName}（${site.authorUrl}）`,
    `- 项目设计说明：${site.authorProjectUrl}`,
    `- 开源仓库（MIT 许可）：${site.repo}`,
    "- 开放方式：面向大众公开免费使用；免登录即可查词和背词；账号注册面向所有人公开开放。",
    "",
    "## 核心功能",
    "",
    featuresMd,
    "",
    "## 公开页面导航",
    "",
    publicLinks,
    "",
    "## 词典与发音来源",
    "",
    sourcesMd,
    "",
    "## 常见问题",
    "",
    faqMd,
    "",
  ].join("\n");
}

async function writeText(relativePath, content) {
  const fullPath = resolve(distDir, relativePath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

const baseHtml = await readFile(resolve(distDir, "index.html"), "utf8");

const outputTargets = [
  ["/", "index.html"],
  ["/marketplace", "marketplace/index.html"],
  ["/wordbook", "wordbook/index.html"],
  ["/messages", "messages/index.html"],
  ["/sources", "sources/index.html"],
  ["/privacy", "privacy/index.html"],
  ["/account", "account/index.html"],
  ["/marketplace/contributions", "marketplace/contributions/index.html"],
  ["/404", "404.html"],
];

for (const [routePath, relativeFile] of outputTargets) {
  await writeText(relativeFile, applyTemplate(baseHtml, routePath));
}

await writeText("app.html", applyDynamicShellTemplate(baseHtml));
await writeText("robots.txt", buildRobotsTxt());
await writeText("sitemap.xml", buildSitemapXml());
await writeText("llms.txt", buildLlmsTxt());
await writeText("llms-full.txt", buildLlmsFullTxt());

console.log(
  `Generated SEO/GEO assets: ${outputTargets.length} HTML routes + app.html, robots.txt, sitemap.xml, llms.txt, llms-full.txt`,
);
