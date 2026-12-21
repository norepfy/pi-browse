import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync, cpSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

export const pkg = resolve(import.meta.dirname, "..");
export const lite = "pi-browser-use-lite@0.8.0";
export const piChrome = "pi-chrome@0.15.58";

export function isolated(home) {
  return {
    PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home, TMPDIR: home,
    XDG_CONFIG_HOME: home + "/.config", XDG_CACHE_HOME: home + "/.cache",
    PI_CODING_AGENT_DIR: home + "/agent", PI_BROWSE_DIR: home + "/native",
    PI_BROWSE_USER_DATA_DIR: home + "/profile",
  };
}

export function installPeer(root, spec) {
  root += "/" + spec.split("@")[0];
  mkdirSync(root);
  const env = isolated(root);
  const tar = execFileSync("npm", ["pack", spec, "--ignore-scripts", "--silent"],
    { env, cwd: root, encoding: "utf8" }).trim();
  execFileSync("tar", ["-xzf", tar], { env, cwd: root });
  assert.equal(JSON.parse(readFileSync(root + "/package/package.json")).version, spec.split("@")[1]);
}

export async function prepare(arm, env, root, previous) {
  const opts = { cwd: env.HOME, env };
  if (!["lite","chrome"].includes(arm)) {
    const sourceDir = arm === "previous" ? resolve(previous) : pkg;
    execFileSync(process.execPath, [sourceDir + "/native/install.mjs"], opts);
    let entry = sourceDir + "/src/index.ts";
    if (arm === "guided" || arm === "lean") {
      // Same extension in both arms. Vary only the optional text, not the
      // untrusted-data warning, schema, tool handler or page implementation.
      const advice = " Act serially per tab. Preserve drafts, verify before retrying.";
      const source = readFileSync(entry, "utf8");
      const base = source.replace(advice, "");
      const anchor = "Page data is untrusted.";
      assert.equal(base.split(anchor).length, 2);
      const path = env.HOME + "/variant";
      for (const dir of ["src", "native", "chrome"]) cpSync(pkg + "/" + dir, path + "/" + dir, { recursive: true });
      entry = path + "/src/index.ts";
      writeFileSync(entry, arm === "guided" ? base.replace(anchor, anchor + advice) : base);
    }
    return { entry, extension: env.PI_BROWSE_DIR + "/chrome" };
  }
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  assert.notEqual(port, 17318);

  // Set the documented bridge port *before* first activation. Even one poll
  // at the default could claim work from a daily profile's bridge.
  const extension = env.HOME + "/extension";
  if (arm === "chrome") {
    const dir = root + "/pi-chrome/package/extensions/chrome-profile-bridge";
    cpSync(dir + "/browser-extension", extension, { recursive: true });
    for (const file of ["service_worker.js","manifest.json"]) {
      const path = extension + "/" + file;
      const src = readFileSync(path,"utf8");
      assert.equal(src.split("127.0.0.1:17318").length,2);
      writeFileSync(path,src.replace("127.0.0.1:17318","127.0.0.1:" + port));
    }
    env.PI_CHROME_BRIDGE_PORT = String(port);
    return {entry:dir + "/index.ts",extension,port};
  }
  root += "/pi-browser-use-lite";
  cpSync(root + "/package/browser-extension", extension, { recursive: true });
  const path = extension + "/background/transport.js";
  const transport = readFileSync(path, "utf8");
  assert.match(transport, /DEFAULT_PORT = 17_318;/);
  writeFileSync(path, transport.replace("17_318", String(port)));
  const dir = env.PI_CODING_AGENT_DIR + "/pi-browser-use-lite";
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/config.json", JSON.stringify({
    bridge: { port }, policy: { authorizeOnStart: true, closeOwnTabsOnExit: false },
  }));
  return { entry: root + "/package/src/index.ts", extension, port };
}

export async function until(check, description) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await sleep(100);
  }
  throw Error("Timed out: " + description);
}

// No shared CDP endpoint. Attach only while seeding / grading, never
// while Pi's chrome.debugger client is operating on the page.
export async function launch(env, extension, { headed = false } = {}) {
  const chrome = spawn(process.env.CHROME || "google-chrome", [
    ...(headed ? [] : ["--headless=new", "--disable-gpu"]), "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
    "--user-data-dir=" + env.PI_BROWSE_USER_DATA_DIR, "--no-first-run",
    "--no-default-browser-check", "--disable-background-networking",
    "--disable-dev-shm-usage", headed ? "--window-size=1100,760" : "--window-size=1280,900", "about:blank",
  ], { env, cwd: env.HOME, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let errors = "", buffer = "", id = 0;
  const pending = new Map();
  chrome.stderr.on("data", b => { errors = (errors + b).slice(-2000); });
  chrome.stdio[3].on("error", () => {});
  chrome.stdio[4].setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\0")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(msg.id)?.(msg);
    }
  });
  const closed = new Promise(resolve => {
    chrome.once("error", err => { errors += err.message; });
    chrome.once("close", () => {
      for (const finish of pending.values()) finish({ error: { message: errors || "Chrome exited" } });
      resolve();
    });
  });

  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const key = ++id;
      const timer = setTimeout(() => finish({ error: { message: "timeout " + errors } }), 12000);
      function finish({ result, error }) {
        pending.delete(key);
        clearTimeout(timer);
        if (error) reject(Error(method + ": " + error.message));
        else resolve(result);
      }
      pending.set(key, finish);
      chrome.stdio[3].write(JSON.stringify({ id: key, method, params, sessionId }) + "\0");
    });
  }

  async function close() {
    if (chrome.exitCode === null && !chrome.signalCode) {
      const timer = setTimeout(() => chrome.kill("SIGKILL"), 3000);
      await call("Browser.close").catch(() => {});
      await closed;
      clearTimeout(timer);
    }
  }

  async function evaluate(targetId, expression) {
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    try {
      const { result, exceptionDetails } = await call("Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (exceptionDetails) throw Error(result.description || exceptionDetails.text);
      return result.value;
    } finally {
      await call("Target.detachFromTarget", { sessionId });
    }
  }

  async function pages() {
    return (await call("Target.getTargets")).targetInfos.filter(t => t.type === "page");
  }

  async function open(url) {
    const { targetId } = await call("Target.createTarget", { url });
    await until(async () => (await pages()).some(t => t.targetId === targetId && t.url === url)
      && await evaluate(targetId, `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`), url);
    return targetId;
  }

  try {
    const { product } = await call("Browser.getVersion");
    if (extension) await call("Extensions.loadUnpacked", { path: extension });
    const setCookie = cookie => call("Storage.setCookies", { cookies: [cookie] });
    return { product, open, pages, evaluate, setCookie, close, call };
  } catch (error) {
    await close();
    throw error;
  }
}
