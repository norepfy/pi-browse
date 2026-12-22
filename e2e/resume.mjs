import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { promisify } from "node:util";
import { isolated, launch, until } from "../bench/chrome.mjs";
import { request } from "../native/client.mjs";
import register from "../src/index.ts";

// Run in a new Node process, with no inherited tab handles or module state.
async function client(mode) {
  const session = process.cwd();
  const list = { session, op: "tabs", match: "Team draft" };
  if (mode === "setup" || mode === "check") {
    const commands = new Map();
    register({ on() {}, registerTool() {}, registerCommand: (name, command) => commands.set(name, command) });
    const notices = [];
    await commands.get("pi-browse-setup").handler("", { ui: {
      notify: (message, level) => notices.push({ message, level }),
    } });
    assert.equal(notices.length, 1);
    const [{ message, level }] = notices;
    assert.equal(level, "info", message);
    if (mode === "setup") {
      assert.match(message, /chrome:\/\/extensions/);
      assert.match(message, /Load unpacked/);
      assert.match(message, /\/pi-browse-setup/);
      console.log(message.split("\n").find(line => line.startsWith("/") && line.endsWith("/chrome")));
    } else {
      assert.match(message, /Chrome 已连接/);
    }
    return;
  }
  // Never let automatic setup repair a missing registration on restart.
  const call = args => request({ session, ...args }, undefined, false);
  let tabs;
  await until(async () => {
    tabs = await call(list).catch(() => null);
    return tabs !== null;
  }, "native connection");
  const rows = tabs.trim().split("\n");
  assert.equal(rows.length, mode === "restart" ? 1 : 2, tabs);
  const matches = [];
  for (const row of rows) {
    assert.match(row, /Team draft/);
    const tab = row.split(" ")[0];
    const view = await call({ op: "see", tab });
    if (/\bproposal 42\b/.test(view)) matches.push({ tab, view });
  }
  assert.equal(matches.length, 1);
  const { tab, view } = matches[0];
  if (mode === "continue") {
    const line = view.split("\n").find(line => line.includes("Notes") && line.includes("[r"));
    const ref = line?.match(/\[(r\d+)\]/)?.[1];
    assert.ok(ref, view);
    await call({ op: "fill", tab, ref, value: "proposal 42 revised" });
  }
}

if (process.argv[2] === "--client") await client(process.argv[3]);
else test("fresh projects resume the right signed-in draft and reuse registration after Chrome restart", async t => {
  const home = mkdtempSync("/tmp/browse-resume-");
  const env = isolated(home);
  process.env.PI_BROWSE_DIR = env.PI_BROWSE_DIR;
  process.env.PI_BROWSE_USER_DATA_DIR = env.PI_BROWSE_USER_DATA_DIR;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/login") {
      res.setHeader("Set-Cookie", "signed_in=yes; HttpOnly; Path=/; Max-Age=600");
      return res.end("Signed in");
    }
    if (req.url !== "/draft" || req.headers.cookie !== "signed_in=yes") return res.writeHead(403).end();
    res.end(`<title>Team draft</title><label>Notes <input id="notes"></label>
      <label>City <input id="city"></label><script>
      const edits = []; document.oninput = e => edits.push(e.target.id);
      </script>`);
  }).listen(0, "127.0.0.1");
  let chrome;
  t.after(async () => {
    await chrome?.close();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  async function run(project, mode) {
    const cwd = home + "/" + project;
    mkdirSync(cwd, { recursive: true });
    const { stdout } = await promisify(execFile)(process.execPath, [import.meta.filename, "--client", mode],
      { cwd, env, timeout: 30000 });
    return stdout.trim();
  }
  const hooks = {};
  const statuses = new Map();
  register({ on: (event, fn) => hooks[event] = fn, registerCommand() {}, registerTool() {} });
  const ctx = { mode: "tui", ui: {
    theme: { fg: (_, text) => text },
    setStatus: (key, text) => statuses.set(key, text),
  } };
  const footer = () => statuses.get("pi-browse");
  await hooks.session_start({}, ctx);
  await until(() => footer()?.includes("未连接"), "initial offline footer");
  const offline = footer();
  assert.equal(existsSync(env.PI_BROWSE_DIR), false, "footer must not run setup");
  const extension = await run("alpha", "setup");
  assert.equal(extension, env.PI_BROWSE_DIR + "/chrome");
  chrome = await launch(env, extension);
  await until(() => footer()?.includes("🌐 Chrome"), "connected footer");
  const online = footer();
  await run("alpha", "check");
  await chrome.open(base + "/login");
  async function seed(value) {
    const id = await chrome.open(base + "/draft");
    await chrome.evaluate(id, `notes.value = ${JSON.stringify(value)}; city.value = 'Oslo'`);
    return id;
  }
  const target = await seed("proposal 42");
  const other = await seed("proposal 420");
  const state = id => chrome.evaluate(id, "[notes.value, city.value, edits]");
  await run("alpha", "inspect");
  assert.deepEqual(await state(target), ["proposal 42", "Oslo", []]);
  assert.deepEqual(await state(other), ["proposal 420", "Oslo", []]);
  await run("beta", "continue");
  assert.deepEqual(await state(target), ["proposal 42 revised", "Oslo", ["notes"]]);
  assert.deepEqual(await state(other), ["proposal 420", "Oslo", []]);

  // CDP's unpacked load is process-local. Reuse the profile and cookie, not the DOM.
  await chrome.close();
  await until(() => footer() === offline, "disconnected footer");
  chrome = await launch(env, extension);
  await until(() => footer() === online, "reconnected footer");
  await hooks.session_shutdown({}, ctx);
  assert.equal(footer(), undefined);
  const fresh = await seed("proposal 42");
  await run("alpha", "restart");
  assert.deepEqual(await state(fresh), ["proposal 42", "Oslo", []]);
});
