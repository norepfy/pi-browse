import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { writeFileSync } from "node:fs";

// A deterministic local *wire stub*, never used in measurements. The real
// CLI, codemode, extension, bridge and browser must open a new desk page.
export async function stub(home, arm, url) {
  let n = 0;
  const script = arm === "lite" || arm === "chrome" ?
    `return await tools.chrome_tab({action:"new",url:"${url}/desk"})` :
    `return await tools.browse({op:"open",value:"${url}/desk"})`;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req.setEncoding("utf8")) raw += c;
    const request = JSON.parse(raw);
    const spec = request.tools?.find(t => t.function?.name === "codemode");
    assert.ok(spec, "codemode not declared");
    const arg = Object.keys(spec.function.parameters.properties)[0];
    const delta = ++n === 1 ? { tool_calls: [{
      index: 0, id: "call_smoke", type: "function",
      function: { name: "codemode", arguments: JSON.stringify({ [arg]: script }) },
    }] } : { content: "done" };
    if (n === 2) console.error("codemode:", JSON.stringify(request.messages.at(-1).content).slice(0, 800));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = { id: "chatcmpl_" + n, object: "chat.completion.chunk", model: "local",
      choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: n === 1 ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 101, completion_tokens: 11, total_tokens: 112 } };
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const models = home + "/stub.json";
  writeFileSync(models, JSON.stringify({ providers: { bench: {
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    api: "openai-completions", apiKey: "local", models: [{ id: "local" }],
  } } }));
  return { models, close: () => server.close() };
}
