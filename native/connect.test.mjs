import assert from "node:assert/strict";
import test from "node:test";
import { connect } from "../chrome/connect.js";

function event() {
  return { addListener(fn) { this.fire = fn; } };
}

test("MV3 reconnects without reusing the old port's responses or actions", async t => {
  const ports = [];
  const calls = [];
  const waiting = Promise.withResolvers();
  const connected = Promise.withResolvers();
  const old = globalThis.chrome;
  t.after(() => { globalThis.chrome = old; });
  globalThis.chrome = {
    runtime: {
      onStartup: event(),
      onInstalled: event(),
      connectNative(name) {
        assert.equal(name, "dev.pi_browse");
        const port = {
          onMessage: event(), onDisconnect: event(), replies: [],
          postMessage(reply) { this.replies.push(reply); },
        };
        ports.push(port);
        if (ports.length === 2) connected.resolve(port);
        return port;
      },
    },
    alarms: {
      onAlarm: event(),
      create(name) { this.name = name; },
    },
  };
  connect(async payload => {
    calls.push(payload);
    if (payload === "old") return waiting.promise;
    if (payload === "fail") throw Error("failure");
    return payload;
  });
  chrome.runtime.onStartup.fire();
  chrome.runtime.onInstalled.fire();
  assert.equal(ports.length, 1);
  const send = (port, id, payload) => port.onMessage.fire({ id, payload, deadline: Date.now() + 5000 });
  const first = ports[0];
  const slow = send(first, 1, "old");
  await send(first, 2, null);
  await send(first, 3, "fail");
  await first.onMessage.fire({ id: 4, payload: "expired", deadline: 0 });
  first.onDisconnect.fire();
  const second = await connected.promise;
  await send(second, 1, "new");
  waiting.resolve("too late");
  await slow;
  assert.deepEqual(first.replies, [{ id: 2, value: null }, { id: 3, error: "failure" }]);
  assert.deepEqual(second.replies, [{ id: 1, value: "new" }]);
  assert.deepEqual(calls, ["old", null, "fail", "new"]);

  second.onDisconnect.fire();
  chrome.alarms.onAlarm.fire({ name: chrome.alarms.name });
  assert.equal(ports.length, 3);
});

test("reload is local, conditional, idle-only and rejects new work until replacement", async t => {
  const old = globalThis.chrome;
  t.after(() => { globalThis.chrome = old; });
  const port = {
    onMessage:event(), onDisconnect:event(), replies:[],
    postMessage(reply) { this.replies.push(reply); },
  };
  let reloads = 0, calls = 0;
  const wait = Promise.withResolvers();
  const from = "0.2.1-123456789abc";
  const manifest = {};
  globalThis.chrome = {
    runtime: {
      onStartup:event(), onInstalled:event(), connectNative:()=>port,
      getManifest:()=>manifest, reload:()=>reloads++,
    },
    alarms:{onAlarm:event(), create(){}},
  };
  connect(Object.assign(async () => { calls++; return wait.promise; }, {assertReloadable(){}}));
  const reload = {op:"reload",session:"installer",from};
  const send = (id,payload) => port.onMessage.fire({id,payload,deadline:Date.now()+5000});
  await send(0,{op:"status"});
  assert.match(port.replies.at(-1).error,/managed Pi Browse/);
  manifest.version_name = from;
  const pending = send(1,{op:"click"});
  await send(2,reload);
  assert.match(port.replies.at(-1).error,/busy/);
  wait.resolve("done");
  await pending;
  await send(3,{...reload,from:"older"});
  await send(4,{...reload,session:"agent"});
  assert.equal(reloads,0);
  await send(5,reload);
  await send(6,reload);
  await send(7,{op:"click"});
  assert.equal(reloads,1);
  assert.equal(calls,1);
  assert.match(port.replies.at(-1).error,/in progress/);
});
