import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { isolated, launch, prepare, until } from "../bench/chrome.mjs";
import { request } from "../native/client.mjs";

test("real signed-in Chrome: preserve drafts, inspect one failed POST, fail closed across changes", async t => {
  const home = mkdtempSync("/tmp/browse-e2e-");
  const env = isolated(home);
  process.env.PI_BROWSE_DIR = env.PI_BROWSE_DIR;
  const posts = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/slow-down") {
      res.writeHead(429).end();
      return;
    }
    if (req.url.startsWith("/save")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      posts.push([req.headers.cookie, body]);
      res.writeHead(422).end();
      return;
    }
    res.setHeader("Set-Cookie", "signed_in=1; HttpOnly; Path=/");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<title>Draft ${req.url}</title>
      <form onsubmit="event.preventDefault()"><label>Notes <input id="notes"></label><label>City <input id="city"></label>
      <button onclick="fetch('/save?private=redact',{method:'POST',body:notes.value+':'+city.value})">Save</button></form>`);
  }).listen(0, "127.0.0.1");
  let chrome;
  t.after(async () => {
    await chrome?.close();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const { extension } = await prepare("browse", env);
  // Simulate a previously installed worker in this disposable profile.
  const manifest = extension + "/manifest.json";
  const previous = JSON.parse(readFileSync(manifest,"utf8"));
  previous.version_name = "0.2.1-000000000000";
  writeFileSync(manifest, JSON.stringify(previous));
  // Only in this fresh test profile: mirror the documented unpacked install.
  // CDP alone can load it with Developer mode off, but Chrome then disables
  // the unpacked extension on runtime.reload().
  chrome = await launch(env);
  const settings = await chrome.open("chrome://extensions/");
  const toggle = "document.querySelector('extensions-manager')?.shadowRoot.querySelector('extensions-toolbar')?.shadowRoot.querySelector('#devMode')";
  await until(() => chrome.evaluate(settings,"!!" + toggle), "Developer mode toggle");
  await chrome.evaluate(settings,`if (!${toggle}.checked) ${toggle}.click(); true`);
  await until(() => chrome.evaluate(settings,toggle + ".checked"), "Developer mode");
  await chrome.call("Extensions.loadUnpacked",{path:extension});
  const first = await chrome.open(base + "/one");
  const second = await chrome.open(base + "/two");
  await chrome.evaluate(first, "notes.value = 'unsaved'");
  await chrome.evaluate(second, "notes.value = 'other work'");
  const call = (op, tab, args, session = "one") => request({ op, tab, session, ...args });
  const list = async (match, session) => (await call("tabs", undefined, { match }, session)).split(" ")[0];
  await until(async () => /^\d+-/.test(await list("/one").catch(() => "")), "native connection");
  const install = fileURLToPath(new URL("../native/install.mjs",import.meta.url));
  const update = (...args) => execFileSync(process.execPath,[install,...args],{env,encoding:"utf8",timeout:20000});
  const oldTab = await list("/one");
  const original = await chrome.evaluate(first,"performance.timeOrigin");
  assert.equal(await call("status"), previous.version_name);
  update();
  assert.match(update("--reload"),/Connected/);
  assert.match(update("--status"),/Connected/);
  await assert.rejects(call("see",oldTab),/changed|unavailable/);
  assert.equal(await chrome.evaluate(first,"performance.timeOrigin"),original);
  const afterReload = await list("/one");
  assert.match(update("--reload"),/Connected/);
  assert.match(await call("see",afterReload),/unsaved/);
  const tab = await list("/one");
  const other = await list("/two", "two");
  await assert.rejects(call("see", tab, {}, "two"));
  const [a, b] = await Promise.all([call("see", tab), call("see", other, {}, "two")]);
  assert.match(a, /unsaved/);
  assert.match(b, /other work/);
  const ref = (snapshot, label) => {
    const line = snapshot.split("\n").find(s => s.includes(label) && s.includes("[r"));
    assert.ok(line, snapshot);
    return line.match(/\[(r\d+)\]/)?.[1] ?? assert.fail(line);
  };
  // Page expressions operate on the captured main world, never our isolated state.
  const expr = value => call("eval",tab,{value});
  await chrome.evaluate(first,`window.exampleData=[{id:1,v:8},{id:2,v:4},{id:3,v:9}];true`);
  assert.deepEqual(JSON.parse(await expr("Promise.resolve(exampleData.filter(x=>x.v>5).sort((a,b)=>b.v-a.v).map(x=>x.id))")),[3,1]);
  assert.equal(await expr("typeof document[Symbol.for('pi-browse')]"),"undefined");
  assert.equal(await expr("document.querySelector('button').innerText"),"Save");
  await assert.rejects(call("fill", tab, { ref:ref(a,"City"),value:"wrong" }),/ref/);
  await call("see",tab);
  await assert.rejects(expr("(()=>{window.runs=(window.runs||0)+1;throw Error('PRIVATE')})()"),e=>/exception/i.test(e.message)&&!e.message.includes("PRIVATE"));
  await assert.rejects(expr("++window.runs"),/Previous action/);
  assert.equal(await chrome.evaluate(first,"window.runs"),1);
  await call("see",tab,{limit:20000});
  assert.equal(await expr("false"),"false");
  assert.equal(await expr("null"),"null");
  const short=await call("eval",tab,{value:"'a'.repeat(100)",limit:12});
  assert.match(short,/^a{12}.*truncated/s);
  await call("see",tab);
  const same = await list("/one", "two");
  const old = await call("see", same, {}, "two");
  await call("fill", tab, { ref: ref(await call("see",tab), "City"), value: "Oslo" });
  await assert.rejects(call("fill", same, { ref: ref(old, "City"), value: "Helsinki" }, "two"));
  const submitOld = () => call("click", same, { ref: ref(old, "Save") }, "two");
  assert.equal(await call("see", same, { match: "not-found" }, "two"), "(no match)");
  await assert.rejects(submitOld());
  const saveOnly = await call("see", same, { match: "Save" }, "two");
  await assert.rejects(call("click", same, { ref: ref(saveOnly, "Save") }, "two"));
  const updated = await call("see", tab);
  await chrome.evaluate(first, "notes.value = 'human edit'");
  await assert.rejects(call("click", tab, { ref: ref(updated, "Save") }));
  assert.equal(await chrome.evaluate(first, "notes.value"), "human edit");
  assert.equal(posts.length, 0);

  // Fresh observation + our own verified fill must not require an extra read.
  await chrome.evaluate(first, "notes.value = 'unsaved'");
  const freshDraft = await call("see", tab);
  await call("fill", tab, { ref: ref(freshDraft, "City"), value: "Paris" });
  await call("click", tab, { ref: ref(freshDraft, "Save") });
  await until(async () => (await call("net", tab)).includes("POST 422"), "fetch evidence");
  assert.doesNotMatch(await call("net", tab), /private|redact/);
  assert.doesNotMatch(await call("net", other, {}, "two"), /422/);
  const newcomer = await list("/one", "three");
  await assert.rejects(call("net", newcomer, {}, "three"));
  await call("see", newcomer, {}, "three");
  assert.doesNotMatch(await call("net", newcomer, {}, "three"), /422/);
  assert.deepEqual(posts, [["signed_in=1", "unsaved:Paris"]]);
  assert.equal(await chrome.evaluate(second, "notes.value + city.value"), "other work");

  await chrome.evaluate(first, "city.replaceWith(city.cloneNode())");
  await assert.rejects(call("fill", tab, { ref: ref(freshDraft, "City"), value: "wrong" }));
  await chrome.evaluate(first, "history.pushState(null, '', '/new')");
  await assert.rejects(call("click", tab, { ref: ref(a, "Save") }));
  const next = await list("/new");
  const view = await call("see", next);
  await chrome.evaluate(first, "location.reload()");
  await until(async () => (await list("/new")) !== next, "document replacement");
  await assert.rejects(call("click", next, { ref: ref(view, "Save") }));
  await chrome.evaluate(second, "window.close()").catch(() => {});
  await until(async () => !(await chrome.pages()).some(p => p.targetId === second), "closed tab");
  await assert.rejects(call("click", other, { ref: ref(b, "Save") }, "two"));
  const opened = await call("open", undefined, { value: base + "/three" });
  const owned = opened.split(" ")[0];
  assert.match(await call("see", owned), /City/);
  const background=(await chrome.pages()).find(p=>p.url===base+"/three").targetId;
  assert.equal(await chrome.evaluate(background,"document.hidden"),true);
  const hiddenFill=await call("fill",owned,{ref:ref(await call("see",owned),"City"),value:"guest",trusted:true});
  assert.match(hiddenFill,/verified/);
  assert.deepEqual(await chrome.evaluate(background,"[document.hidden,city.value,notes.value]"),[true,"guest",""]);
  const readback=await call("scroll",owned,{value:"1"});
  assert.match(readback,/City/);
  assert.equal(await chrome.evaluate(background,"document.hidden"),true);
  await chrome.evaluate(background,"scrollTo(0,0);true");
  await assert.rejects(call("close", other, {}, "two"));
  assert.match(await call("activate",owned),/Active/);
  const target = (await chrome.pages()).find(p=>p.url===base+"/three").targetId;
  await chrome.evaluate(target,`document.body.innerHTML =
    '<button id="gate">Trusted</button><input id="field"><input type=file id="attachment">'+
    '<button id="source">Source</button><button id="dest">Dest</button><output id="statusline"></output><div style="height:2000px"></div>';
    gate.onmouseenter=()=>statusline.textContent="Hovered";
    gate.onclick=e=>{if(e.isTrusted){statusline.textContent="Clicked";console.error("secret");fetch("/query?quantity=2&password=secret")}};
    field.oninput=e=>{if(e.isTrusted) statusline.textContent="Typed"};
    field.onkeydown=e=>{if(e.isTrusted && e.key==="Enter") statusline.textContent="Pressed"};
    source.onmousedown=()=>window.dragged=true;
    dest.onmouseup=()=>{if(window.dragged)statusline.textContent="Dropped"}; true`);
  const view3 = await call("see",owned);
  const gate = ref(view3,"Trusted");
  assert.ok((await call("shot", owned)).startsWith("/9j"));
  await chrome.evaluate(target, `document.body.lastElementChild.style.background="#10ce48";
    scrollTo(0,200);true`);
  const full = await call("shot",owned,{value:"full"});
  assert.equal(await chrome.evaluate(target, `(async()=>{
    const image = new Image();
    image.src="data:image/jpeg;base64,${full}";
    await image.decode();
    const ctx=document.createElement("canvas").getContext("2d");
    ctx.drawImage(image,0,100-image.height);
    const [r,g,b]=ctx.getImageData(50,50,1,1).data;
    return scrollY===200 && image.height===document.scrollingElement.scrollHeight && g>180 && r<50 && b<110;
  })()`),true);
  // The element is entirely outside the initial viewport, inside the scrolled
  // viewport. A viewport-relative offset or a silent full fallback must fail.
  await chrome.evaluate(target,`const tile=document.createElement("button");
    tile.textContent="Detail";tile.id="tile";
    tile.style.cssText="position:absolute;top:1120px;left:120px;width:160px;height:80px;background:#2560d0;border:0";
    document.body.append(tile);true`);
  const detail=ref(await call("see",owned),"Detail");
  await assert.rejects(call("shot",owned,{ref:detail}),/viewport/);
  await chrome.evaluate(target,"scrollTo(0,1050);true");
  const crop=await call("shot",owned,{ref:detail});
  assert.equal(await chrome.evaluate(target,`(async()=>{
    const image=new Image();
    image.src="data:image/jpeg;base64,${crop}";
    await image.decode();
    const ctx=document.createElement("canvas").getContext("2d");
    ctx.drawImage(image,0,0);
    const [r,g,b]=ctx.getImageData(15,15,1,1).data;
    return image.width===160 && image.height===80 && b>180 && r<60 && g<120 && scrollY===1050;
  })()`),true);
  await chrome.evaluate(target,"tile.replaceWith(tile.cloneNode(true));true");
  await assert.rejects(call("shot",owned,{ref:detail}),/ref/);
  await chrome.evaluate(target,"scrollTo(0,0);true");
  await call("trace",owned,{value:"quantity"});
  await call("hover",owned,{ref:gate});
  assert.match(await call("diff",owned),/Hovered/);
  await call("click",owned,{ref:gate,trusted:true});
  assert.match(await call("diff",owned),/Clicked/);
  await until(async()=> (await call("logs",owned)).includes("quantity=2"),"trace");
  const logs = await call("logs",owned);
  assert.match(logs,/console error/);
  assert.doesNotMatch(logs,/secret|password/);
  await call("stop",owned);
  await assert.rejects(call("logs",owned));
  await call("fill",owned,{ref:ref(view3,"field"),value:"new",trusted:true});
  const typed = await call("see",owned);
  assert.match(typed,/Typed/);
  assert.match(typed,/field "new"/);
  await call("press",owned,{ref:ref(typed,"field"),value:"Enter",trusted:true});
  assert.match(await call("diff",owned),/Pressed/);
  const drag = {ref:ref(typed,"Source"),value:ref(typed,"Dest")};
  await call("drag",owned,drag);
  await assert.rejects(call("drag",owned,drag),/Previous action/);
  assert.match(await call("diff",owned),/Dropped/);
  await call("upload",owned,{ref:ref(typed,"attachment"),value:"demo.txt",file:"YWJj"});
  assert.equal(await chrome.evaluate(target,"attachment.files[0].text()"),"abc");
  await assert.rejects(call("scroll",owned,{ref:gate,value:"400"}),/Previous action/);
  assert.match(await call("diff",owned),/selected/);
  await chrome.evaluate(target,`attachment.value=""; window.fileEvents=[];
    attachment.oninput=e=>fileEvents.push([e.type,e.isTrusted]);
    attachment.onchange=e=>{fileEvents.push([e.type,e.isTrusted]); if(e.isTrusted)statusline.textContent="Accepted";};true`);
  const upload = {ref:ref(await call("see",owned),"attachment"),value:"demo.txt",file:"YWJj",trusted:true};
  assert.match(await call("upload",owned,upload),/server upload not confirmed/);
  assert.deepEqual(await chrome.evaluate(target,"[fileEvents,statusline.textContent,attachment.files[0].name]"),
    [[["input",true],["change",true]],"Accepted","demo.txt"]);
  assert.equal(await chrome.evaluate(target,"attachment.files[0].text()"),"abc");
  await assert.rejects(call("upload",owned,upload),/Previous action/);
  await call("see",owned);
  await assert.rejects(call("upload",owned,{...upload,ref:ref(await call("see",owned),"attachment")}),/empty file/);
  await call("see",owned);
  assert.equal(await chrome.evaluate(target,"fileEvents.length"),2);
  await call("scroll",owned,{ref:gate,value:"400"});
  assert.equal(await chrome.evaluate(target,"scrollY"),400);
  await assert.rejects(call("close",owned),/draft/);
  await chrome.evaluate(target,`scrollTo(0,0);window.edits=[];
    field.oninput=e=>edits.push([e.isTrusted,field.value]);true`);
  const trustedFill = async value => call("fill",owned,{ref:ref(await call("see",owned),"field"),value,trusted:true});
  await trustedFill("");
  await chrome.evaluate(target,`field.type="email";true`);
  await trustedFill("one@example.test");
  await trustedFill("two@example.test");
  await trustedFill("");
  assert.deepEqual(await chrome.evaluate(target,"edits"),[
    [true,""],[true,"one@example.test"],[true,"two@example.test"],[true,""]
  ]);
  await chrome.evaluate(target,`field.value="old@example.test";
    field.onbeforeinput=e=>{e.preventDefault();field.value="";field.dispatchEvent(new Event("input"))};true`);
  await assert.rejects(trustedFill(""),/not confirmed/);
  assert.deepEqual(await chrome.evaluate(target,"edits.at(-1)"),[false,""]);
  // Moving a button during hover must not dispatch a trusted click at its old position.
  await chrome.evaluate(target,`scrollTo(0,0);document.body.innerHTML='<button id="drift">Move me</button>';
    window.activations=0;drift.onclick=()=>window.activations++;
    drift.onmouseenter=()=>{drift.style.marginLeft="200px"};true`);
  const moving = await call("see",owned);
  await assert.rejects(call("click",owned,{ref:ref(moving,"Move me"),trusted:true}),/moved|changed|failed/i);
  assert.equal(await chrome.evaluate(target,"window.activations"),0);
  // A trusted click that disappears in a capturing handler is still
  // uncertain. Don't claim receipt or replay, even if the page did act.
  await chrome.evaluate(target,`document.body.innerHTML='<button id="accept">Accept</button>';
    window.seen=0;document.addEventListener("click",e=>{
      if(e.isTrusted) window.seen++;
      e.stopImmediatePropagation();
    },{once:true,capture:true});true`);
  const accept={ref:ref(await call("see",owned),"Accept"),trusted:true};
  await assert.rejects(call("click",owned,accept),/not confirmed/);
  await assert.rejects(call("click",owned,accept),/Previous action/);
  assert.equal(await chrome.evaluate(target,"window.seen"),1);
  await chrome.evaluate(target,'accept.onclick=()=>accept.remove();true');
  await call("see",owned);
  assert.match(await call("click",owned,accept),/Trusted click observed/);
  assert.doesNotMatch(await call("see",owned),/Accept/);
  await t.test("a closed shadow modal blocks an old background ref without exposing its contents", async () => {
    await chrome.evaluate(target,`document.body.innerHTML='<button id="send">Send</button><div id="host"></div>';
      window.activations=0;send.onclick=()=>window.activations++;true`);
    const send = ref(await call("see",owned),"Send");
    await chrome.evaluate(target,`window.panel=document.createElement("dialog");
      host.attachShadow({mode:"closed"}).append(panel);
      panel.innerHTML='<button>Private confirmation</button>';
      panel.showModal();true`);
    const click = await call("click",owned,{ref:send}).catch(error => error);
    const blocked = await call("see",owned).catch(error => {
      assert.match(error.message,/modal|closed shadow/i);
      return error.message;
    });
    await chrome.evaluate(target,"panel.close();true");
    const restored = await call("see",owned);
    assert.doesNotMatch([click,blocked,restored].join("\n"),/Private confirmation/);
    ref(restored,"Send");
    assert.equal(await chrome.evaluate(target,"window.activations"),0);
    assert.ok(click instanceof Error, "Background click must be rejected");
    assert.match(click.message,/modal|closed shadow|stale|hidden/i);
  });
  // Activate an unrelated cover. Trigger changes *only* on simulated visibility.
  const cover = await chrome.open("about:blank");
  await until(()=>chrome.evaluate(target,"document.hidden"),"background tab");
  for (const [mutation,expected] of [
    ["gate.replaceWith(gate.cloneNode(true))",/ref|stale/i],
    ["document.body.insertAdjacentHTML('beforeend','<div style=\"position:fixed;inset:0\"></div>')",/covered/i],
    ["document.title='Verify you are human'",/STOP:/],
    ["document.querySelector('input').value='human'",/form changed/i],
  ]) {
    await chrome.evaluate(target,`
      document.title="Draft";
      document.body.innerHTML='<form><input value="draft"><button type=button id=gate>Confirm</button></form>';
      window.activations=0;
      document.onclick=()=>window.activations++;
      document.addEventListener("visibilitychange",()=>{
        if (!document.hidden) { ${mutation}; }
      },{once:true}); true`);
    const before=await call("see",owned);
    await assert.rejects(call("click",owned,{ref:ref(before,"Confirm"),trusted:true}),expected);
    await until(()=>chrome.evaluate(target,"document.hidden"),"focus restored");
    assert.equal(await chrome.evaluate(target,"window.activations"),0);
    assert.equal(await chrome.evaluate(cover,"document.hidden"),false);
  }
  await chrome.evaluate(target, `
    document.body.innerHTML='<div id="editor"></div>';
    window.note=document.createElement('textarea');
    editor.attachShadow({mode:'closed'}).append(note);
    note.value='unsaved note'; true`);
  await call("see",owned);
  await assert.rejects(call("close",owned),/draft/);
  assert.equal(await chrome.evaluate(target,"note.value"),"unsaved note");
  for (const field of ['<input value="original">','<textarea>original</textarea>']) {
    await chrome.evaluate(target, `document.body.innerHTML='${field}'; document.body.firstChild.value=''`);
    await call("see",owned);
    await assert.rejects(call("close",owned),/draft/);
  }
  // Returning to the implicit first option still edits the JS-initialized draft.
  await chrome.evaluate(target,`document.body.innerHTML='<form><select id="priority"><option>low<option>high</select></form>';
    priority.value="high"`);
  const priorities = await call("see",owned);
  await call("fill",owned,{ref:ref(priorities,'"high"'),value:"low"});
  assert.equal(await chrome.evaluate(target,"priority.value"),"low");
  await assert.rejects(call("close",owned),/draft/);
  assert.equal(await chrome.evaluate(target,"priority.value"),"low");
  // Even an identical-looking replacement has no observed initial selection.
  await chrome.evaluate(target,`priority.replaceWith(priority.cloneNode(true)); true`);
  await assert.rejects(call("close",owned),/draft/);
  // A dropdown with no selected attribute has an implicit first enabled
  // option. Clearing that selection is an edit, as is selecting a list item.
  for (const [attrs, options, index] of [
    ["","<option>10<option>25",1],
    ["","<option>10<option>25",-1],
    ["disabled","<option>10<option>25",-1],
    ["","<option value=a>10<option value=a>25",1],
    ["","<option>10<option selected>25",0],
    ["multiple","<option>10<option>25",0],
    ["size=2","<option>10<option>25",0],
    ["","<option disabled>10<option>25",0],
  ]) {
    await chrome.evaluate(target,`document.body.innerHTML='<select ${attrs}>${options}</select>';
      document.querySelector('select').selectedIndex=${index}`);
    await call("see",owned);
    await assert.rejects(call("close",owned),/draft/,attrs + options + index);
    assert.equal(await chrome.evaluate(target,"document.querySelector('select').selectedIndex"),index);
  }
  await chrome.evaluate(target,`document.body.innerHTML =
    '<select><option>10<option>25</select><select size=1><optgroup disabled><option>A</optgroup><option>B</select>' +
    '<select multiple><option>C</select><select size=2><option>D</select>' +
    '<select disabled><option>10<option>25</select><fieldset disabled><select><option>E</select></fieldset>';
    true`);
  await call("see",owned);
  assert.equal(await call("close",owned),"Closed.");
  assert.ok(!(await chrome.pages()).some(p=>p.targetId===target));
  assert.equal(posts.length, 1);
  assert.equal((await chrome.pages()).some(p => p.targetId === first), true);

  // CDP loads an extension for one browser process, unlike manual installation.
  // Reuse the same native registration but start a new process and new Pi session.
  await chrome.close();
  chrome = await launch(env, extension);
  await until(() => call("tabs", undefined, {}, "fresh").catch(() => false), "restart");
  await assert.rejects(call("see", opened.split(" ")[0]));
  const fresh = await call("open", undefined, { value: base + "/four" }, "fresh");
  const last = fresh.split(" ")[0];
  assert.match(await call("see", last, {}, "fresh"), /City/);
  const fourth = (await chrome.pages()).find(p=>p.url===base+"/four").targetId;
  await chrome.evaluate(fourth,"fetch('/slow-down').then(r=>r.status)");
  await until(async()=> (await call("net",last,{},"fresh")).includes("429"),"real 429");
  assert.match(await call("see",last,{},"fresh"),/STOP: HTTP 429/);
  await assert.rejects(call("close",last,{},"fresh"),/STOP: HTTP 429/);
  assert.ok((await chrome.pages()).some(p=>p.targetId===fourth));
});
