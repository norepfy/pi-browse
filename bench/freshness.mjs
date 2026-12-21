// Opt-in, local only. No accounts or default profile. Run on a desktop.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { isolated, launch, prepare, until } from "./chrome.mjs";
import { request } from "../native/client.mjs";

if (process.argv[2] !== "--headed") throw Error("Use --headed; opens and minimizes isolated test windows.");
const cold=process.argv[3]==="--cold";
const previous=cold ? process.argv[4] : undefined;
const server = createServer((_,res)=>{
  res.writeHead(200,{"Content-Type":"text/html","Cache-Control":"no-store"});
  res.end('<title>Pixel probe</title><body style="background:#111">Initial</body>');
}).listen(0,"127.0.0.1");
await once(server,"listening");
const url = "http://127.0.0.1:" + server.address().port + "/";
const colors = [[229,57,53],[67,160,71],[30,136,229],[253,216,53]];

async function trial(fast) {
  const home=mkdtempSync("/tmp/pib-pixel-");
  const env=isolated(home);
  for(const k of ["DISPLAY","XAUTHORITY","WAYLAND_DISPLAY","XDG_RUNTIME_DIR","XDG_SESSION_TYPE"])
    if(process.env[k]) env[k]=process.env[k];
  process.env.PI_BROWSE_DIR=env.PI_BROWSE_DIR;
  let browser;
  try {
    const {extension}=previous ? await prepare("previous",env,null,previous) : await prepare("browse",env);
    if(fast) {
      const path=extension+"/debug.js", source=readFileSync(path,"utf8");
      const key="captureBeyondViewport:!!clip";
      assert.equal(source.split(key).length,2);
      writeFileSync(path,source.replace(key,key+",optimizeForSpeed:true"));
    }
    browser=await launch(env,extension,{headed:true});
    const target=await browser.open(url);
    const cover=(await browser.pages()).find(t=>t.url==="about:blank").targetId;
    const {windowId}=await browser.call("Browser.getWindowForTarget",{targetId:target});
    const state=async()=> (await browser.call("Browser.getWindowBounds",{windowId})).bounds.windowState;
    const activate=targetId=>browser.call("Target.activateTarget",{targetId});
    const bounds=windowState=>browser.call("Browser.setWindowBounds",{windowId,bounds:{windowState}});
    const send=(op,tab,value)=>request({op,tab,value,session:"pixels",match:op==="tabs"?url:undefined},undefined,false);
    let tab;
    await until(async()=>{
      const list=await send("tabs").catch(()=>"");
      tab=list.split(" ")[0];
      return /^\d+-/.test(tab);
    },"isolated tab");
    const results=[];
    // Change *after* hiding. Hold the expected color stable until the returned
    // JPEG has been decoded. No cycling palette or racing page timers.
    for(const [i,color] of colors.entries()){
      const minimized=cold || i===1 || i===2;
      let page=target;
      if(cold) {
        // Unlike switching away from a painted tab, these documents have
        // never been visible. Exercise both viewport and full captures.
        if(!i) {
          // On Wayland a minimize request before the new window is mapped is ignored.
          await sleep(1500);
          await bounds("minimized");
          await until(async()=>await state()==="minimized","minimized window");
        }
        const dest=url+"cold-"+i;
        tab=(await send("open",undefined,dest)).split(" ")[0];
        page=(await browser.pages()).find(t=>t.url===dest).targetId;
      } else {
        if(await state()==="minimized")await bounds("normal");
        await activate(minimized?target:cover);
        if(minimized)await bounds("minimized");
      }
      await until(async()=>await browser.evaluate(page,"document.hidden") &&
        (await state()==="minimized")===minimized,"hidden target");
      const label="frame-"+i;
      const before=await browser.evaluate(page,`document.body.textContent='${label}';
        document.body.style.background='rgb(${color})';
        document.body.style.height='2500px';
        window.changed=false;
        for (const k of ['focus','visibilitychange','scroll']) window.addEventListener(k,()=>window.changed=true);
        [innerWidth,innerHeight,scrollY,performance.timeOrigin]`);
      await sleep(250);
      const start=performance.now();
      const full=cold && (i===1 || i===2);
      const row={fast,mode:cold?"cold":minimized?"minimized":"background",full,label,expected:color};
      try {
        const jpeg=await send("shot",tab,full?"full":undefined);
        row.ms=Math.round(performance.now()-start);
        const pixel=execFileSync("magick",["-","-crop",full?"1x1+100+2450":"1x1+100+100","+repage","-depth","8","rgb:-"],{input:Buffer.from(jpeg,"base64")});
        row.pixel=[...pixel];
        row.fresh=pixel.length===3 && pixel.every((v,j)=>Math.abs(v-color[j])<=10);
      }catch(e){row.ms=Math.round(performance.now()-start);row.error=e.message;}
      row.readable=(await send("see",tab)).includes(label);
      await sleep(250);
      const [hidden,changed,after]=await browser.evaluate(page,
        "[document.hidden,window.changed,[innerWidth,innerHeight,scrollY,performance.timeOrigin]]");
      row.hidden=hidden;
      row.intact=!changed && JSON.stringify(before)===JSON.stringify(after);
      assert.equal(await state()==="minimized",minimized);
      console.log(JSON.stringify(row));
      assert.ok(row.hidden && row.readable);
      results.push(row);
    }
    return results;
  } finally {
    await browser?.close();
    rmSync(home,{recursive:true,force:true,maxRetries:5});
  }
}
try {
  const rows=cold ? await trial(false) : [...await trial(false),...await trial(true)];
  if(rows.some(r=>!r.fresh || !r.intact))process.exitCode=1;
} finally { server.close(); }
