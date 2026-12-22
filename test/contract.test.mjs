import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { preProcessFile } from "typescript";
import register, { prose } from "../src/index.ts";
import { operations, validate } from "../chrome/protocol.js";

test("wait delay requires tab and integer milliseconds without match", () => {
  const cmd = { session: "s", op: "wait", tab: "t", value: "1" };
  for (const value of ["1", "5000"]) assert.equal(validate({ ...cmd, value }), "wait");
  for (const value of [undefined, "control", "", 1, "0", "5001", "-1", "1.5", "1e3", " 1"])
    assert.throws(() => validate({ ...cmd, value }));
  for (const match of ["", " ", "receipt"]) assert.throws(() => validate({ ...cmd, match }));
  assert.throws(() => validate({ ...cmd, tab: undefined }));
});

test("Pi advertises the worker contract; invalid writes fail before dispatch", () => {
  const tools = [];
  register({ on() {}, registerCommand() {}, registerTool: tool => tools.push(tool) });
  const schema = tools.find(tool => tool.name === "browse").parameters;
  assert.deepEqual(schema.properties.op.enum, [...Object.keys(operations), "batch", "read", "progress"]);
  const valid = { session: "s", tab: "t", ref: "r1", value: "control", match: "m" };
  for (const [op, rule] of Object.entries(operations)) {
    const args = { ...valid, op, value: op === "shot" ? undefined : valid.value };
    if (op === "eval") { delete args.ref; delete args.match; }
    assert.equal(validate(args), rule.kind);
    for (const name of rule.requires) {
      assert.ok(Object.hasOwn(schema.properties, name));
      assert.throws(() => validate({ ...args, [name]: undefined }));
    }
  }
  assert.equal(validate({ ...valid, op: "shot", ref:undefined, value:"full" }), "debug");
  assert.throws(() => validate({ ...valid, op: "shot", value:"full" }), /not both/);
  assert.throws(() => validate({ ...valid, op: "shot", ref:undefined, value: "all" }), /viewport/);
  assert.equal(validate({session:"s",op:"scroll",tab:"t",value:"500"}),"write");
  assert.throws(()=>validate({...valid,op:"eval"}),/JavaScript/);
  assert.throws(()=>validate({session:"s",op:"eval",tab:"t",value:"1",limit:1e6}),/limit/);
  assert.equal(validate({ ...valid, op: "wait", value: undefined }), "wait");
  assert.throws(() => validate({ ...valid, op: "wait", value: "wrong" }), /control/);
  assert.equal(schema.properties.active.type, "boolean");
  assert.equal(validate({ ...valid, op: "open", active: true }), "open");
  assert.throws(() => validate({ ...valid, op: "open", active: "false" }));
  assert.throws(() => validate({ ...valid, op: "see", active: true }));
  assert.equal(validate({ ...valid, op: "fill", value: "" }), "write");
  assert.throws(() => validate({ ...valid, op: "press", value: "" }));
  assert.throws(() => validate({ ...valid, op: "toString" }));
});

test("Chrome loads browser modules only, native transport stays independent of Pi and the DOM", () => {
  for (const dir of ["chrome", "native"]) {
    const base = new URL("../" + dir + "/", import.meta.url);
    for (const file of readdirSync(base).filter(f => /\.m?js$/.test(f) && !f.endsWith(".test.mjs"))) {
      const code = readFileSync(new URL(file, base), "utf8");
      for (const { fileName } of preProcessFile(code, true, true).importedFiles) {
        if (dir === "native" && fileName.startsWith("node:")) continue;
        assert.ok(fileName.startsWith("./") && new URL(fileName, base).href.startsWith(base.href),
          `${dir}/${file} imports ${fileName}`);
      }
    }
  }
});

test("batch validates before dispatch, stops at first unknown result and never repeats",async()=>{
  const {batch} = await import("../src/index.ts");
  const fill = {op:"fill",tab:"t",session:"s",ref:"r1",value:"one"};
  const click = {...fill,op:"click"};
  const sent=[];
  const send = async cmd => { sent.push(cmd); if(sent.length===2) throw Error("lost"); return "verified"; };
  await assert.rejects(batch([click,fill],send),/final/);
  assert.equal(sent.length,0);
  await assert.rejects(batch([fill,fill,click],send),/1: verified.*2: not confirmed.*1 later/s);
  assert.deepEqual(sent,[fill,fill]);
});

test("read requires one target and never resolves URLs passed as handles", async () => {
  let tool;
  register({ on() {}, registerCommand() {}, registerTool: t => tool = t });
  const ctx = {sessionManager:{getSessionId:()=>"reader"}};
  const tab = "1-abcdef", value = "https://example.test/";
  for (const args of [{}, {tab,value}, {tab:value}, {tab,offset:1}, {tab,ref:"r1"}, {tab,active:true}]) {
    await assert.rejects(tool.execute("id", {op:"read", ...args}, undefined, undefined, ctx), /read needs|tab handle/);
  }
});

test("prose strips references and partial controls without exposing form values", () => {
  const snapshot = '123-abc\nGuide\n[r8] link Section\n[r10] text notes "draft"\nname\nA rule';
  assert.equal(prose(snapshot), "Guide\nSection\nname\nA rule");
  assert.doesNotMatch(prose(snapshot + "\n[r12] text private\n… more: see offset=20000"), /private/);
  assert.match(prose(snapshot, 3), /^Gui\nPartial/);
  const longBlock = "header\n" + "match ".repeat(3400) + "\n… more: see offset=20000";
  assert.match(prose(longBlock, 5), /^match\nPartial/);
  assert.doesNotMatch(prose("header\n[r4] link partial\n… more: see offset=20"), /partial/);
});

test("only explicitly staged single files can be sent to the page",async t=>{
  const {staged} = await import("../src/index.ts");
  const {mkdtempSync,symlinkSync,writeFileSync,rmSync}=await import("node:fs");
  const root=mkdtempSync("/tmp/pi-upload-");
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(root+"/file","abc");
  symlinkSync(root+"/file",root+"/link");
  assert.equal(staged("file",root),"YWJj");
  for(const name of ["link","../file",root+"/file",".secret"]) assert.throws(()=>staged(name,root));
});

test("lost single actions share the tab gate with batches, not their progress slots",async()=>{
  const {journal}=await import("../src/index.ts");
  const {MissingReply}=await import("../native/client.mjs");
  const record=journal();
  const cmd={op:"fill",session:"s",tab:"12-a",ref:"r1",value:"private"};
  const sent=Promise.withResolvers();
  const send=async()=>"ok";
  await record.run("12-a",[cmd],send,"12");
  const first=record.single("12",cmd,()=>sent.promise);
  const early=record.inspect("12");
  await assert.rejects(record.run("12-b",[cmd],send,"12"),/in progress/);
  const lost=assert.rejects(first,/uncertain/);
  sent.reject(new MissingReply(Error("disconnected")));
  await lost;
  early?.("stale");
  assert.equal(record.get("12-a"),"1: fill verified");
  for (const s of ["", "STOP: verify","response\nSTOP: verify","partial\n… more: see offset=7"])
    record.inspect("12")?.(s);
  assert.throws(()=>record.check("12"),/uncertain/);
  record.check("13");
  const stale=record.inspect("12");
  record.inspect("12")("full");
  await assert.rejects(record.single("12",cmd,async()=>null),/uncertain/);
  stale("earlier full");
  await assert.rejects(record.single("12",cmd,send),/uncertain/);
  record.inspect("12")("fresh");
  await assert.rejects(record.single("12",cmd,async()=>{throw Error("rejected");}),/rejected/);
  assert.equal(await record.single("12",cmd,send),"ok");
});

test("recovery requires consecutive slices on the same handle and rejects late responses",async()=>{
  const {journal}=await import("../src/index.ts");
  const {MissingReply}=await import("../native/client.mjs");
  const {createHash}=await import("node:crypto");
  const record=journal();
  const cmd={op:"click",session:"s",tab:"7-aa",ref:"r1"};
  await assert.rejects(record.single("7",cmd,async()=>{throw new MissingReply(Error("lost"));}));
  const see=(offset,tab=cmd.tab)=>({session:"s",op:"see",tab,offset,limit:2});
  const start=see(0);
  record.inspect("7",start)("ab\n… more: see offset=2");
  assert.equal(start.recoveryPrefix,"");
  for(const args of [see(2,"7-bb"),see(1),see(4)]) assert.equal(record.inspect("7",args),undefined);
  const late=record.inspect("7",see(2));
  record.inspect("7",see(0))("cd\n… more: see offset=2");
  late("previous end");
  assert.throws(()=>record.check("7"),/uncertain/);
  const next=see(2);
  record.inspect("7",next)("ef\n… more: see offset=4");
  const end=see(4);
  const finish=record.inspect("7",end);
  assert.equal(end.recoveryPrefix,createHash("sha256").update("cdef","utf16le").digest("hex"));
  finish("g");
  record.check("7");
});

test("lost automatic readback preserves the acknowledged click and still prevents replay",async()=>{
  const {journal}=await import("../src/index.ts");
  const {MissingReply}=await import("../native/client.mjs");
  const record=journal();
  const calls=[];
  const result=await record.single("7",{op:"click",session:"s",tab:"7-aa",ref:"r2"},async cmd=>{
    calls.push(cmd.op);
    if(cmd.op==="near")throw new MissingReply(Error("lost"));
    return "Sent";
  });
  assert.deepEqual(calls,["click","near"]);
  assert.match(result,/Sent.*do not repeat/s);
  assert.throws(()=>record.check("7"),/uncertain/);
});

test("progress retains only outcomes across interruption and stops on restriction", async () => {
  const {journal} = await import("../src/index.ts");
  const record = journal();
  const fill = {op:"fill",session:"a",tab:"t",ref:"r1",value:"private"};
  const plan = [fill,fill,{...fill,op:"click"}];
  let n = 0;
  await assert.rejects(record.run("a",plan,async () => {
    if (++n === 2) throw Error("lost private");
    return "ok";
  }));
  assert.match(record.get("a"),/1: fill verified.*2: fill unconfirmed.*3: click not sent/s);
  assert.doesNotMatch(record.get("a"),/private/);
  assert.throws(()=>record.get("b"));
  record.inspect("a")?.("partial\n… more: see offset=200");
  await assert.rejects(record.run("changed-handle",plan,async()=>{n++;return "ok";},"a"),/uncertain/);
  assert.equal(n,2);
  record.inspect("a")?.("STOP: restriction");
  assert.throws(()=>record.check("a"));
  record.inspect("a")?.("receipt visible");
  record.check("a");
  const report = await record.run("b",plan,async () => "verified\nSTOP: HTTP 429");
  assert.match(report,/2 later steps not sent/);
  assert.match(record.get("b"),/1: fill verified.*2: fill not sent/s);
  assert.throws(()=>record.check("b"),/uncertain/);
  await assert.rejects(record.run("c",plan,async()=>"STOP: access restricted"),/STOP:/);
  assert.match(record.get("c"),/1: fill unconfirmed.*2: fill not sent/s);
});

test("other sessions cannot evict active or unreconciled progress", async () => {
  const {journal} = await import("../src/index.ts");
  const record = journal();
  const fill = {op:"fill",session:"a",tab:"1-aa",ref:"r1",value:"private"};
  const lost = Promise.withResolvers();
  let calls = 0;
  const interrupted = record.run("original",[fill,fill,fill],async()=>
    ++calls === 1 ? "Field value verified." : lost.promise,"tab");
  const churn = async start => {
    for(let i=start;i<start+33;i++) await record.run(String(i),[{...fill,session:String(i)}],async()=>"Field value verified.");
  };
  await churn(0);
  assert.match(record.get("original"),/2: fill unconfirmed/);
  const active = assert.rejects(interrupted,/lost/);
  lost.reject(Error("lost"));
  await active;
  assert.match(record.get("original"),/1: fill verified.*2: fill unconfirmed.*3: fill not sent/s);
  await churn(33);
  assert.match(record.get("original"),/2: fill unconfirmed/);
  record.inspect("tab")?.("receipt");
  await churn(66);
  assert.throws(()=>record.get("original"),/No retained/);
});

test("a delayed read cannot reconcile a newer interruption, even on the same handle", async () => {
  const {journal} = await import("../src/index.ts");
  const record = journal();
  const fill = {op:"fill",session:"a",tab:"1-aa",ref:"r1",value:"private"};
  const early = record.inspect("tab");
  const lost = Promise.withResolvers();
  const interrupted = record.run("original",[fill],()=>lost.promise,"tab");
  const overlapping = record.inspect("tab");
  lost.reject(Error("lost"));
  await assert.rejects(interrupted,/lost/);
  early?.("old page");
  overlapping?.("old page");
  assert.throws(()=>record.check("tab"),/uncertain/);
  const delayed = record.inspect("tab");
  record.inspect("tab")("receipt");
  await assert.rejects(record.run("original",[fill],async()=>{ throw Error("lost"); },"tab"),/lost/);
  delayed("receipt");
  assert.throws(()=>record.check("tab"),/uncertain/);
});

test("a full progress journal rejects a new batch before sending instead of losing uncertain steps", async () => {
  const {journal} = await import("../src/index.ts");
  const record = journal();
  const fill = {op:"fill",session:"a",tab:"1-aa",ref:"r1",value:"private"};
  for (let i=0;i<32;i++) {
    await assert.rejects(record.run(String(i),[fill],async()=>{ throw Error("lost"); }),/lost/);
  }
  let sent = 0;
  const send = async()=>{ sent++; return "Field value verified."; };
  await assert.rejects(record.run("next",[fill],send),/full/);
  assert.equal(sent,0);
  assert.match(record.get("0"),/unconfirmed/);
  record.inspect("0")?.("complete");
  await record.run("next",[fill],send);
  assert.equal(sent,1);
  assert.throws(()=>record.get("0"),/No retained/);
  assert.match(record.get("1"),/unconfirmed/);
});

test("interrupted batches cannot exhaust another Pi session's progress slots", async () => {
  let tool;
  register({ on() {}, registerCommand() {}, registerTool: t => tool = t });
  const cancelled = AbortSignal.abort(Error("cancelled-by-test"));
  const run = (session, tab) => tool.execute("id", {
    op:"batch", tab, steps:[{op:"fill",ref:"r1",value:"private"}],
  }, cancelled, undefined, {sessionManager:{getSessionId:()=>session}});
  for (let n=1;n<=32;n++) await assert.rejects(run("a",n+"-aa"),/cancelled-by-test/);
  await assert.rejects(run("a","33-aa"),/full/);
  await assert.rejects(run("b","1-aa"),/cancelled-by-test/);
});

test("preview follows only acknowledged clicks or same-origin opens; read failure never replays",async()=>{
  const {observe}=await import("../src/index.ts");
  const click={op:"click",session:"s",tab:"34-aa",ref:"r3"};
  const open={op:"open",session:"s",value:"https://origin.test/path"};
  const run=async (cmd,first,second,expected)=>{
    const calls=[];
    const result=await observe(cmd,async next=>{
      calls.push(next);
      if(calls.length===1)return first;
      assert.equal(next.session,"s");
      if(second instanceof Error)throw second;
      return second;
    });
    assert.deepEqual(calls.map(c=>c.op),expected);
    return result;
  };
  assert.equal(await run(click,"Sent\nSTOP: 429","bad",["click"]),"Sent\nSTOP: 429");
  await run(click,"Route changed. Verify with see tab=34-bb","bad",["click"]);
  const {journal}=await import("../src/index.ts");
  const record=journal();
  const report=await record.run("s",[click],cmd=>run(cmd,"Sent",Error("stale"),["click","near"]));
  assert.match(report,/Sent.*do not repeat/s);
  assert.equal(record.get("s"),"1: click dispatched; business result unknown");
  assert.match(await run(click,"Sent","STOP: human",["click","near"]),/STOP:/);
  const readback=await run(click,"Trusted click observed; effect unknown. Verify with see.","Invoice pending",["click","near"]);
  assert.equal(readback,"Trusted click observed; effect unknown.\nInvoice pending");
  await run(open,"3-b https://login.test/","bad",["open"]);
  assert.match(await run(open,"3-b https://origin.test/path","Title",["open","see"]),/Title/);
  const selected = await observe({...open,limit:2100},async next=>{
    if(next.op==="open")return "3-b https://origin.test/path";
    return "limit=" + next.limit;
  });
  assert.match(selected,/limit=2100/);
  let count=0;
  await assert.rejects(observe(click,async()=>{count++;throw Error("lost");}),/lost/);
  assert.equal(count,1);
});
