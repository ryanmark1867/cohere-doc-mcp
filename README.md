# cohere-docs-mcp

An MCP server for Cohere's public developer documentation (https://docs.cohere.com), modelled on
Google's Developer Knowledge MCP server. It exposes the same three tools:

| Tool | What it does |
|---|---|
| `search_documents(query, page_size=8)` | BM25 search over ~315 pages / ~3.5k heading-level passages (guides, model pages, API reference, cookbooks, release notes). Returns passages with the parent page `name` + `url`. |
| `get_documents(names[], max_chars_per_document=60000)` | Full clean Markdown for up to 20 pages. Accepts names, URLs, or paths. Unknown pages return `error` + Cohere's "similar pages". |
| `answer_query(query, max_passages=8)` | Retrieves passages; if `COHERE_API_KEY` is set, generates a cited answer with Cohere's Chat API (RAG with `documents`). Otherwise returns the passages for the client model to synthesize. |

No API key is required for search/get. Read-only, stdio transport.

## How it works

1. **Discovery**: crawls the `llms.txt` tree starting at `https://docs.cohere.com/v2/llms.txt`
   (41 section indexes → 309 pages, each with title + description), then merges `sitemap.xml`
   for pages the tree omits (+6).
2. **Content**: fetches each page as Markdown by appending `.md` to its URL, strips Fern's
   boilerplate preamble, splits by `#`/`##`/`###` headings (ignoring `#` inside code fences),
   caps passages at 2,000 chars.
3. **Index**: in-memory BM25; titles/headings are weighted. Cached to
   `~/.cache/cohere-docs-mcp/index-v2.json` (~4 MB) for 24 h; a stale cache keeps serving while
   it rebuilds in the background. A cold build takes ~10 s.
4. **Cold start**: if the full index isn't ready, search falls back to a title/description
   catalog and says so in `index.note`.

## Install

```bash
npm install
node test/smoke.js     # end-to-end test via a real MCP client
```

Claude Code:

```bash
claude mcp add cohere-docs -- node /absolute/path/to/cohere-docs-mcp/src/server.js
```

Claude Desktop / Cursor / other clients (`mcpServers` JSON):

```json
{
  "mcpServers": {
    "cohere-docs": {
      "command": "node",
      "args": ["/absolute/path/to/cohere-docs-mcp/src/server.js"],
      "env": { "COHERE_API_KEY": "optional, enables answer_query generation" }
    }
  }
}
```

## Configuration (env vars)

| Variable | Default | |
|---|---|---|
| `COHERE_DOCS_VERSION` | `v2` | `v1` indexes the legacy v1 API docs instead |
| `COHERE_DOCS_CACHE_DIR` | `~/.cache/cohere-docs-mcp` | |
| `COHERE_DOCS_CACHE_TTL_HOURS` | `24` | |
| `COHERE_DOCS_CONCURRENCY` | `6` | parallel page fetches while indexing |
| `COHERE_DOCS_FIRST_CALL_WAIT_MS` | `25000` | how long a tool call waits for the full index before falling back |
| `COHERE_API_KEY` / `CO_API_KEY` | unset | enables generated answers in `answer_query` |
| `COHERE_ANSWER_MODEL` | `command-a-03-2025` | Chat model used by `answer_query` |

Note: Cohere's docs platform (Fern) also hosts its own MCP endpoint at
`https://docs.cohere.com/_mcp/server`. This project is a self-hosted, inspectable alternative with
the Developer Knowledge tool shape.
