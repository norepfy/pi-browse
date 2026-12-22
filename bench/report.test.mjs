import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("pair report counts idle and failed attempts without inventing a Lite arm", t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-pair-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, "trial.jsonl");
  function report(rows) {
    writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n"));
    return spawnSync(process.execPath, [join(import.meta.dirname,"report.mjs"),file], {encoding:"utf8"});
  }
  const rows = ["previous","browse"].flatMap(arm =>
    ["idle","resume","first","continuous"].map(phase => {
      const success = arm === "previous" || phase !== "continuous";
      return {arm, phase, iteration:1, prompt:"private " + phase, baseline:"pi-browser-use-lite@0.8.0",
        model:"bench", thinking:"low", codemode:"only", piVersion:"1", chrome:"test",
        tokens:300, rounds:1, calls:[{kind:"assistant",total:300}],
        complete:true, checks:{once:success}, success};
    }));
  const result = report(rows);
  assert.equal(result.status,0,result.stderr);
  assert.doesNotMatch(result.stdout,/private|pi-browser-use-lite/);
  assert.ok(result.stdout.includes("| 合计 | previous | 3 | 0 | 400 | 1.3 |"));
  assert.ok(result.stdout.includes("| 合计 | browse | 2 | 0 | 600 | 2 |"));
  const last = rows.at(-1);
  last.complete = false;
  assert.ok(report(rows).stdout.includes("| 合计 | browse | 2 | 1 | — | — |"));
  assert.notEqual(report(rows.slice(1)).status,0);
  last.prompt = "different";
  assert.notEqual(report(rows).status,0);
});
