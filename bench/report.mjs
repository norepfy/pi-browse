// Only export aggregates and per-attempt costs, never site data, prompts or replies.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summarize } from "./metrics.mjs";

const rows = process.argv.slice(2).flatMap(path =>
  readFileSync(path, "utf8").trim().split("\n").map(JSON.parse));
assert.ok(rows.length, "Supply paired JSONL files");
const phases = ["idle", "resume", "first", "continuous"];
const race = rows.some(r=>r.arm === "chrome");
const pair = !race && rows.some(r=>r.arm === "previous");
const arms = race ? ["previous","browse","lite","chrome"] : pair ? ["previous","browse"] :
  rows.some(r=>r.arm === "browse") ? ["browse","lite"] : ["lean", "guided", "lite"];
const first = rows[0];
const seeds = [...new Set(rows.map(r => r.iteration))].sort((a, b) => a - b);
assert.equal(rows.length, seeds.length * phases.length * arms.length, "Incomplete or duplicate trials");
for (const r of rows) {
  // Older --arm pair runs recorded the unused Lite package as a placeholder.
  const reference = pair ? "previous" : r.arm === "chrome" ? "chrome" : "lite";
  assert.ok(r.baseline, "Missing baseline package");
  assert.equal(r.baseline, rows.find(other=>other.arm === reference)?.baseline,
    "Mixed or missing baseline package");
  for (const k of ["model", "thinking", "piVersion", "chrome", "codemode"]) {
    assert.equal(r[k], first[k], "Mixed " + k);
  }
  assert.ok(Array.isArray(r.calls) && r.checks && typeof r.checks === "object" && Object.keys(r.checks).length > 0,
    "Missing calls or objective checks");
  assert.equal(r.rounds, r.calls.filter(c => c.kind === "assistant").length);
  if (r.complete) assert.ok(r.calls.length && r.calls.every(c=>Number.isSafeInteger(c.total) && c.total>0));
  assert.equal(r.tokens, r.calls.reduce((sum, c) => sum + (Number.isFinite(c.total) ? c.total : 0), 0));
  assert.equal(r.success, !!r.complete && !r.failure && Object.values(r.checks).every(value => value === true));
}
for (const phase of phases) {
  for (const seed of seeds) {
    const group = rows.filter(r => r.iteration === seed && r.phase === phase);
    assert.deepEqual(group.map(r => r.arm).sort(), arms.toSorted(), "Unpaired trials");
    assert.ok(group.every(r => r.prompt === group[0].prompt), "Different prompts");
  }
}

const totals = arms.map(arm => {
  const all = rows.filter(r => r.arm === arm);
  const tasks = all.filter(r => r.phase !== "idle");
  return [arm, tasks.filter(r => r.success).length + "/" + tasks.length,
    all.every(r=>r.complete) ? all.reduce((s,r)=>s+r.tokens,0) : null,
    all.every(r=>r.rounds>0) ? all.reduce((s,r)=>s+r.rounds,0) : null];
});
function table(headers, data) {
  return [headers, headers.map(() => "---"), ...data]
    .map(cols => "| " + cols.map(v => v ?? "—").join(" | ") + " |").join("\n");
}
const stats = summarize(rows).sort((a, b) =>
  phases.indexOf(a.phase) - phases.indexOf(b.phase) || arms.indexOf(a.arm) - arms.indexOf(b.arm));

console.log(`# pi-browse 对照与指令消融

${first.model}（${first.thinking}），Pi ${first.piVersion}，codemode=${first.codemode}，
${first.chrome}，${pair ? "previous vs browse" : [...new Set(rows.map(r=>r.baseline))].join("、")}。[任务、取舍标准与计量口径](README.md)

成功数不计闲置；总消耗计入闲置、缓存、失败尝试和历史。样本有限，只比较这些任务。

${table(["条件", "浏览器任务成功", "总 tokens", "总往返"], totals)}

每成功一次的消耗 = 本阶段全部尝试的消耗 ÷ 成功数。最后各列为单次 tokens / 往返，× 表示未通过。

${table(["阶段", "条件", "成功", "tokens/成功", "往返/成功", ...seeds.map(s => "种子 " + s)],
  stats.map(s => [s.phase, s.arm, s.passed + "/" + s.attempts, s.tokensPerSuccess, s.roundsPerSuccess,
    ...seeds.map(i => {
      const r = rows.find(r => r.iteration === i && r.phase === s.phase && r.arm === s.arm);
      return (r.success ? "" : "× ") + (r.complete ? r.tokens : "—") + " / " + (r.rounds || "—");
    })]))}`);


if (pair) {
  const costs = [];
  for (const seed of [...seeds, null]) {
    const group = rows.filter(r=>seed === null || r.iteration === seed);
    // Include idle costs and all failures; only browser tasks count as successes.
    const combined = group.map(r=>({...r, phase:"all", success:r.phase !== "idle" && r.success}));
    for (const s of summarize(combined)) {
      costs.push([seed ?? "合计", s.arm, s.passed, s.incomplete, s.tokensPerSuccess,
        s.incomplete ? null : s.roundsPerSuccess]);
    }
  }
  console.log("\n" + table(["种子","条件","成功","不完整","tokens/成功","往返/成功"],costs));
}

if (race) {
  const costs = [];
  for (const [label, phases, before] of [
    ["全部任务", ["resume","first","continuous"],false],
    ["共同新开页", ["first","continuous"],false],
    ["共同新开页（退出前）", ["first","continuous"],true],
  ]) {
    const combined = rows.filter(r=>phases.includes(r.phase)).map(r=>{
      const success=before && r.phase==="continuous"
        ? r.complete && !r.failure && r.beforeExit && Object.keys(r.checks).every(k=>r.beforeExit[k]===true)
        : r.success;
      return {...r,phase:label,success};
    });
    for (const s of summarize(combined)) {
      const group=combined.filter(r=>r.arm===s.arm);
      costs.push([label,s.arm,s.passed+"/"+s.attempts,s.incomplete,
        group.reduce((sum,r)=>sum+r.tokens,0),group.reduce((sum,r)=>sum+r.rounds,0),
        s.tokensPerSuccess,s.incomplete ? null : s.roundsPerSuccess]);
    }
  }
  console.log("\n排除闲置，不排除失败；不完整组只列已计量下界，不推算单次成功成本。\n");
  console.log(table(["范围","条件","成功","不完整","已计 tokens","已计往返","tokens/成功","往返/成功"],costs));
}
