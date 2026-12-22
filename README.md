# cohere-docs-mcp

An MCP server for Cohere's public developer documentation (https://docs.cohere.com). It exposes three tools:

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

## Using it in Google Antigravity

Antigravity reads MCP servers from an `mcp_config.json` file that uses the standard `mcpServers`
format. Local (stdio) servers like this one are added by editing that file. The App's
"+ Custom" button only adds remote `https://` servers.

### 1. Open the config file

- **Antigravity IDE:** click **…** at the top of the agent side panel, then
  **MCP Servers → Manage MCP Servers → View raw config**.
- **Antigravity App:** go to **Plugins → Installed → MCP Servers** and click
  **Copy Config File Path**, then open that file in an editor. If you don't see MCP Servers, set
  **Settings → General → Interface Layout** to **Software Engineering**.

The file is `~/.gemini/config/mcp_config.json` for all workspaces
(`C:\Users\<you>\.gemini\config\mcp_config.json` on Windows). To enable the server for one
project only, use `.agents/mcp_config.json` in that workspace instead. Older Antigravity versions
used `~/.gemini/antigravity/mcp_config.json`; opening the file from the UI as above always gets
the one your version reads.

### 2. Add the server

Add a `cohere-docs` entry under `mcpServers`, keeping any servers already there:

```json
{
  "mcpServers": {
    "cohere-docs": {
      "command": "node",
      "args": ["/absolute/path/to/cohere-docs-mcp/src/server.js"],
      "env": {
        "COHERE_API_KEY": "your-key-here"
      }
    }
  }
}
```

- Use an absolute path. On Windows, forward slashes work:
  `C:/Users/you/cohere-docs-mcp/src/server.js`.
- `env` is optional. The key only enables generated answers in `answer_query`; search and
  fetch work without it. Antigravity's docs don't mention `${VAR}` expansion, so put the value
  itself, and don't commit a workspace config that contains a key.
- Leave `timeoutSeconds` unset. The defaults (180 s per tool call, 300 s to connect) are fine,
  and a small value also shortens the connect limit.

### 3. Reload and check

Restart the server from the MCP Servers list (the **⋮** menu → **Restart**) or restart
Antigravity. `cohere-docs` should show 3 tools enabled.

### 4. Use it

Ask the agent things like "Search the Cohere docs for how to use Rerank v2 and add it to
`search.py`." By default Antigravity loads MCP tools lazily (the agent reads each tool's schema
when it needs it) and asks before running an MCP tool until you allow it. To have the search tool
always loaded up front, add:

```json
"tools": { "search_documents": { "eager": true } }
```

inside the `cohere-docs` entry.

Antigravity CLI users can add the server with
`agy mcp add cohere-docs -- node /absolute/path/to/cohere-docs-mcp/src/server.js`.

Not tested inside Antigravity itself. The config entry above was checked by launching the server
from it in a separate folder: it connected, listed the 3 tools, and returned search results.

## Using it with Cohere's North Mini Code

[North Mini Code](https://docs.cohere.com/v2/docs/north-mini-code-1.0) (`north-mini-code-1.0`) is
Cohere's agentic coding **model**, not an app, so you run it inside a coding-agent harness and
connect this MCP server to that harness. Cohere names SWE-Agent and
[OpenCode](https://opencode.ai) as harnesses; OpenCode supports MCP servers and already has
a built-in Cohere provider that includes North Mini Code, so these steps use OpenCode.

Tested with OpenCode 1.19.6 on Windows and a Cohere trial key: North Mini Code called
`cohere-docs_search_documents` and answered from the docs (for example, it listed all five Embed
`input_type` values with the reference URL). Some back-to-back runs hung; see
[Troubleshooting](#troubleshooting).

### 1. Prerequisites

- Node.js 18+ and this repo installed (`npm install`).
- OpenCode installed (`npm install -g opencode-ai`, or see https://opencode.ai).
- A Cohere API key from https://dashboard.cohere.com/api-keys, exported as `COHERE_API_KEY`.
  OpenCode uses it to call North Mini Code, and this server uses the same key for
  `answer_query`'s generated answers. Search and fetch work without it.

### 2. Configure OpenCode

Create `opencode.json` in the project you'll be coding in (or `~/.config/opencode/opencode.json`
to make it available in every project):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "cohere/north-mini-code-1.0",
  "mcp": {
    "servers": {
      "cohere-docs": {
        "type": "local",
        "command": ["node", "/absolute/path/to/cohere-docs-mcp/src/server.js"]
      }
    }
  }
}
```

On Windows, use forward slashes in the path (`C:/Users/you/cohere-docs-mcp/src/server.js`).
Alternatively, `opencode mcp add cohere-docs -- node /absolute/path/to/cohere-docs-mcp/src/server.js`
writes the server entry for you (add `--global` for all projects).

OpenCode's online docs also describe newer settings such as `codemode` and a `providers` block.
OpenCode 1.19.6 ignores them with a warning ("cannot be represented in V1"); run
`opencode run --print-logs --log-level WARN "hi"` to see whether your version drops any of your
settings.

### 3. Check the connection

```bash
opencode mcp list
```

You should see `✓ cohere-docs connected`. The first start builds the docs index in the background
(about 10 s), and later starts load it from the cache instantly. OpenCode doesn't hold the first
request for slow servers, so if the tools are missing from the very first prompt, ask again.

### 4. Use it

Start OpenCode in your project (`opencode`), or run one prompt non-interactively:

```bash
opencode run -m cohere/north-mini-code-1.0 "Using the cohere-docs tools, look up how to call Rerank v2 and add a rerank step to search.py"
```

OpenCode gives the model the three tools prefixed with the server name:
`cohere-docs_search_documents`, `cohere-docs_get_documents` and `cohere-docs_answer_query`.
Example prompts:

- "Search the Cohere docs for the Embed `input_type` values and fix our embedding calls."
- "Get the Chat API reference page and update our client to the v2 request format."
- "Check the Cohere docs for the current rate limits on trial keys."

To make North Mini Code check the docs on its own, add a line like this to your project's
`AGENTS.md`, which OpenCode reads as standing instructions:

```markdown
For anything involving Cohere's API, SDKs or models, use the cohere-docs MCP tools
(search_documents, then get_documents) before writing code; don't rely on memory.
```

### Running North Mini Code locally instead

The model is also published as Apache 2.0 open weights on Hugging Face (see Cohere's
[announcement](https://docs.cohere.com/v2/changelog/north-mini-code-1-0)). If you serve it
yourself with an OpenAI-compatible server such as vLLM or Ollama, add it to OpenCode as a custom
provider and point `model` at it. The MCP server entry stays the same:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "local": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Local North Mini Code",
      "options": { "baseURL": "http://localhost:8000/v1" },
      "models": { "north-mini-code": { "name": "North Mini Code (local)" } }
    }
  },
  "model": "local/north-mini-code"
  // ...plus the same "mcp" block as above
}
```

Set `baseURL` to your server's address and the model key to the model name your server
reports. OpenCode 1.19.6 accepts this config and lists `local/north-mini-code`, but running the
model locally was not tested.

### Troubleshooting

- **A run hangs with no output.** In testing, some `opencode run` calls with a trial key hung
  until killed, while the same command worked minutes later. Trial keys allow 20 calls per minute
  per endpoint and 1,000 per month (Cohere's response headers show `x-trial-endpoint-call-limit: 20`),
  and one OpenCode run makes several calls, so back-to-back runs can hit the limit. This is the
  likely cause, but it wasn't confirmed. Wait a minute and retry, or use a production key.
- **Tools don't appear.** Run `opencode mcp list`. If `cohere-docs` isn't connected, check that
  the path in `command` is absolute and that `node src/server.js` starts on its own (it prints
  `MCP server ready on stdio` to stderr).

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
