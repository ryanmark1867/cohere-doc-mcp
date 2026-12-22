// End-to-end smoke test: spawns the server over stdio with a real MCP client.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["src/server.js"],
  env: { ...process.env, COHERE_DOCS_FIRST_CALL_WAIT_MS: "120000" },
  stderr: "inherit",
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);

const parse = (r) => JSON.parse(r.content[0].text);
const t = Date.now();

const { tools } = await client.listTools();
console.log("tools:", tools.map((x) => x.name).join(", "));
assert.deepEqual(tools.map((x) => x.name).sort(), ["answer_query", "get_documents", "search_documents"]);

for (const q of ["how does rerank work", "embed input_type search_document", "tool use multi-step", "fine-tuning chat model", "rate limits trial key"]) {
  const r = parse(await client.callTool({ name: "search_documents", arguments: { query: q, page_size: 3 } }));
  console.log(`\nsearch "${q}" [index=${r.index.state}]`);
  for (const h of r.results) console.log(`  ${h.score}  ${h.title} > ${h.section}  (${h.url})`);
  assert.ok(r.results.length > 0, "no results for " + q);
}
console.log(`\nsearch phase took ${((Date.now() - t) / 1000).toFixed(1)}s`);

const g = parse(await client.callTool({ name: "get_documents", arguments: { names: ["docs.cohere.com/v2/docs/rerank-overview", "https://docs.cohere.com/reference/chat", "/v2/docs/does-not-exist-xyz"], max_chars_per_document: 500 } }));
for (const d of g.documents) console.log(`\nget ${d.name}: ${d.error ? "ERROR " + d.error : `"${d.title}" ${d.content.length} chars${d.truncated ? " (truncated)" : ""}\n  ${d.content.slice(0, 120).replace(/\n/g, " ")}`}`);
assert.ok(!g.documents[0].error && g.documents[0].content.startsWith("# "), "preamble not stripped");
assert.ok(g.documents[2].error, "missing page should error");

const a = parse(await client.callTool({ name: "answer_query", arguments: { query: "What is the context length of Command A?", max_passages: 4 } }));
console.log(`\nanswer_query: answer=${a.answer ? a.answer.slice(0, 200) : null}\n  note=${a.note}\n  sources=${a.sources.map((s) => s.url).join(", ")}`);

await client.close();
console.log("\nOK");
