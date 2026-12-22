// Public, read-only live comparison. Neither extension is installed in daily Chrome.
import { isDeepStrictEqual } from "node:util";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isolated, launch, prepare, until } from "./chrome.mjs";
import { startPi } from "./pi.mjs";

const [, , flag, previous] = process.argv;
if (flag !== "--live" || !previous || process.argv.length !== 4) {
  console.error("node bench/docs.mjs --live /path/to/previous/packages/pi-browse");
  process.exit(2);
}

const url = "https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging?hl=zh-cn";
const task = "只读已打开的 Chrome for Developers《原生消息传递》中文版，不导航，不读其他文件。依据页面核实主机→Chrome 和 Chrome→主机的单条消息大小上限（保留页面单位），以及 Windows 注册表的两个查询位数按先后顺序分别是多少。只按上限|上限|位数|位数输出，位数写阿拉伯数字。";
const config = { model:"opencode/deepseek-v4.1-flash", thinking:"low", codemode:"only", timeout:120 };

// Wrap execute, not the schema: no additional model hints or write-capable calls.
function readOnly(register, pi) {
  register({ on() {}, registerCommand() {}, registerTool(tool) {
    pi.registerTool({ ...tool, execute(id, args, ...rest) {
      if (!["tabs","see","read","rows","diff"].includes(args.op)) throw Error("Read only");
      return tool.execute(id, args, ...rest);
    } });
  } });
}

async function trial(arm) {
  const env = isolated(mkdtempSync("/tmp/pib-doc-"));
  let browser, pi;
  try {
    const { entry, extension } = await prepare(arm, env, null, resolve(previous));
    const guard = env.HOME + "/only.ts";
    writeFileSync(guard, `import browse from ${JSON.stringify(entry)};
      export default pi => (${readOnly})(browse, pi);`);
    browser = await launch(env, extension);
    await until(() => readdirSync(env.PI_BROWSE_DIR).some(f => f.endsWith(".sock")), "bridge");
    const id = await browser.open(url);
    const check = () => browser.evaluate(id, `[performance.getEntriesByType("navigation")[0].responseStatus,
      location.href, document.body.innerText.includes("1 MB"), document.body.innerText.includes("64 MiB"),
      document.body.innerText.includes("先查询 32 位注册表"), performance.timeOrigin]`);
    const before = await check();
    if (before[0] !== 200 || before[1] !== url || !before.slice(2,5).every(Boolean))
      throw Error("Public document changed or restricted; stopped.");
    pi = startPi(env, guard, config);
    const model = await pi.ready();
    const r = await pi.prompt(task);
    const exit = await pi.close();
    pi = undefined;
    const intact = isDeepStrictEqual(before, await check());
    const success = intact && exit === 0 && r.complete && !r.failure && r.tools.length > 0 &&
      /^1MB\|64MiB\|32\|64$/.test(r.answer.replace(/\s/g, ""));
    console.log(JSON.stringify({ arm, ...model, chrome:browser.product, success, intact, complete:r.complete,
      tokens:r.complete ? r.tokens : null, metered:r.tokens, rounds:r.rounds, retries:r.retries }));
    return intact && r.complete && !/验证|受限|限制访问|429|STOP:/.test(r.answer);
  } finally {
    try { await pi?.close(); } finally {
      try { await browser?.close(); } finally {
        rmSync(env.HOME, { recursive:true, force:true, maxRetries:4 });
      }
    }
  }
}

for (const arm of ["browse","previous","previous","browse"]) {
  if (!await trial(arm)) break;
}
