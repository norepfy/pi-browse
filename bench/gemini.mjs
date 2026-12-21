import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { request } from "../native/client.mjs";
import { isolated, launch, prepare, until } from "./chrome.mjs";

if (process.argv.length !== 3 || process.argv[2] !== "--live") {
  console.error("node bench/gemini.mjs --live   # sends one test prompt to Gemini");
  process.exit(2);
}

const url = "https://gemini.google.com/app";
const session = randomUUID();
const call = (op, args) => request({ ...args, op, session });

async function smoke() {
  const nonce = randomBytes(6).toString("hex");
  const prompt = "Reply only with these two strings joined without spaces: " +
    nonce.slice(0, 6) + " and " + nonce.slice(6);
  const opened = await call("open", { value: url, active: true }).catch(error => {
    const created = /^Created tab (\d+), page not ready/.exec(error.message);
    if (!created) throw error;
    return created[1];
  });
  const id = opened.split("-")[0];

  // Navigation invalidates handles. Rebind only the tab we created, never replay writes.
  async function observe(stage, path, check, timeout = 30000) {
    const end = Date.now() + timeout;
    do {
      const line = (await call("tabs")).split("\n").find(s => s.startsWith(id + "-"));
      if (line && path.test(line.split(" ").at(-1))) {
        const tab = line.split(" ")[0];
        const view = await call("see", { tab, limit: 20000 }).catch(error => {
          if (!/Tab\/document changed|Page URL changed/.test(error.message)) throw error;
        });
        const ref = view && check(view);
        if (ref) return { tab, ref };
      }
      await sleep(500);
    } while (Date.now() < end);
    throw Error("Timed out waiting for Gemini " + stage);
  }

  const fresh = /^https:\/\/gemini\.google\.com\/app(?:[?#].*)?$/;
  function editor(view, expected) {
    const field = /^\[(r\d+)\] textbox Enter a prompt for Gemini (".*")$/m.exec(view);
    if (field && JSON.parse(field[2]).trim() === expected) return field[1];
  }
  const input = await observe("empty prompt", fresh, view => editor(view, ""));
  await call("fill", { ...input, value: prompt });
  const send = await observe("filled prompt and Send", fresh, view =>
    editor(view, prompt) && /^\[(r\d+)\] button Send message$/m.exec(view)?.[1]);
  // A navigation may invalidate the handle before click returns. Only the
  // completed, nonce-matching reply counts as success, even in that case.
  await call("click", send).catch(error => {
    console.warn("Checking reply without resending:", error.message);
  });
  await observe("completed reply", /^https:\/\/gemini\.google\.com\/app\/[\w-]+(?:[?#].*)?$/, view => {
    const reply = /^# Gemini said\n([\s\S]*?)^\[r\d+\] button Copy\b/m.exec(view);
    return reply?.[1].split("\n").includes(nonce);
  }, 90000);
  console.log("Gemini smoke OK: verified reply", nonce);
}

const env = isolated(mkdtempSync("/tmp/pib-gemini-"));
process.env.PI_BROWSE_DIR = env.PI_BROWSE_DIR;
try {
  const { extension } = await prepare("browse", env, env.HOME);
  const browser = await launch(env, extension);
  try {
    await until(() => readdirSync(env.PI_BROWSE_DIR).some(f => f.endsWith(".sock")), "native socket");
    await smoke();
  } finally {
    await browser.close();
  }
} finally {
  rmSync(env.HOME, { recursive: true, force: true, maxRetries: 3 });
}
