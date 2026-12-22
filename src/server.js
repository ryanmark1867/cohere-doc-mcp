#!/usr/bin/env node
// Cohere Docs MCP server: an analogue of Google's Developer Knowledge MCP server
// (search_documents / get_documents / answer_query) for https://docs.cohere.com.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Corpus, CONFIG, toUrl } from "./corpus.js";

const corpus = new Corpus();
const WAIT_MS = Number(process.env.COHERE_DOCS_FIRST_CALL_WAIT_MS || 25_000);
const ANSWER_MODEL = process.env.COHERE_ANSWER_MODEL || "command-a-03-2025";

const text = (s) => ({ content: [{ type: "text", text: s }] });
const json = (o) => text(JSON.stringify(o, null, 2));
const fail = (s) => ({ ...text(s), isError: true });

function indexNote(state) {
  if (state === "full") return undefined;
  if (state === "catalog")
    return "Full-text index is still building; results are ranked on page titles/descriptions only. Retry in ~1 minute for passage-level results.";
  return "Index not available yet (first run downloads ~300+ pages). Retry shortly.";
}

const server = new McpServer({ name: "cohere-docs", version: "0.1.0" });

server.registerTool(
  "search_documents",
  {
    title: "Search Cohere documentation",
    description:
      "Search Cohere's public developer documentation (docs.cohere.com: guides, model pages, API reference, cookbooks, release notes). " +
      "Returns ranked passages with their parent page `name` and `url`. Use get_documents with the returned names to read full pages.",
    inputSchema: {
      query: z.string().min(1).describe("Natural-language or keyword query, e.g. 'rerank with structured data' or 'embed input_type values'"),
      page_size: z.number().int().min(1).max(25).default(8).describe("Number of passages to return"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ query, page_size }) => {
    const state = await corpus.ready(WAIT_MS);
    const hits = corpus.search(query, page_size);
    return json({
      index: { state, version: CONFIG.version, built_at: corpus.builtAt, note: indexNote(state) },
      results: hits.map((h) => ({
        name: h.name,
        url: toUrl(h.name),
        title: h.title,
        section: h.heading,
        content: h.text,
        score: Number(h.score.toFixed(3)),
      })),
    });
  }
);

server.registerTool(
  "get_documents",
  {
    title: "Get Cohere documentation pages",
    description:
      "Fetch the full Markdown content of one or more docs.cohere.com pages. Accepts `name`s from search_documents, full URLs, or paths like '/v2/docs/rerank-overview'.",
    inputSchema: {
      names: z.array(z.string().min(1)).min(1).max(20).describe("Page names, URLs or paths (max 20)"),
      max_chars_per_document: z.number().int().min(500).max(200_000).default(60_000).describe("Truncate each page to this many characters"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ names, max_chars_per_document }) => {
    const docs = await Promise.all(
      names.map(async (n) => {
        try {
          const d = await corpus.getPage(n);
          if (d.content && d.content.length > max_chars_per_document)
            return { ...d, content: d.content.slice(0, max_chars_per_document), truncated: true };
          return d;
        } catch (e) {
          return { name: n, error: String(e.message || e) };
        }
      })
    );
    return json({ documents: docs });
  }
);

server.registerTool(
  "answer_query",
  {
    title: "Answer a question from Cohere documentation",
    description:
      "Answer a question grounded in Cohere's documentation. Retrieves the most relevant passages and, when COHERE_API_KEY is set, " +
      "generates a cited answer with Cohere's Chat API (RAG). Without a key it returns the top passages for you to synthesize.",
    inputSchema: {
      query: z.string().min(1).describe("The question to answer"),
      max_passages: z.number().int().min(1).max(20).default(8),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ query, max_passages }) => {
    const state = await corpus.ready(WAIT_MS);
    const hits = corpus.search(query, max_passages);
    if (!hits.length) return json({ answer: null, note: indexNote(state) || "No matching documentation found.", sources: [] });

    const sources = hits.map((h, i) => ({ id: `doc_${i}`, title: h.title, section: h.heading, url: toUrl(h.name), snippet: h.text }));
    const key = process.env.COHERE_API_KEY || process.env.CO_API_KEY;
    if (!key) {
      return json({
        answer: null,
        note: "COHERE_API_KEY not set, so no generated answer. Synthesize an answer from these passages and cite their URLs.",
        index_note: indexNote(state),
        sources,
      });
    }

    try {
      const res = await fetch("https://api.cohere.com/v2/chat", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
        signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({
          model: ANSWER_MODEL,
          messages: [
            { role: "system", content: "Answer questions about Cohere's products and API using only the provided documentation excerpts. If they don't contain the answer, say so." },
            { role: "user", content: query },
          ],
          documents: sources.map((s) => ({ id: s.id, data: { title: `${s.title} — ${s.section}`, url: s.url, snippet: s.snippet } })),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return fail(`Cohere Chat API error ${res.status}: ${body.message || JSON.stringify(body)}\n\nTop passages:\n` + JSON.stringify(sources, null, 2));
      const answer = (body.message?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
      const cited = new Set();
      for (const c of body.message?.citations || []) for (const s of c.sources || []) if (s.id) cited.add(s.id);
      return json({
        answer,
        model: ANSWER_MODEL,
        citations: (body.message?.citations || []).map((c) => ({ text: c.text, sources: [...new Set((c.sources || []).map((s) => sources.find((x) => x.id === s.id)?.url).filter(Boolean))] })),
        // Several cited passages can come from one page; list each page once.
        sources: [...new Map(sources.filter((s) => cited.has(s.id)).map(({ snippet, id, ...rest }) => [rest.url, rest])).values()],
        index_note: indexNote(state),
      });
    } catch (e) {
      return fail(`answer_query failed: ${e.message || e}`);
    }
  }
);

// Start warming the index immediately so the first tool call is fast.
corpus.ensure();
await server.connect(new StdioServerTransport());
console.error(`[cohere-docs] MCP server ready on stdio (docs version ${CONFIG.version}, cache ${CONFIG.cacheDir})`);
