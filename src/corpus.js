// Crawls docs.cohere.com via its llms.txt tree + sitemap, fetches each page's
// Markdown (append ".md"), chunks it by heading and builds a BM25 index.
// All logging goes to stderr: stdout belongs to the MCP stdio transport.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const HOST = "https://docs.cohere.com";
const UA = "cohere-docs-mcp/0.1 (+https://modelcontextprotocol.io)";

const env = process.env;
export const CONFIG = {
  version: env.COHERE_DOCS_VERSION || "v2", // "v2" (default) or "v1"
  cacheDir: env.COHERE_DOCS_CACHE_DIR || path.join(os.homedir(), ".cache", "cohere-docs-mcp"),
  ttlHours: Number(env.COHERE_DOCS_CACHE_TTL_HOURS || 24),
  concurrency: Number(env.COHERE_DOCS_CONCURRENCY || 6),
  maxPages: Number(env.COHERE_DOCS_MAX_PAGES || 2000),
};

const log = (...a) => console.error("[cohere-docs]", ...a);

// ---------- fetching ----------

async function fetchText(url, { retries = 3 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "user-agent": UA, accept: "text/markdown, text/plain;q=0.9, */*;q=0.1" },
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) return { ok: false, status: res.status, text: "" };
      return { ok: true, status: res.status, text: await res.text(), contentType: res.headers.get("content-type") || "" };
    } catch (e) {
      if (attempt >= retries) return { ok: false, status: 0, text: "", error: String(e) };
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    })
  );
  return out;
}

// ---------- URL / name normalisation ----------

// Canonical page name: "docs.cohere.com/<path>" without ".md", query, hash or trailing slash.
export function toName(input) {
  let s = String(input).trim();
  if (s.startsWith("documents/")) s = s.slice("documents/".length);
  if (!/^https?:\/\//.test(s)) s = s.startsWith("docs.cohere.com") ? "https://" + s : HOST + (s.startsWith("/") ? "" : "/") + s;
  const u = new URL(s);
  if (u.hostname !== "docs.cohere.com") throw new Error(`Not a docs.cohere.com URL: ${input}`);
  let p = u.pathname.replace(/\.md$/, "").replace(/\/+$/, "");
  return "docs.cohere.com" + (p || "");
}
export const toUrl = (name) => "https://" + name;
export const toMdUrl = (name) => "https://" + (name === "docs.cohere.com" ? "docs.cohere.com/index" : name) + ".md";

// Fern serves the same page at /docs/x and /v2/docs/x (default version). Collapse so we
// don't index duplicates; prefer the versioned form.
function dedupeKey(name) {
  return name.replace(/^docs\.cohere\.com\/(v1|v2)\//, "docs.cohere.com/");
}

// ---------- llms.txt + sitemap discovery ----------

const LINK_RE = /^\s*-\s*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)(?::\s*(.*))?$/;

export async function discover() {
  const pages = new Map(); // dedupeKey -> {name,title,description,section}
  const seenIdx = new Set();
  const queue = [{ url: `${HOST}/${CONFIG.version}/llms.txt`, section: "" }];

  while (queue.length) {
    const batch = queue.splice(0, CONFIG.concurrency);
    await Promise.all(
      batch.map(async ({ url, section }) => {
        if (seenIdx.has(url)) return;
        seenIdx.add(url);
        const r = await fetchText(url);
        if (!r.ok) return log("index fetch failed", url, r.status, r.error || "");
        let heading = section;
        for (const line of r.text.split("\n")) {
          if (line.startsWith("# ") && !section) heading = line.slice(2).trim();
          const m = line.match(LINK_RE);
          if (!m) continue;
          const [, title, href, desc] = m;
          const u = new URL(href);
          if (u.hostname !== "docs.cohere.com") continue;
          if (u.pathname.endsWith("/llms.txt")) {
            // Stay inside the chosen API version's tree.
            const other = CONFIG.version === "v2" ? "/v1/" : "/v2/";
            if (!u.pathname.startsWith(other) && !seenIdx.has(u.href)) queue.push({ url: u.href, section: title });
            continue;
          }
          if (!u.pathname.endsWith(".md")) continue; // skip openapi.json/yaml (huge) etc.
          const name = toName(u.href);
          const key = dedupeKey(name);
          if (!pages.has(key)) pages.set(key, { name, title: title.trim(), description: (desc || "").trim(), section: heading });
        }
      })
    );
  }
  log(`llms.txt tree: ${seenIdx.size} indexes, ${pages.size} pages`);

  // Sitemap catches pages the llms.txt tree omits.
  const sm = await fetchText(`${HOST}/sitemap.xml`);
  let added = 0;
  if (sm.ok) {
    for (const [, loc] of sm.text.matchAll(/<loc>([^<]+)<\/loc>/g)) {
      let name;
      try { name = toName(loc); } catch { continue; }
      const otherV = CONFIG.version === "v2" ? "docs.cohere.com/v1/" : "docs.cohere.com/v2/";
      if (name.startsWith(otherV)) continue;
      const key = dedupeKey(name);
      if (!pages.has(key)) { pages.set(key, { name, title: "", description: "", section: "" }); added++; }
    }
  }
  log(`sitemap added ${added} pages`);
  return [...pages.values()].slice(0, CONFIG.maxPages);
}

// ---------- Markdown cleanup + chunking ----------

// Every .md response starts with a boilerplate blockquote preamble ("This page is for
// version...", "For clean Markdown...", "connect to the MCP server..."). Strip it.
export function cleanMarkdown(md) {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length && (lines[i].trim() === "" || /^>\s*(This page is for|For other versions|- v[12] API|For clean Markdown|For a complete documentation|For AI client integration|\*\*Note:\*\* This page contains)/.test(lines[i]))) i++;
  return lines.slice(i).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Fern answers unknown pages with HTTP 200 and a "Page Not Found" body (a soft 404).
export const isSoft404 = (md) => /^# Page Not Found\s+This page does not exist\./.test(md);

function titleFrom(md) {
  const m = md.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : "";
}

const MAX_CHUNK = 2000;
export function chunk(page, md) {
  const out = [];
  let heading = page.title;
  let buf = [];
  let inFence = false;
  const flush = () => {
    const text = buf.join("\n").trim();
    buf = [];
    if (!text) return;
    for (let s = 0; s < text.length; s += MAX_CHUNK) out.push({ heading, text: text.slice(s, s + MAX_CHUNK) });
  };
  for (const line of md.split("\n")) {
    if (/^```/.test(line)) inFence = !inFence; // don't split on "#" comments inside code
    const h = !inFence && line.match(/^(#{1,3})\s+(.+)$/);
    if (h) { flush(); heading = h[2].trim(); continue; }
    buf.push(line);
  }
  flush();
  return out;
}

// ---------- BM25 ----------

const STOP = new Set("a an and are as at be by for from how i in is it of on or that the this to use using what when where which with you your can do does".split(" "));
export function tokenize(s) {
  return (s.toLowerCase().match(/[a-z0-9][a-z0-9_.+-]*[a-z0-9]|[a-z0-9]/g) || []).filter((t) => !STOP.has(t));
}

export class Bm25 {
  constructor(docs, { k1 = 1.2, b = 0.75 } = {}) {
    this.k1 = k1; this.b = b; this.docs = docs;
    this.tf = docs.map((d) => {
      const m = new Map();
      for (const t of d.tokens) m.set(t, (m.get(t) || 0) + 1);
      return m;
    });
    this.len = docs.map((d) => d.tokens.length);
    this.avg = this.len.reduce((a, b) => a + b, 0) / Math.max(1, docs.length);
    this.df = new Map();
    for (const m of this.tf) for (const t of m.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
  }
  search(query, k = 10) {
    const q = [...new Set(tokenize(query))];
    const N = this.docs.length;
    const scores = [];
    for (let i = 0; i < N; i++) {
      let s = 0;
      for (const t of q) {
        const f = this.tf[i].get(t);
        if (!f) continue;
        const idf = Math.log(1 + (N - this.df.get(t) + 0.5) / (this.df.get(t) + 0.5));
        s += idf * ((f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * this.len[i]) / this.avg)));
      }
      if (s > 0) scores.push([s * (this.docs[i].boost || 1), i]);
    }
    return scores.sort((a, b) => b[0] - a[0]).slice(0, k).map(([score, i]) => ({ score, ...this.docs[i] }));
  }
}

// ---------- Corpus (catalog -> full text, cached on disk) ----------

export class Corpus {
  constructor() {
    this.pages = [];      // [{name,title,description,section}]
    this.chunks = [];     // [{name,title,heading,text}]
    this.catalogIndex = null;
    this.fullIndex = null;
    this.state = "empty"; // empty | catalog | full
    this.builtAt = null;
    this._building = null;
    this.cacheFile = path.join(CONFIG.cacheDir, `index-${CONFIG.version}.json`);
  }

  _indexCatalog() {
    this.catalogIndex = new Bm25(this.pages.map((p) => ({
      name: p.name, title: p.title, heading: p.title, text: p.description,
      tokens: tokenize(`${p.title} ${p.title} ${p.description} ${p.section} ${p.name.split("/").pop().replace(/-/g, " ")}`),
    })));
  }
  _indexFull() {
    this.fullIndex = new Bm25(this.chunks.map((c) => ({
      ...c,
      // Repeat title/heading so matches there outweigh passing mentions in body text.
      tokens: tokenize(`${c.title} ${c.title} ${c.heading} ${c.heading} ${c.text}`),
    })));
  }

  async loadCache() {
    try {
      const raw = JSON.parse(await fs.readFile(this.cacheFile, "utf8"));
      this.pages = raw.pages; this.chunks = raw.chunks; this.builtAt = raw.builtAt;
      this._indexCatalog(); this._indexFull(); this.state = "full";
      const ageH = (Date.now() - Date.parse(raw.builtAt)) / 3.6e6;
      log(`loaded cache (${this.pages.length} pages, ${this.chunks.length} chunks, ${ageH.toFixed(1)}h old)`);
      return ageH < CONFIG.ttlHours;
    } catch {
      return false;
    }
  }

  // Idempotent: concurrent callers share one build.
  ensure() {
    const fresh = this.builtAt && (Date.now() - Date.parse(this.builtAt)) / 3.6e6 < CONFIG.ttlHours;
    if (this.state === "full" && fresh) return Promise.resolve();
    if (!this._building) {
      this._building = (async () => {
        // Only read the disk cache on startup; afterwards a stale index triggers a
        // background rebuild while the old index keeps serving.
        const fresh = this.state === "empty" ? await this.loadCache() : false;
        if (!fresh) await this.rebuild();
      })().catch((e) => log("build failed:", e)).finally(() => { this._building = null; });
    }
    return this._building;
  }

  async rebuild() {
    const t0 = Date.now();
    const pages = await discover();
    if (this.state === "empty") { this.pages = pages; this._indexCatalog(); this.state = "catalog"; }

    const chunks = [];
    let failed = 0;
    await pool(pages, CONFIG.concurrency, async (p) => {
      const r = await fetchText(toMdUrl(p.name));
      if (!r.ok || !/markdown|text\/plain/.test(r.contentType)) { failed++; return; }
      const md = cleanMarkdown(r.text);
      if (isSoft404(md)) { failed++; return; }
      if (!p.title) p.title = titleFrom(md) || p.name.split("/").pop();
      for (const c of chunk(p, md)) chunks.push({ name: p.name, title: p.title, heading: c.heading, text: c.text });
    });
    this.pages = pages; this.chunks = chunks; this.builtAt = new Date().toISOString();
    this._indexCatalog(); this._indexFull(); this.state = "full";
    log(`indexed ${pages.length} pages (${failed} failed) into ${chunks.length} chunks in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    await fs.mkdir(CONFIG.cacheDir, { recursive: true });
    const tmp = this.cacheFile + ".tmp";
    await fs.writeFile(tmp, JSON.stringify({ builtAt: this.builtAt, version: CONFIG.version, pages, chunks }));
    await fs.rename(tmp, this.cacheFile);
  }

  // Wait up to `ms` for the full index; fall back to the title/description catalog.
  async ready(ms) {
    const p = this.ensure();
    if (this.state !== "full") await Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
    // Give discovery a moment to produce at least the catalog.
    for (let i = 0; this.state === "empty" && i < 40; i++) await new Promise((r) => setTimeout(r, 250));
    return this.state;
  }

  search(query, k) {
    if (this.state === "full") return this.fullIndex.search(query, k);
    if (this.state === "catalog") return this.catalogIndex.search(query, k);
    return [];
  }

  async getPage(nameOrUrl) {
    const name = toName(nameOrUrl);
    const r = await fetchText(toMdUrl(name));
    if (!r.ok) return { name, url: toUrl(name), error: `HTTP ${r.status || r.error}` };
    if (!/markdown|text\/plain/.test(r.contentType)) return { name, url: toUrl(name), error: `Unexpected content type ${r.contentType} (page may not exist)` };
    const content = cleanMarkdown(r.text);
    if (isSoft404(content)) {
      const similar = [...content.matchAll(/^\s*-\s*\[([^\]]+)\]\(([^)]+)\)/gm)].map(([, title, url]) => ({ title, name: toName(url) }));
      return { name, url: toUrl(name), error: "Page not found", similar_pages: similar };
    }
    return { name, url: toUrl(name), title: titleFrom(content), content };
  }
}
