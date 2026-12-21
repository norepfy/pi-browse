// Opt-in live comparison. No default Chrome, shared bridge, model, or account.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { isolated, launch, prepare, until, lite } from "./chrome.mjs";
import { request } from "../native/client.mjs";

const url = "https://www.selenium.dev/selenium/web/dynamic.html";
const session = "visibility-bench";
const specs = {lite, chrome:"pi-chrome@0.15.58"};
const arms = ["browse","lite","chrome","dom"]; // dom: pi-browse without trusted:true
const modes = ["front","background","minimized"];
if (process.argv[2] !== "--live" || (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY))
  throw Error("Requires desktop. Use node bench/visibility.mjs --live [rounds] [arm]");
const rounds = Number(process.argv[3] ?? 2);
const selected = process.argv[4] ? [process.argv[4]] : arms;
assert.ok(selected.every(a=>arms.includes(a)) && [1,2,3].includes(rounds));
const root = mkdtempSync("/tmp/piv-");

// Both competitors use /next and /result. Feed the real extension commands
// on a dedicated ephemeral loopback port, never their normal Pi bridge.
async function bridge() {
  let job, seq = 0, waiting;
  function flush() {
    if (!waiting || !job || job.sent) return;
    job.sent = true;
    waiting.end(JSON.stringify({type:"command",command:job.command}));
    waiting = null;
  }
  const server = createServer(async (req,res)=>{
    res.setHeader("content-type","application/json");
    if (req.method==="GET" && req.url.split("?")[0]==="/next") {
      waiting?.end("{}");
      waiting=res;
      const timer=setTimeout(()=>res.end("{}"),15000);
      res.on("close",()=>{clearTimeout(timer); if(waiting===res) waiting=null;});
      flush();
    } else if(req.method==="POST" && req.url==="/result") {
      let body="";
      for await (const chunk of req) body+=chunk;
      res.end("{}");
      const data=JSON.parse(body);
      if (job && data.id===job.command.id) {
        const {done}=job;
        job=null;
        done(data);
      }
    } else res.writeHead(404).end();
  }).listen(0,"127.0.0.1");
  await once(server,"listening");
  const {port}=server.address();
  assert.notEqual(port,17318);
  return {port,close(){server.close();server.closeAllConnections();},
    async send(action,params={}) {
      assert.ok(!job);
      const data=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error("bridge timeout: "+action)),31000);
        const command={id:crypto.randomUUID()+"-"+ ++seq,action,params:{sessionKey:session,...params},remainingMs:10000};
        job={command,done:r=>{clearTimeout(timer);resolve(r)}};
        flush();
      });
      if(!data.ok) throw Error(data.error?.message ?? data.error);
      return data.result;
    }};
}

function companion(arm,env,port) {
  const opts={cwd:env.HOME,env,encoding:"utf8"};
  const spec=specs[arm];
  const tar=execFileSync("npm",["pack",spec,"--ignore-scripts","--silent"],opts).trim();
  execFileSync("tar",["-xzf",tar],opts);
  const pkg=env.HOME+"/package";
  assert.equal(JSON.parse(readFileSync(pkg+"/package.json")).version,spec.split("@")[1]);
  const extension=env.HOME+"/extension";
  cpSync(pkg+(arm==="lite"?"/browser-extension":"/extensions/chrome-profile-bridge/browser-extension"),extension,{recursive:true});
  const path=extension+(arm==="lite"?"/background/transport.js":"/service_worker.js");
  const source=readFileSync(path,"utf8");
  const before=arm==="lite"?"17_318":"127.0.0.1:17318";
  assert.equal(source.split(before).length,2);
  writeFileSync(path,source.replace(before,arm==="lite"?String(port):"127.0.0.1:"+port));
  return extension;
}

const clock=()=>Math.round(performance.now());
const inspect=`(() => {
  const input=document.querySelector("#revealed");
  return {visibility:document.visibilityState,focused:document.hasFocus(),
    status:performance.getEntriesByType('navigation')[0]?.responseStatus,
    visible:!!input?.checkVisibility(), ready:!!document.querySelector("#reveal") && !!input,
    clicks:window.benchClicks, elapsed:window.benchElapsed};
})()`;
const seed=`(() => {
  window.benchClicks=[];
  const button=document.querySelector("#reveal");
  if(button) button.addEventListener("click",e=>{
    window.benchClicks.push(e.isTrusted);
    const then=performance.now();
    new MutationObserver((_,obs)=>{
      if(document.querySelector("#revealed").checkVisibility()){
        window.benchElapsed=Math.round(performance.now()-then);
        obs.disconnect();
      }
    }).observe(document.querySelector("#revealed"),{attributes:true});
  },true);
  return ${inspect};
})()`;

async function trial(arm,mode,round,b,wire) {
  const row={arm,mode,round,chrome:b.product};
  const local = !wire;
  const send=wire?.send;
  const browse=(op,args={})=>request({op,session,...args},undefined,false);
  const blank=(await b.pages()).find(t=>t.url==="about:blank");
  let id,tab,cover=blank?.targetId;
  if(arm==="lite") {
    tab=(await send("tab.new",{url})).id;
    await until(async()=> (await b.pages()).some(t=>t.url===url),"Selenium page");
    id=(await b.pages()).find(t=>t.url===url).targetId;
  } else id=await b.open(url);
  const win=await b.call("Browser.getWindowForTarget",{targetId:id});
  const windowId=win.windowId;
  const bounds=async()=> (await b.call("Browser.getWindowBounds",{windowId})).bounds.windowState;
  const set=async windowState=>b.call("Browser.setWindowBounds",{windowId,bounds:{windowState}});
  await until(async()=>b.evaluate(id,'document.readyState==="complete"'),"ready");
  const initial=await b.evaluate(id,seed);
  if(!initial.ready || initial.visible || [403,429].includes(initial.status)) throw Error("STOP: unexpected Selenium page "+JSON.stringify(initial));
  if (local) {
    const tabs=await browse("tabs",{match:url});
    tab=tabs.split(" ")[0];
    assert.match(tab,/^\d+-/);
  }
  if (arm==="chrome") tab=(await send("tab.list")).find(t=>t.url===url).id;
  if (arm==="lite" && mode==="background") {
    const before=new Set((await b.pages()).map(t=>t.targetId));
    await send("tab.new",{url:"about:blank"});
    cover=(await b.pages()).find(t=>!before.has(t.targetId)).targetId;
  }
  const target=arm==="lite"?{tabId:tab}:{targetId:tab,background:true,backgroundPolicy:true,foreground:false};
  if(mode==="background") {
    assert.equal((await b.call("Browser.getWindowForTarget",{targetId:cover})).windowId,windowId);
    await b.call("Target.activateTarget",{targetId:cover});
  } else {
    await b.call("Target.activateTarget",{targetId:id});
    if(mode==="minimized") await set("minimized");
  }
  await sleep(600);
  row.before=await b.evaluate(id,inspect);
  row.state=await bounds();
  let ref;
  if(local){
    const s=await browse("see",{tab});
    if(s.startsWith("STOP:"))throw Error("STOP: page blocked");
    ref=/\[(r\d+)\] button Reveal a new input/.exec(s)?.[1];
    assert.ok(ref,s.slice(0,200));
  }
  if(local) {
    assert.equal(row.before.visibility,mode==="front"?"visible":"hidden");
    assert.equal(row.state==="minimized",mode==="minimized");
  }
  const start=clock();
  try {
    const reply=local?await browse("click",{tab,ref,trusted:arm==="browse"}):
      await send("page.click",{...target,selector:"#reveal"});
    row.input=reply.input??"sent";
  } catch(e){
    if(e.message.includes("STOP:")) throw e;
    row.clickError=e.message.slice(0,150);
  }
  row.clickMs=clock()-start;
  row.visibilityAfterInput=(await b.evaluate(id,inspect)).visibility;
  if (mode==="background") row.coverVisible=await b.evaluate(cover,"!document.hidden");
  const wait=clock();
  try {
    if(local) {
      row.observed=(await browse("wait",{tab,match:"revealed",value:"control"}))==="Visible enabled control found.";
    } else {
      await send("page.waitFor",{...target,kind:"expression",value:'document.querySelector("#revealed").checkVisibility()',timeoutMs:5000,intervalMs:250});
      row.observed=true;
    }
  } catch(e){if(e.message.startsWith("STOP:"))throw e;row.waitError=e.message.slice(0,125);}
  row.waitMs=clock()-wait;
  const shot=clock();
  try{
    const raw=local?await browse("shot",{tab}):await send(arm==="chrome"?"page.screenshot.background":"page.screenshot",{...target,format:"jpeg",quality:75});
    row.shotMs=clock()-shot;
    const data=local?raw:arm==="lite"?raw.images[0].data:raw.dataUrl.split(",")[1];
    const pixels=execFileSync("magick",["-","-crop","340x50+0+0","+repage","-colorspace","gray","-depth","8","gray:-"],{input:Buffer.from(data,"base64")});
    row.dark=pixels.filter(p=>p<135).length;
    if(process.env.VIS_CROPS)writeFileSync(process.env.VIS_CROPS+"/"+arm+"-"+round+"-"+mode+".jpg",execFileSync("magick",["-","-crop","620x75+0+0","+repage","jpeg:-"],{input:Buffer.from(data,"base64")}));
  }catch(e){row.shotMs=clock()-shot;row.shotError=e.message.slice(0,155);}
  const recover=clock();
  try{
    if(local) row.recovered=(await browse("see",{tab,match:"Reveal a new input"})).includes("Reveal a new input");
    else row.recovered=!!(await send("page.waitFor",{...target,kind:"selector",value:"#reveal",timeoutMs:3000}));
  } catch(e){row.recoverError=e.message.slice(0,150);}
  row.recoverMs=clock()-recover;
  row.after=await b.evaluate(id,inspect);
  row.endState=await bounds();
  console.log(JSON.stringify(row));
  if(await bounds()==="minimized") {await set("normal");await sleep(400);}
  if (arm==="lite" && mode==="background")await b.call("Target.closeTarget",{targetId:cover});
  if(arm==="lite")await b.call("Target.createTarget",{url:"about:blank"});
  await b.call("Target.closeTarget",{targetId:id});
  await until(async()=>!(await b.pages()).some(t=>t.targetId===id),"tab cleanup");
}

async function run(arm) {
  const env=isolated(mkdtempSync(root+"/"+arm+"-"));
  for(const key of ["DISPLAY","XAUTHORITY","WAYLAND_DISPLAY","XDG_RUNTIME_DIR","XDG_SESSION_TYPE","HTTPS_PROXY","HTTP_PROXY","NO_PROXY"])
    if(process.env[key])env[key]=process.env[key];
  process.env.PI_BROWSE_DIR=env.PI_BROWSE_DIR;
  const wire=Object.hasOwn(specs,arm)?await bridge():null;
  let browser;
  try{
    const extension=wire?companion(arm,env,wire.port):(await prepare("browse",env)).extension;
    browser=await launch(env,extension,{headed:true});
    if(wire)await wire.send("tab.list");
    for(let i=1;i<=rounds;i++) for(const mode of i%2?modes:modes.toReversed()) {
      console.error(arm,i,mode);
      await trial(arm,mode,i,browser,wire);
    }
  }finally{await browser?.close();wire?.close();}
}
try{for(const arm of selected)await run(arm);}
finally{rmSync(root,{recursive:true,force:true,maxRetries:5});}
