import assert from "node:assert/strict";
import test from "node:test";
import { platformCredits } from "../chrome/platform.js";

function fixture() {
  const channel = () => {
    const listeners = new Set();
    return {
      addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
      send: value => listeners.forEach(fn => fn(value)), count: () => listeners.size,
    };
  };
  const tab = {id:7, windowId:3, status:"complete", active:false};
  const calls = [];
  const tabs = {
    onActivated:channel(), onDetached:channel(),
    async create(options) {
      assert.equal(options.active, false);
      assert.equal(options.windowId, 3);
      calls.push("open");
      tab.url = options.url;
      return tab;
    },
    async get(id) { assert.equal(id,7); return tab; },
    async update(id, options) {
      assert.equal(id,7); assert.deepEqual(Object.keys(options),["url"]);
      calls.push("navigate"); tab.url = options.url;
    },
    async remove(id) { assert.equal(id,7); calls.push("close"); },
  };
  const api = {
    tabs, windows:{getLastFocused:async()=>({type:"normal",id:3})},
    scripting:{executeScript:async opts=>{
      assert.deepEqual(opts.target,{tabId:7});
      assert.equal(opts.world,"ISOLATED");
      return [{result:tab.url.endsWith("/general")?"match":"table"}];
    }},
  };
  return {tab, calls, api, run:()=>platformCredits(api,"org-demo",Date.now()+3000)};
}

test("billing uses only an inactive new tab and removes it", async () => {
  const {calls,run,api} = fixture();
  assert.equal(await run(),"table");
  assert.deepEqual(calls,["open","navigate","close"]);
  assert.equal(api.tabs.onActivated.count(),0);
  assert.equal(api.tabs.onDetached.count(),0);
});

test("activation permanently revokes ownership, even after switching away", async () => {
  const {calls,run,api} = fixture();
  api.scripting.executeScript = async () => {
    api.tabs.onActivated.send({tabId:7});
    api.tabs.onActivated.send({tabId:1});
    return [{result:"match"}];
  };
  await assert.rejects(run(), /changed/);
  assert.deepEqual(calls,["open"]);
});

test("wrong organization never reaches billing; unrelated tabs are left untouched", async () => {
  const {calls,run,api} = fixture();
  api.scripting.executeScript = async () => {
    api.tabs.onActivated.send({tabId:1});
    return [{result:"mismatch"}];
  };
  await assert.rejects(run(), /mismatch/);
  assert.deepEqual(calls,["open","close"]);
});

test("no normal window means no background task", async () => {
  const {calls,run,api} = fixture();
  api.windows.getLastFocused = async () => ({type:"normal",incognito:true,id:1});
  await assert.rejects(run(),/No regular/);
  assert.deepEqual(calls,[]);
});
