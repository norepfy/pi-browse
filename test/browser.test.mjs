import test from "node:test";
import assert from "node:assert/strict";
import { createBrowser } from "../chrome/browser.js";

function fixture(debuggerApi) {
  const events = {};
  const on = name => ({ addListener(fn) { events[name] = fn; } });
  const tab = { id: 41, title: "Inbox", windowId: 2, url: "https://example.org/inbox" };
  const frame = { documentId: "doc1", documentLifecycle: "active", url: tab.url };
  const calls = [];
  const api = {
    debugger: debuggerApi,
    tabs: {
      query: async () => [tab], get: async () => tab,
      onRemoved: on("closed"), onReplaced: on("replaced"),
    },
    webNavigation: {
      getFrame: async () => frame,
      onCommitted: on("commit"), onHistoryStateUpdated: on("route"), onReferenceFragmentUpdated: on("hash"),
    },
    webRequest: { onBeforeRequest: on("start"), onCompleted: on("done"), onErrorOccurred: on("failed") },
    scripting: {
      executeScript: async options => {
        calls.push(options);
        const text = options.args?.[0]?.op === "shot" ? '{"hidden":false}' : "ok";
        return [{ documentId: frame.documentId, result: { text } }];
      },
    },
  };
  const run = createBrowser(api);
  const call = (op, tab, session = "a") => run({ session, op, tab, ref: "r1", value: "value" });
  const key = async session => (await call("tabs", undefined, session)).split(" ")[0];
  return { api, run, call, calls, key, events, frame };
}

test("open creates a background tab unless explicitly asked to activate it", async () => {
  const { api, run } = fixture();
  const tab = await api.tabs.get();
  tab.status = "complete";
  const created = [];
  api.tabs.create = async options => { created.push(options); return tab; };
  for (const options of [{}, { active: true }, { active: false }]) {
    await run({ session: "a", op: "open", value: tab.url, ...options });
  }
  assert.deepEqual(created, [false, true, false].map(active => ({ url: tab.url, active })));
});

test("handle pressure cannot evict an unverified action",async()=>{
  const {key,call}=fixture();
  const first=await key();
  await call("see",first);
  await call("click",first);
  for(let i=0;i<2049;i++) await key("other-"+i);
  assert.equal(await key(),first);
  await assert.rejects(call("click",first),/Previous action/);
});

test("only a live document handle from the calling session may dispatch", async () => {
  const { api, call, calls, key, frame } = fixture();
  const tab = await key();
  await assert.rejects(call("see"));
  await assert.rejects(call("click", tab));
  await assert.rejects(call("see", tab, "b"));
  await call("see", tab);
  assert.deepEqual(calls[0].target, { tabId: 41, documentIds: ["doc1"] });
  const live = await api.tabs.get();
  live.pendingUrl = "https://example.org/new";
  await assert.rejects(call("click", tab));
  delete live.pendingUrl;
  frame.documentId = "doc2"; // reload before Chrome notifies us
  await assert.rejects(call("click", tab));
  assert.notEqual(await key(), tab);
  assert.equal(calls.length, 1);
});

test("discard missing, mismatched, late and invalidated execution results; never replay", async () => {
  for (const failure of ["missing", "changed", "closed", "replaced", "route", "disconnect"]) {
    const { api, call, events, key } = fixture();
    const tab = await key();
    await call("see", tab);
    let attempts = 0;
    api.scripting.executeScript = async () => {
      attempts++;
      if (failure === "disconnect") throw Error("disconnected");
      if (failure === "missing") return [];
      if (failure === "closed") events.closed(41);
      if (failure === "replaced") events.replaced(42, 41);
      if (failure === "route") events.route({ frameId: 0, tabId: 41 });
      return [{ documentId: failure === "changed" ? "doc2" : "doc1", result: { text: "ok" } }];
    };
    await assert.rejects(call("click", tab), /Verify state/);
    assert.equal(attempts, 1);
  }
});

test("a click with same-document route change can only hand off to a fresh read", async () => {
  for (const fault of ["ok","restricted","pending","replaced","lost","error","disconnect","routeThenDisconnect","disconnectDuringCheck"]) {
    const {api,key,call,frame,events,run}=fixture();
    const tab=await key();
    await call("see",tab);
    const live=await api.tabs.get();
    const exec=api.scripting.executeScript;
    let attempts=0;
    api.scripting.executeScript=async()=>{
      attempts++;
      live.url=frame.url="https://example.org/done?token=secret#private";
      if (fault==="disconnect") run.disconnect();
      else events.route({frameId:0,tabId:41});
      if (fault==="routeThenDisconnect") run.disconnect();
      if (fault==="disconnectDuringCheck") api.tabs.get=async()=>{
        run.disconnect();
        return live;
      };
      if (fault==="pending") live.pendingUrl="https://example.org/wait";
      if (fault==="replaced") frame.documentId="other";
      if (fault==="lost") return [];
      if (fault==="restricted") return [{documentId:"doc1",result:{text:"Click dispatched.\nSTOP: verification"}}];
      return [{documentId:"doc1",result:fault==="error"?{error:"lost"}:{text:"Click dispatched; verify with see."}}];
    };
    if (fault==="restricted") {
      assert.match(await call("click",tab), /\nSTOP: verification/);
    } else if (fault==="ok") {
      const reply=await call("click",tab);
      const next=await key();
      assert.ok(reply.includes(next));
      assert.doesNotMatch(reply,/secret|private/);
      assert.notEqual(next,tab);
      await assert.rejects(call("click",tab),/Verify state/);
      await assert.rejects(call("click",next),/see again/);
      await assert.rejects(call("see",next,"b"),/Verify state/);
      api.scripting.executeScript=exec;
      await call("see",next);
    } else await assert.rejects(call("click",tab));
    assert.equal(attempts,1);
  }
});

test("a concurrent write is rejected, and other sessions must read again", async () => {
  const { api, call, key } = fixture();
  const a = await key(), b = await key("b");
  await Promise.all([call("see", a), call("see", b, "b")]);
  const { promise, resolve } = Promise.withResolvers();
  const exec = api.scripting.executeScript;
  api.scripting.executeScript = async opts => { await promise; return exec(opts); };
  const first = call("fill", a);
  await assert.rejects(call("click", a), /busy/);
  await assert.rejects(call("see", a), /busy/);
  await assert.rejects(call("see", b, "b"), /busy/);
  resolve();
  await first;
  await assert.rejects(call("click", b, "b"), /see again/);
  await call("see", b, "b");
  assert.equal(await call("click", b, "b"), "ok");
});

test("a same-handle write fails immediately until all snapshots settle, even on error", async () => {
  const { api, call, calls, key } = fixture();
  const tab = await key();
  await call("see", tab);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const exec = api.scripting.executeScript;
  api.scripting.executeScript = async opts => {
    api.scripting.executeScript = exec;
    started.resolve();
    await finish.promise;
    return exec(opts);
  };
  const snapshot = call("see", tab);
  await started.promise;
  assert.equal(await call("see", tab), "ok");
  await assert.rejects(call("fill", tab), /busy/);
  assert.equal(calls.length, 2);
  finish.reject(Error("disconnected"));
  await assert.rejects(snapshot, /Verify state/);
  assert.equal(await call("click", tab), "ok");
});

test("a late snapshot cannot re-enable another session after a write", async () => {
  const { api, call, key } = fixture();
  const a = await key(), b = await key("b");
  await call("see", a);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const exec = api.scripting.executeScript;
  api.scripting.executeScript = async opts => {
    if (opts.args[0].op === "see") {
      started.resolve();
      await finish.promise;
    }
    return exec(opts);
  };
  const snapshot = call("see", b, "b");
  await started.promise;
  await call("fill", a);
  finish.resolve();
  await assert.rejects(snapshot, /changed while reading/);
  await assert.rejects(call("click", b, "b"), /see again/);
});

test("network windows are per session and use start order, not completion order", async () => {
  const { call, key, events } = fixture();
  const a = await key(), b = await key("b");
  const request = id => ({ tabId: 41, documentId: "doc1", method: "POST",
    url: "https://example.org/save", requestId: id });
  await call("see", a);
  events.start(request("old"));
  await assert.rejects(call("net", b, "b"), /see first/);
  await call("see", b, "b");
  events.done({ ...request("old"), statusCode: 200 });
  assert.doesNotMatch(await call("net", b, "b"), /200/);
  events.start(request("previous"));
  await call("click", a);
  events.done({ ...request("previous"), statusCode: 204 });
  events.start(request("fresh"));
  events.done({ ...request("fresh"), statusCode: 422 });
  const log = await call("net", a);
  assert.match(log, /^#previous POST 204/m);
  assert.match(log, /^\+ #fresh POST 422/m);
  await assert.rejects(call("net", b, "b"), /see first/);
  await call("see", b, "b");
  assert.doesNotMatch(await call("net", b, "b"), /200|204|422/);
});

test("a slow failure resurfaces in default net without changing its observation or action window", async () => {
  const { call, key, events, run } = fixture();
  const a = await key(), b = await key("b");
  const request = id => ({ tabId: 41, documentId: "doc1", method: "POST",
    url: "https://example.org/save", requestId: String(id) });
  await call("see", a);
  events.start(request(1));
  await call("click", a);
  for (let i = 2; i <= 41; i++) {
    events.start(request(i));
    events.done({ ...request(i), statusCode: 200 });
  }
  await call("see", b, "b");
  events.done({ ...request(1), statusCode: 500 });
  const log = await call("net", a);
  assert.match(log, /^#1 POST 500/m);
  assert.match(log, /^\+ #41 POST 200/m);
  assert.match(log, /truncated/i);
  assert.equal(await call("net", b, "b"), "No matching fetch/XHR observed.");
  const full = await run({ op: "net", session: "a", tab: a, limit: 40 });
  assert.equal(full.match(/#\d+ POST/g).length, 40);
  assert.match(await run({ op: "net", session: "a", tab: a, match: "missing" }), /truncated/i);
});

test("network evidence is bounded and belongs to the observed document only", async () => {
  const { call, key, events } = fixture();
  const tab = await key();
  const e = { tabId: 41, documentId: "doc1", method: "POST", url: "https://example.org/save?q=private" };
  events.start({ ...e, requestId: 1 });
  await call("see", tab);
  events.done({ ...e, requestId: 1, statusCode: 200 });
  events.failed({ ...e, requestId: 2, error: "blocked", documentId: "subframe" });
  events.done({ ...e, tabId: 42, requestId: 3, statusCode: 404 });
  events.start({ ...e, requestId: 4 });
  assert.match(await call("net", tab), /pending/);
  events.done({ ...e, requestId: 4, statusCode: 409 });
  assert.equal(await call("net", tab), "#4 POST 409 https://example.org/save");
  for (let i = 5; i <= 50; i++) {
    events.start({ ...e, requestId: i });
    events.failed({ ...e, requestId: i, error: "blocked" });
  }
  const log = await call("net", tab);
  assert.equal(log.match(/^#\d+ POST blocked/gm).length, 12);
  assert.match(log, /truncated/i);
  assert.match(log, /last 12 of 40/);
});

test("prose does not start traffic collection or clear a pending action", async () => {
  const {run,call,key,api}=fixture();
  const tab=await key();
  const read=()=>run({op:"see",session:"a",tab,prose:true});
  await assert.rejects(run({op:"rows",session:"a",tab,match:"x",prose:true}),/read-only/);
  await assert.rejects(run({op:"see",session:"a",tab,prose:"yes"}),/read-only/);
  await read();
  await assert.rejects(call("net",tab),/see first/);
  await assert.rejects(call("click",tab),/see again/);
  await call("see",tab);
  await call("click",tab);
  api.scripting.executeScript=async()=>[{documentId:"doc1",result:{text:"prose",complete:true,checked:false}}];
  await read();
  await assert.rejects(call("click",tab),/Previous action/);
});

test("URL shorthand only reads a unique document; disconnect invalidates all handles",async()=>{
  const {api,run,call,calls}=fixture();
  const live=await api.tabs.get();
  const snapshot=await call("see",live.url);
  const key=snapshot.split("\n")[0];
  assert.match(key,/^41-/);
  await assert.rejects(call("click",live.url));
  api.tabs.query=async()=>[live,{...live,id:42,url:live.url+"?other"}];
  await assert.rejects(call("see",live.url),/exactly one/);
  await assert.rejects(call("close",key),/opened by/);
  run.disconnect();
  await assert.rejects(call("click",key));
  assert.equal(calls.length,1);
});

test("tab URLs omit secrets, writes stop on same-origin access failures across sessions",async()=>{
  for (const code of [403,429]) {
    const {api,call,key,events,frame,calls,run}=fixture();
    const live=await api.tabs.get();
    live.url=frame.url="https://example.org/inbox?ticket=private#secret";
    assert.doesNotMatch(await call("tabs"),/private|secret/);
    const a=await key();
    await call("see",a);
    const emit=(url,requestId,method="POST")=>{
      const e={tabId:41,documentId:"doc1",method,requestId,url};
      events.start(e);
      events.done({...e,statusCode:code});
    };
    if (code===403) emit("https://other.test/metrics","1","GET");
    await call("fill",a);
    emit("https://example.org/save","2");
    assert.throws(run.assertReloadable,/restriction/);
    const b=await key("b");
    assert.match(await call("see",b,"b"),/STOP/);
    const before=calls.length;
    await assert.rejects(call("click",a),/STOP/);
    await assert.rejects(call("fill",b,"b"),/STOP/);
    assert.equal(calls.length,before);
    assert.match(await call("net",a),new RegExp("POST "+code));
    events.route({frameId:0,tabId:41});
    assert.match(await call("see",await key()),/STOP/);
    frame.documentId="doc2";
    events.commit({frameId:0,tabId:41,documentId:"doc2"});
    const fresh=await key();
    run.assertReloadable();
    await call("see",fresh);
    await call("fill",fresh);
  }
});

test("after send, require inspection; distant updates omit unchanged middle rows",async()=>{
  const {api,call,key,calls,run}=fixture();
  const tab=await key();
  let text="before\nunchanged\nold";
  api.scripting.executeScript=async opts=>{
    calls.push(opts);
    return [{documentId:"doc1",result:{text}}];
  };
  await call("see",tab);
  await call("click",tab);
  await assert.rejects(call("click",tab),/Previous action/);
  assert.throws(run.assertReloadable,/Unverified/);
  assert.equal(calls.length,2);
  text="after\nunchanged\nnew";
  const diff=await call("diff",tab);
  assert.match(diff,/after.*new/s);
  assert.doesNotMatch(diff,/unchanged/);
});

test("a filtered unrelated read cannot clear an action fence",async()=>{
  const {api,run,key}=fixture();
  const tab=await key();
  const cmd={session:"a",tab,ref:"r8"};
  api.scripting.executeScript=async ({args:[c]})=>[{
    documentId:"doc1",result:{text:c.match==="other"?"other":"send",checked:c.match==="send" && c.checkRef==="r8",complete:true}
  }];
  await run({...cmd,op:"see"});
  await run({...cmd,op:"click"});
  assert.match(await run({...cmd,op:"see",match:"other"}),/paused/);
  await assert.rejects(run({...cmd,op:"click"}),/Previous/);
  await run({...cmd,op:"see",match:"send"});
  await run({...cmd,op:"fill",value:"a"});
});

test("cross-origin API POST denial and document HTTP 429 both stop writes",async()=>{
  for(const main of [false,true]) {
    const {events,key,call}=fixture();
    const tab=await key();
    await call("see",tab);
    const e={tabId:41,documentId:"doc1",requestId:"q",type:main?"main_frame":"xmlhttprequest",
      method:"POST",url:"https://api.example.org/orders"};
    if(!main) events.start(e);
    events.done({...e,statusCode:main?429:403});
    await assert.rejects(call("click",tab),/STOP/);
  }
});

test("drag requires inspection after release, even if its acknowledgement is lost", async () => {
  for (const lost of [false, true]) {
    let releases = 0;
    const { api, run, key, call } = fixture({
      onEvent: { addListener() {} }, onDetach: { addListener() {} },
      attach: async () => {}, detach: async () => {},
      async sendCommand(_, method, params) {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          releases++;
          if (lost) throw Error("lost release");
        }
      },
    });
    const tab = await key();
    await call("see", tab);
    api.scripting.executeScript = async ({ args: [cmd] }) => {
      const result = cmd.op === "drag"
        ? { text: JSON.stringify({ x: 1, y: 2, toX: 9, toY: 10 }) }
        : { text: "ok", checked: cmd.checkRef === "r1" && !cmd.match };
      return [{ documentId: "doc1", result }];
    };
    const drag = () => run({ session: "a", op: "drag", tab, ref: "r1", value: "r2" });
    if (lost) await assert.rejects(drag());
    else assert.match(await drag(), /effect unknown/);
    assert.throws(run.assertReloadable, /Unverified action/);
    await assert.rejects(drag(), /Previous action/);
    assert.equal(releases, 1);
    await run({ session: "a", op: "see", tab, match: "unrelated" });
    await assert.rejects(call("click", tab), /Previous action/);
    await call("see", tab);
    assert.equal(await call("click", tab), "ok");
  }
});

test("failed debugger detach blocks writes across handles, never readback; Chrome detach clears the guard", async () => {
  let detach;
  const {api,run,key,call}=fixture({
    onEvent:{addListener(){}},onDetach:{addListener(fn){detach=fn;}},
    attach:async()=>{},detach:async()=>{throw Error("not confirmed");},
    sendCommand:async()=>({data:"image"})
  });
  const a=await key(), b=await key("b");
  await assert.rejects(run({op:"shot",tab:a,session:"a"}),/cleanup unresolved/);
  for(const [tab,session] of [[a,"a"],[b,"b"]]){
    assert.equal(await call("see",tab,session),"ok");
    await assert.rejects(call("click",tab,session),/writes paused/);
  }
  detach({tabId:(await api.tabs.get()).id});
  assert.equal(await call("click",a),"ok");
});

test("diff cannot substitute for a fresh row inspection after paging", async()=>{
  const {api,run,key,call}=fixture();
  const tab=await key();
  const query=op=>run({op,session:"a",tab,match:"record"});
  api.scripting.executeScript=async ({args:[c]})=>[{
    documentId:"doc1",result:{text:"record",complete:true,checked:c.op==="rows" && c.checkRef==="r1"}
  }];
  await query("rows");
  await call("click",tab);
  assert.match(await query("diff"), /paused/);
  await assert.rejects(call("click",tab),/Previous action/);
  assert.equal(await query("rows"),"record");
  await call("click",tab);
});

test("near preserves the diff baseline, reports new HTTP failures without URLs, and requires the original target", async()=>{
  const {api,run,key,events}=fixture();
  const tab=await key();
  const command=(op,ref="r4")=>run({op,session:"a",tab,ref});
  let view="before\nunchanged";
  api.scripting.executeScript=async ({args:[c]})=>[{
    documentId:"doc1", result:{text:c.op==="near"?"local":view,complete:true,checked:c.checkRef===c.ref}
  }];
  await command("see");
  const fail=(requestId,statusCode)=>{
    const e={tabId:41,documentId:"doc1",method:"POST",url:"https://example.org/private?key=secret",requestId};
    events.start(e);events.done({...e,statusCode});
  };
  fail("early",500);
  await command("click");
  fail("later",409);
  assert.match(await command("near","r5"),/paused/);
  await assert.rejects(command("click"),/Previous action/);
  const after=await command("near");
  assert.match(after,/HTTP 409.*cause unknown.*net.*metadata only/);
  assert.doesNotMatch(after,/500|private|secret/);
  view="now\nunchanged";
  const diff=await command("diff");
  assert.match(diff,/before.*now/s);
  assert.doesNotMatch(diff,/local|unchanged/);
});
