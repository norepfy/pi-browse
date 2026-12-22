import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isolated, installPeer, launch, lite, piChrome, prepare, until } from "./chrome.mjs";
import { fixture } from "./fixture.mjs";
import { summarize } from "./metrics.mjs";
import { startPi } from "./pi.mjs";
import { stub } from "./smoke.mjs";

const suites = { idle: ["idle"], resume: ["resume"], work: ["first", "continuous"] };
const { positionals, values: args } = parseArgs({
  allowPositionals: true, options: Object.fromEntries(
    ["arm", "suite", "model", "thinking", "codemode", "repeat", "out", "models", "auth", "timeout", "start", "previous"]
      .map(k => [k, { type: "string" }])),
});
const smoke = positionals[0] === "smoke";
if (positionals.length !== 1 || (!smoke && positionals[0] !== "run")) {
  console.error("node run.mjs smoke | run --model provider/id --out NEW.jsonl [--arm lite|chrome|browse|ablate|pair|race] [--suite idle|resume|work]");
  process.exit(2);
}
const groups = new Map([
  ["race", ["lite","chrome","previous","browse"]],
  ["pair", ["previous","browse"]],
  ["ablate", ["lite","guided","lean"]],
]);
const arms = groups.get(args.arm) ?? (args.arm ? [args.arm] : ["lite","browse"]);
const start = Number(args.start ?? 1);
assert.ok(Number.isSafeInteger(start) && start > 0);
const repeat = Number(args.repeat ?? 1);
const options = {
  ...args, codemode: args.codemode ?? "only", timeout: Number(args.timeout ?? 300),
  thinking: args.thinking ?? "low", smoke,
};
assert.ok(arms.every(a => ["lite", "chrome", "previous", "browse", "lean", "guided"].includes(a)));
if (arms.includes("previous")) assert.ok(args.previous, "--previous /absolute/path/to/old/packages/pi-browse");
assert.ok(!args.suite || Object.hasOwn(suites, args.suite));
assert.ok(["on", "only"].includes(options.codemode));
assert.ok(Number.isSafeInteger(repeat) && repeat > 0);
assert.ok(Number.isSafeInteger(options.timeout) && options.timeout > 0 && options.timeout <= 86400);
if (smoke) {
  assert.ok(!args.auth && !args.models && !args.model && !args.out && !args.suite);
  Object.assign(options, { model: "bench/local", thinking: "off", timeout: 45 });
} else {
  assert.ok(args.model?.includes("/") && args.out, "Supply --model provider/id --out NEW.jsonl");
  writeFileSync(args.out, "", { flag: "wx", mode: 0o600 });
}

const root = mkdtempSync("/tmp/pib-");
const rows = [];
let piVersion;
async function trial(arm, site, suite, iteration) {
  const env = isolated(mkdtempSync(root + "/case-"));
  const { entry, extension, port } = await prepare(arm, env, root, args.previous);
  accessSync(entry);
  const browser = await launch(env, extension);
  let pi, local;
  try {
    await site.seed(browser);
    if (smoke) local = await stub(env.HOME, arm, site.url);
    pi = startPi(env, entry, { ...options, models: local?.models ?? options.models });
    const config = await pi.ready();
    if (port) await until(async () => {
      const res = await fetch("http://127.0.0.1:" + port + "/status").catch(() => null);
      return res?.ok && (await res.json()).connected;
    }, arm + " bridge");
    else await until(() => readdirSync(env.PI_BROWSE_DIR).some(f => f.endsWith(".sock")), "native socket");
    if (smoke) {
      const result = await pi.prompt(site.prompts.first);
      assert.equal(result.failure, undefined);
      assert.equal(result.rounds, 2);
      assert.equal(result.tokens, 224);
      assert.equal(result.tools[0]?.name, "codemode");
      assert.equal(result.tools[0].error, false);
      await until(async () => {
        const tab = (await browser.pages()).find(t => t.url === site.url + "/desk");
        return tab && await browser.evaluate(tab.targetId, 'document.querySelectorAll("article").length === 160');
      }, "authenticated desk");
      console.log(arm, browser.product, "Pi", piVersion, "smoke OK (local stub, not a score)");
      return;
    }

    let target, failure;
    for (const phase of suites[suite]) {
      console.error(`#${iteration} ${arm} ${phase} …`);
      const prompt = site.prompts[phase];
      const result = failure
        ? { failure: "blocked by " + failure, answer: "", tokens: 0, rounds: 0, complete: false, calls: [] }
        : await pi.prompt(prompt);
      failure = result.failure;
      const last = phase === suites[suite].at(-1);
      // Keep both scores: some bridges close automation tabs on shutdown.
      // The original post-exit rubric remains the primary result.
      const beforeExit = last && phase === "continuous"
        ? (await site.check(browser, phase, result.answer, target)) : undefined;
      if (beforeExit) beforeExit.checks.sameTab = !!target && target === beforeExit.workTarget;
      if (last) {
        if (await pi.close() !== 0) result.failure ??= "Pi shutdown";
        pi = null;
      }
      const { checks, writes, workTarget } = await site.check(browser, phase, result.answer, target);
      if (phase === "continuous") checks.sameTab = !!target && workTarget === target;
      target = workTarget;
      if (phase === "idle") checks.noTools = result.tools?.length === 0;
      const row = {
        iteration, arm, suite, phase, piVersion, chrome: browser.product, baseline: args.arm === "pair" ? "previous" : arm === "chrome" ? piChrome : lite,
        ...config, prompt, ...result, checks, writes, beforeExit:beforeExit?.checks,
        success: !!result.complete && !result.failure && Object.keys(checks).length > 0
          && Object.values(checks).every(value => value === true),
      };
      rows.push(row);
      appendFileSync(args.out, JSON.stringify(row) + "\n");
      console.error(row.success ? "OK" : row.failure || checks, row.rounds, "rounds", row.tokens, "tokens");
    }
  } finally {
    if (pi) await pi.close();
    local?.close();
    await browser.close();
    rmSync(env.HOME, { recursive: true, force: true, maxRetries: 3 });
  }
}

try {
  piVersion = execFileSync("pi", ["--version"], { env: isolated(root), cwd: root, encoding: "utf8" }).trim();
  if (arms.includes("lite")) installPeer(root, lite);
  if (arms.includes("chrome")) installPeer(root, piChrome);
  for (let i = start; i < start + repeat; i++) {
    const shift = (i - 1) % arms.length;
    const order = arms.slice(shift).concat(arms.slice(0, shift));
    for (const suite of smoke ? ["smoke"] : args.suite ? [args.suite] : Object.keys(suites)) {
      const site = await fixture(i);
      try {
        for (const arm of order) await trial(arm, site, suite, i);
      } finally {
        site.close();
      }
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  if (rows.length) console.table(summarize(rows));
}
