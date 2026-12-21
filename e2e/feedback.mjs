import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { isolated, launch, prepare, until } from "../bench/chrome.mjs";
import { request } from "../native/client.mjs";
import { observe } from "../src/index.ts";

test("silent submissions: distinguish HTTP evidence from business outcome", async t => {
  const home = mkdtempSync("/tmp/browse-feedback-");
  const env = isolated(home);
  process.env.PI_BROWSE_DIR = env.PI_BROWSE_DIR;
  const posts = [];
  const server = createServer(async (req, res) => {
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      posts.push([req.url, req.headers.authorization, req.headers.cookie, body]);
      const status = req.url.startsWith("/save/conflict?") ? 409 : 200;
      res.writeHead(status, { "Content-Type": "application/json" });
      return res.end('{"saved":false,"detail":"responseCanary"}');
    }
    res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "sid=cookieCanary; Path=/; HttpOnly" });
    res.end(`<form><label>Amount <input id="amount"></label><button>Submit</button></form>
      <script>
      document.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        if (location.pathname === '/invalid') {
          amount.setCustomValidity('Amount required');
          console.warn('consoleCanary');
          return;
        }
        const response = await fetch('/save' + location.pathname + '?token=queryCanary', {
          method: 'POST', headers: {Authorization: 'Bearer headerCanary'}, body: 'password=bodyCanary'
        });
        if (!response.ok) console.error('consoleCanary');
      };
      </script>`);
  }).listen(0, "127.0.0.1");
  let chrome;
  t.after(async () => {
    await chrome?.close();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  await once(server, "listening");
  const { extension } = await prepare("browse", env);
  chrome = await launch(env, extension);
  for (const [scenario, status] of [["ambiguous", 200], ["conflict", 409], ["invalid", null]]) {
    await t.test(scenario, async () => {
      const start = posts.length;
      const url = `http://127.0.0.1:${server.address().port}/${scenario}`;
      await chrome.open(url);
      const tabs = () => request({ session: scenario, op: "tabs", match: scenario });
      await until(() => tabs().then(text => /^\d+-/.test(text), () => false), "tab connection");
      const tab = (await tabs()).split(" ")[0];
      const call = (op, args) => observe({ session: scenario, tab, op, ...args }, request);
      const before = await call("see");
      const ref = before.match(/\[(r\d+)\].*Submit/)?.[1];
      assert.ok(ref, before);
      await call("trace");
      const click = await call("click", { ref });
      assert.match(click, /Click dispatched/);
      assert.doesNotMatch(click, /success|saved|confirmed/i);
      if (status) await until(async () => (await call("net")).includes(`POST ${status} `), "HTTP completion");
      const diagnostic = status === 409 ? "console error" : "console warning";
      if (status !== 200) await until(async () => (await call("logs")).includes(diagnostic), diagnostic);
      const net = await call("net");
      const logs = await call("logs");
      await call("stop");
      // The automatic click preview may precede a slow response. Re-read, never re-submit.
      const near = await call("near", { ref });
      const diff = await call("diff");
      assert.ok((await call("shot")).startsWith("/9j"));
      assert.doesNotMatch([click, near, net, logs, diff].join("\n"), /Canary|password|Bearer/i);
      if (status) {
        assert.deepEqual(posts.slice(start), [[`/save/${scenario}?token=queryCanary`, "Bearer headerCanary",
          "sid=cookieCanary", "password=bodyCanary"]]);
        assert.match(net, /cause unknown/);
        assert.match(net, new RegExp(`^\\+ #\\S+ POST ${status} .*\/save\/${scenario}`, "m"));
        assert.match(diff, /No change/);
        if (status === 409) assert.match(near, /HTTP 409 since action \(cause unknown/);
        else assert.doesNotMatch(near, /HTTP 409|success|saved|confirmed/i);
      } else {
        assert.deepEqual(posts.slice(start), []);
        assert.match(net, /No matching fetch\/XHR/);
        assert.match(diff, /Amount required/);
        assert.doesNotMatch(click, /HTTP \d+/);
      }
    });
  }
});
