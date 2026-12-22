import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { isolated, launch, prepare, until } from "../bench/chrome.mjs";
import { request } from "../native/client.mjs";
import register from "../src/index.ts";

test("same-tab writers, human edits and a lost submission reply", async t => {
  const home = mkdtempSync("/tmp/browse-race-");
  const env = isolated(home);
  process.env.PI_BROWSE_DIR = env.PI_BROWSE_DIR;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<title>Shared draft</title><form onsubmit="event.preventDefault(); saves.push(notes.value)">
      <label>Notes <input id="notes" oninput="edits.push(this.value)"></label><button>Save</button>
      </form><script>const edits = [], saves = [];</script>`);
  }).listen(0, "127.0.0.1");
  let chrome;
  t.after(async () => {
    await chrome?.close();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  await once(server, "listening");
  const { extension } = await prepare("browse", env);
  // Drop exactly one acknowledgement after Chrome executed the action. Only
  // the disposable native host exits; Chrome must reconnect on its own.
  const host = env.PI_BROWSE_DIR + "/native/host.mjs";
  const marker = home + "/drop-reply";
  const source = readFileSync(host, "utf8");
  const send = "socket.end(frame(reply, replyLimit));";
  assert.ok(source.includes(send));
  writeFileSync(host, `import { existsSync } from "node:fs";\n` + source.replace(send,
    `if (existsSync('${marker}')) { rmSync('${marker}'); process.exit(0); }\n  ${send}`));
  chrome = await launch(env, extension);
  const target = await chrome.open(`http://127.0.0.1:${server.address().port}/shared`);
  const tabs = session => request({ session, op: "tabs", match: "/shared" });
  const connected = () => tabs("one").then(text => /^\d+-/.test(text), () => false);
  await until(connected, "native connection");
  async function observe(session) {
    const tab = (await tabs(session)).split(" ")[0];
    const call = (op, args) => request({ session, tab, op, ...args });
    const view = await call("see");
    const ref = label => view.split("\n").find(line => line.includes(label) && line.includes("[r"))
      ?.match(/\[(r\d+)\]/)?.[1] ?? assert.fail(view);
    return { tab, view, ref, fill: () => call("fill", { ref: ref("Notes"), value: session }),
      save: () => call("click", { ref: ref("Save") }) };
  }

  const sessions = ["one", "two"];
  const writers = await Promise.all(sessions.map(observe));
  const results = await Promise.allSettled(writers.map(w => w.fill()));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const winner = results.findIndex(r => r.status === "fulfilled");
  const loser = 1 - winner;
  assert.match(results[loser].reason.message, /busy|another session/i);
  await assert.rejects(writers[loser].save(), /another session/i);
  assert.deepEqual(await chrome.evaluate(target, "[notes.value, edits, saves]"),
    [sessions[winner], [sessions[winner]], []]);

  const stale = await observe(sessions[loser]);
  await chrome.evaluate(target, `notes.value = 'human'; notes.dispatchEvent(new Event('input', { bubbles: true }))`);
  await assert.rejects(stale.fill(), /changed|see/i);
  await assert.rejects(stale.save(), /changed|see|inspect/i);
  assert.deepEqual(await chrome.evaluate(target, "[notes.value, saves]"), ["human", []]);
  const fresh = await observe("one");
  assert.match(fresh.view, /human/);
  let tool;
  register({ on() {}, registerCommand() {}, registerTool: t => tool = t });
  const run = async (op,tab,args={}) => (await tool.execute("id",{op,tab,...args},undefined,undefined,
    {sessionManager:{getSessionId:()=>"one"}})).content[0].text;
  writeFileSync(marker, "");
  await assert.rejects(run("click",fresh.tab,{ref:fresh.ref("Save")}), /disconnect|ECONNRESET/i);
  await until(connected, "native reconnection");
  await assert.rejects(fresh.save(), /changed|unavailable/i);
  const next=(await tabs("one")).split(" ")[0];
  assert.notEqual(next,fresh.tab);
  await run("see",next,{match:"Notes"});
  const filtered=await run("see",next,{match:"Save"});
  const ref=filtered.match(/\[(r\d+)\] button Save/)?.[1] ?? assert.fail(filtered);
  // A new handle and a fresh button ref are not proof of submission state.
  const replay=await run("click",next,{ref}).catch(err=>String(err));
  assert.deepEqual(await chrome.evaluate(target, "saves"),["human"]);
  assert.match(replay,/uncertain/i);
  await assert.rejects(run("batch",next,{steps:[{op:"click",ref}]}), /uncertain/i);
  await run("see",next,{limit:4});
  await assert.rejects(run("eval",next,{value:"saves.push('again')"}), /uncertain/i);
  // The recovery read can span a page larger than the transport window.
  await chrome.evaluate(target, `const long=document.createElement("p");
    long.textContent="start"+"x".repeat(23000);document.body.prepend(long);true`);
  const read=(offset=0)=>run("see",next,{limit:20000,offset});
  const blocked=()=>assert.rejects(run("eval",next,{value:"saves.length"}), /uncertain/i);
  assert.match(await read(20000), /human/);
  await blocked();
  assert.match(await read(), /… more: see offset=20000/);
  await chrome.evaluate(target, 'long.textContent="other"+long.textContent.slice(5);true');
  assert.match(await read(20000), /offset=0/);
  await blocked();
  assert.match(await read(), /… more: see offset=20000/);
  assert.match(await read(20000), /human/);
  assert.equal(await run("eval",next,{value:"saves.length"}),"1");
  assert.deepEqual(await chrome.evaluate(target, "[notes.value, edits, saves]"),
    ["human", [sessions[winner], "human"], ["human"]]);
});
