import test from "node:test";
import {debugging} from "../chrome/debug.js";
import assert from "node:assert/strict";
import {diagnostics} from "../chrome/diagnostics.js";

test("trace isolates tabs, ignores old events and exposes only one requested field",async()=>{
  let emit;
  const domains=[];
  const log=diagnostics({onEvent:{addListener(fn){emit=fn}},sendCommand:async (_,name)=>domains.push(name)});
  await assert.rejects(log.start(1,"https://site.test","token"));
  await log.start(1,"https://site.test");
  assert.deepEqual(domains,["Runtime.enable"]);
  await log.start(2,"https://site.test","quantity");
  const request = {url:"https://site.test/order?cookie=private",postData:'{"quantity":3,"secret":"hidden"}'};
  for (const tabId of [1,2]) emit({tabId},"Network.requestWillBeSent",{type:"Fetch",wallTime:Date.now()/1000,request});
  emit({tabId:2},"Runtime.consoleAPICalled",{timestamp:0,type:"error"});
  emit({tabId:2},"Network.requestWillBeSent",{type:"Fetch",wallTime:Date.now()/1000,
    request:{url:"https://unrelated.test?quantity=456"}});
  assert.equal(log.read(1),"");
  assert.equal(log.read(2),"request site.test quantity=3");
  for(let n=0;n<85;n++) emit({tabId:2},"Runtime.consoleAPICalled",{timestamp:Date.now(),type:"warning",args:["secret"]});
  assert.deepEqual(log.read(2).split("\n"),Array(80).fill("console warning"));
  log.stop(2);
  assert.equal(log.read(2),"");
});

test("a hung screenshot is bounded and detached; a late result cannot replace the next capture",async()=>{
  const first=Promise.withResolvers();
  let shots=0, detached=0;
  const event={addListener(){}};
  const debug=debugging({
    onDetach:event,onEvent:event,attach:async()=>{},detach:async()=>{detached++},
    sendCommand:async()=>++shots===1?first.promise:{data:"next"}
  },30);
  const shot=()=>debug.run(1,"owner","https://example.org",{op:"shot"},async()=>{},async()=>'{"hidden":false}');
  await assert.rejects(shot(),/Screenshot timed out/);
  assert.equal(debug.owner(1),undefined);
  assert.equal(detached,1);
  first.resolve({data:"late"});
  assert.equal(await shot(),"next");
  assert.equal(detached,2);
});

test("background scroll restores focus and detaches without replay even on failure",async()=>{
  for (const fault of ["none","paint","scroll","restore"]) {
    const calls=[];
    const event={addListener(){}};
    const debug=debugging({onDetach:event,onEvent:event,attach:async()=>{},detach:async()=>calls.push("detach"),
      sendCommand:async(_,method,args)=>{
        const step=method==="Emulation.setFocusEmulationEnabled" ? args.enabled?"focus":"restore":method;
        calls.push(step);
        if (step===fault || (fault==="paint" && step==="Page.startScreencast")) throw Error("lost");
      }});
    const run=debug.run(1,"owner","https://example.org",{op:"scroll",value:"100"},async()=>{},async()=>{
      calls.push("scroll");
      if(fault==="scroll") throw Error("lost");
      return "done";
    });
    if(fault==="none") assert.equal(await run,"done");
    else await assert.rejects(run,/lost|restore failed/);
    assert.deepEqual(calls,["focus","Page.startScreencast",...fault==="paint"?[]:["scroll"],"restore","detach"]);
  }
});

test("hidden shot keeps painting only during capture, including when a trace already owns the debugger", async()=>{
  for (const fault of ["none","start","capture","stop","navigation"]) {
    const calls=[];
    const event={addListener(){}};
    let moved=false;
    const debug=debugging({
      onDetach:event,onEvent:event,attach:async()=>{},detach:async()=>calls.push("detach"),
      async sendCommand(_,method,args) {
        calls.push(method);
        if (method==="Page.startScreencast") {
          assert.ok(args.maxWidth<=2 && args.maxHeight<=2 && args.everyNthFrame>=1_000_000);
          if (fault==="navigation") moved=true;
          if (fault==="start") return new Promise(()=>{});
        }
        if (method==="Page.captureScreenshot") {
          if (fault==="capture") return new Promise(()=>{});
          return {data:"fresh"};
        }
        if (method==="Page.stopScreencast" && fault==="stop") throw Error("stop failed");
      }
    },30);
    const run=op=>debug.run(1,"a","https://example.org",{op},async()=>{
      if(moved)throw Error("navigated");
    },async()=>'{"hidden":true}');
    await run("trace");
    try {
      if(fault==="none") assert.equal(await run("shot"),"fresh");
      else await assert.rejects(run("shot"),/timed out|navigated|cleanup/);
      assert.equal(calls.filter(m=>m==="Page.captureScreenshot").length,["start","navigation"].includes(fault)?0:1);
      assert.equal(calls.filter(m=>m==="Page.startScreencast").length,1);
      assert.equal(calls.filter(m=>m==="Page.stopScreencast").length,["none","stop"].includes(fault)?1:0);
      assert.equal(calls.filter(m=>m==="detach").length,fault==="none"?0:1);
      assert.equal(calls.some(m=>m.startsWith("Emulation.")),false);
      assert.equal(debug.owner(1),fault==="none"?"a":undefined);
    } finally {await debug.release(1);}
    debug.assertReloadable();
  }
});

test("full shot is explicit, bounded and never scrolls, focuses or falls back to viewport",async()=>{
  const calls=[];
  const event={addListener(){}};
  const debug=debugging({
    onDetach:event,onEvent:event,attach:async()=>{},detach:async()=>{},
    sendCommand:async (_,method,params)=>{calls.push([method,params]);return {data:"jpeg"};}
  });
  const run=(value,metrics)=>debug.run(1,"a","https://example.org",{op:"shot",value},async()=>{},
    async()=>JSON.stringify(metrics??{hidden:false}));
  const size={width:800,height:4000,dpr:2};
  await run(undefined);
  assert.equal(calls[0][1].captureBeyondViewport,false);
  assert.equal(calls[0][1].clip,undefined);
  await run("full",size);
  assert.deepEqual(calls[1][1].clip,{x:0,y:0,width:800,height:4000,scale:0.5});
  assert.equal(calls[1][1].captureBeyondViewport,true);
  for (const metrics of [{...size,height:99999},{...size,width:8000},{...size,dpr:0},{...size,width:-1}])
    await assert.rejects(run("full",metrics),/dimensions/);
  assert.deepEqual(calls.map(c=>c[0]),["Page.captureScreenshot","Page.captureScreenshot"]);
});

test("a crop never falls back to the viewport or returns pixels after target drift",async()=>{
  const event={addListener(){}};
  let shots=0;
  const debug=debugging({
    onDetach:event,onEvent:event,attach:async()=>{},detach:async()=>{},
    sendCommand:async (_,method,args)=>{
      assert.equal(method,"Page.captureScreenshot");
      assert.equal(args.captureBeyondViewport,false);
      assert.deepEqual(args.clip,{x:30,y:810,width:80,height:40,scale:0.5});
      shots++;
      return {data:"discard"};
    }
  });
  const shot=locate=>debug.run(1,"a","https://example.org",{op:"shot",ref:"r1"},async()=>{},locate);
  await assert.rejects(shot(async()=>{throw Error("stale ref")}),/stale/);
  await assert.rejects(shot(async()=>JSON.stringify({
    x:30,y:810,width:80,height:40,dpr:2,scrollY:800+shots
  })),/changed/);
  assert.equal(shots,1);
});

test("late debugger attachment is quarantined until cleanup",async()=>{
  const pending=Promise.withResolvers();
  let detached=0;
  const event={addListener(){}};
  const debug=debugging({
    onDetach:event,onEvent:event,attach:()=>pending.promise,detach:async()=>{detached++},
    sendCommand:async()=>({data:"shot"})
  },30);
  const shot=()=>debug.run(2,"owner","https://example.org",{op:"shot"},async()=>{},async()=>'{"hidden":false}');
  await assert.rejects(shot(),/attach timed out/);
  assert.throws(debug.assertReloadable,/Debugger busy/);
  await assert.rejects(shot(),/unresolved/);
  pending.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(detached,1);
  assert.equal(await shot(),"shot");
  debug.assertReloadable();
});

test("trusted fill rechecks focus after async verification immediately before insertion",async()=>{
  for (const moved of [true,false]) {
    const calls=[];
    const event={addListener(){}};
    const debug=debugging({
      onDetach:event,onEvent:event,attach:async()=>{},detach:async()=>{},
      sendCommand:async (_,method)=>{calls.push(method)}
    });
    let prepared=false, focused=true;
    const fill=debug.run(1,"a","https://example.org",{op:"fill",value:"new"},async()=>{
      if (prepared) {
        calls.push("verify");
        if (moved) focused=false;
      }
    },async phase=>{
      if (phase==="confirm") return "confirmed";
      prepared=true;
      calls.push(phase??"prepare");
      return JSON.stringify({x:10,y:10,focused});
    });
    if (moved) {
      await assert.rejects(fill,/focus/);
      assert.ok(!calls.includes("Input.insertText"));
    } else {
      assert.equal(await fill,"confirmed");
      assert.deepEqual(calls,["prepare","verify","verifyKeyboard","Input.insertText","verify"]);
    }
  }
});

test("hidden drag rechecks both targets after focus and releases focus once",async()=>{
  for(const blocked of [false,true]){
    const calls=[];
    const event={addListener(){}};
    const debug=debugging({
      onDetach:event,onEvent:event,attach:async()=>{},detach:async()=>{},
      sendCommand:async (_,method,args)=>{calls.push(args.type??args.enabled)}
    });
    let checks=0;
    const drag=debug.run(1,"a","https://example.org",{op:"drag"},async()=>{},async()=>{
      if(++checks===2 && blocked) throw Error("Stale target");
      return JSON.stringify({x:10,y:10,toX:60,toY:60,hidden:checks===1});
    });
    if(blocked) {
      await assert.rejects(drag,/Stale target/);
      assert.deepEqual(calls,[true,false]);
    } else {
      await drag;
      assert.deepEqual(calls.filter(v=>v!=="mouseMoved"),[true,"mousePressed","mouseReleased",false]);
    }
  }
});

test("eval pins the main world and never retries a lost or ambiguous result",async()=>{
  for (const fault of ["ok","ambiguous","moved","blocked","lost","timeout"]) {
    const listeners=new Set(), evals=[];
    let moved=false;
    const api={
      onDetach:{addListener(){}},
      onEvent:{addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f)},
      attach:async()=>{},detach:async()=>{},
      async sendCommand(target,method,args){
        if(method==="Page.getFrameTree") return {frameTree:{frame:{id:"root"}}};
        if(method==="Runtime.enable"){
          const context=(uniqueId,frameId,type="default")=>{
            for(const emit of listeners)emit(target,"Runtime.executionContextCreated",
              {context:{uniqueId,auxData:{type,frameId,isDefault:type==="default"}}});
          };
          context("foreign","child");context("ours","root","isolated");context("page","root");
          if(fault==="ambiguous")context("second","root");
        }
        if(method==="Runtime.evaluate"){
          evals.push(args);
          if(fault==="timeout")return new Promise(()=>{});
          if(fault==="lost")throw Error("Sensitive error details");
          if(fault==="moved")moved=true;
          return {result:{value:[42]}};
        }
      }
    };
    const task=debugging(api,25).run(2,"owner","https://example.org",{op:"eval",value:"[42]"},
      async()=>{if(moved)throw Error("private details")},async()=>{
        if (fault==="blocked" && evals.length) throw Error("STOP: verification");
        return "ok";
      });
    if(fault==="ok")assert.equal(await task,"[42]");
    else if (fault==="ambiguous") await assert.rejects(task,/unique page/);
    else await assert.rejects(task,error=>{
      assert.equal(error.message,(fault==="blocked" ? "STOP: verification\n" : "")+
        "JS outcome unknown; inspect with see, do not repeat.");
      return true;
    });
    assert.equal(evals.length,fault==="ambiguous"?0:1);
    for(const args of evals)assert.equal(args.uniqueContextId,"page");
  }
});

test("trusted file selection fails closed on missing permission, wrong world, replacement or lost reply",async t=>{
  const original = Object.getOwnPropertyDescriptor(globalThis,"chrome");
  t.after(()=>{if(original) Object.defineProperty(globalThis,"chrome",original);else delete globalThis.chrome;});
  for (const fault of ["permission","foreign","replacement","lost"]) {
    globalThis.chrome={runtime:{id:"test"},extension:{isAllowedFileSchemeAccess:async()=>fault!=="permission"}};
    const contexts=new Set(),calls=[];
    const debug=debugging({
      onDetach:{addListener(){}},
      onEvent:{addListener:f=>contexts.add(f),removeListener:f=>contexts.delete(f)},
      attach:async()=>{},detach:async()=>{},
      async sendCommand(source,method,params){
        calls.push(method);
        if(method==="Runtime.enable") for (const emit of contexts) emit(source,"Runtime.executionContextCreated",
          {context:{uniqueId:"world",origin:"chrome-extension://"+(fault==="foreign"?"other":"test"),auxData:{type:"isolated"}}});
        if(method==="Runtime.enable" && fault==="lost") for (const emit of contexts)
          emit(source,"Runtime.executionContextCreated",{context:{uniqueId:"old",origin:"chrome-extension://test",auxData:{type:"isolated"}}});
        if(method==="Runtime.evaluate"){
          assert.match(params.expression,/ticket===("ok")/);
          return params.uniqueContextId==="old" ? {result:{subtype:"null"}} : {result:{subtype:"node",objectId:"file-input"}};
        }
        if(method==="DOM.setFileInputFiles"){
          assert.equal(params.objectId,"file-input");
          throw Error("sensitive native /path/to/file");
        }
      }
    });
    const cmd={op:"upload",trusted:true,file:"/private/.upload-Ab1234/demo.txt",value:"demo.txt"};
    await assert.rejects(debug.run(1,"owner","https://example.test",cmd,async()=>{},async phase=>{
      if(fault==="replacement"&&phase==="verifyUpload") throw Error("changed");
      return "ok";
    }),/does not allow|target unavailable|changed|unconfirmed/);
    assert.equal(calls.filter(m=>m==="DOM.setFileInputFiles").length,fault==="lost"?1:0);
    if(fault==="permission")assert.deepEqual(calls,[]);
  }
});

test("hidden trusted click: never replay; failed focus cleanup stops trace and quarantines writes until detached",async()=>{
  for (const fault of ["enable","restore","detach","none"]) {
    const calls=[];
    const detached=Promise.withResolvers();
    const debug=debugging({
      onEvent:{addListener(){}}, onDetach:{addListener(){}},
      attach:async()=>{},detach:async()=>{calls.push("detach");if(fault==="detach") await detached.promise;},
      async sendCommand(_,method,args) {
        if(method==="Emulation.setFocusEmulationEnabled") {
          const stage=args.enabled?"enable":"restore";
          calls.push(stage);
          if(stage===fault) return new Promise(()=>{});
        } else calls.push(args?.type||method);
      }
    },20);
    let n=0;
    const run=op=>debug.run(1,"a","https://example.org",{op,trusted:op==="click"},async()=>{},
      async phase=>phase==="confirm"?"effect unknown":JSON.stringify({x:2,y:2,hidden:!n++}));
    if(fault==="restore") await run("trace");
    if(fault==="none") assert.match(await run("click"),/unknown/);
    else await assert.rejects(run("click"),/timed out|restore failed|cleanup unresolved/);
    assert.deepEqual(calls.filter(s=>s!=="Runtime.enable"),[
      "enable",...(fault==="enable"?[]:["mouseMoved","mousePressed","mouseReleased"]),"restore","detach"
    ]);
    assert.equal(debug.owner(1),undefined);
    if(fault==="detach") {
      assert.throws(()=>debug.assertReady(1),/writes paused/);
      await assert.rejects(run("click"),/cleanup unresolved/);
      detached.resolve();
      await new Promise(resolve=>setImmediate(resolve));
    }
    debug.assertReady(1);
  }
});
