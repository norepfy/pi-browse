import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { meter } from "./metrics.mjs";

// JSONL only splits on LF, not on Unicode line separators.
async function* events(stream) {
  let buffer = "";
  for await (const chunk of stream.setEncoding("utf8")) {
    buffer += chunk;
    let pos;
    while ((pos = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, pos);
      buffer = buffer.slice(pos + 1);
      if (line.trim()) yield JSON.parse(line);
    }
  }
  throw Error("Pi RPC closed");
}

export function startPi(env, entry, options) {
  const { model, thinking, codemode, auth, models, timeout, smoke } = options;
  const dir = env.PI_CODING_AGENT_DIR;
  mkdirSync(dir, { recursive: true });
  if (auth) copyFileSync(auth, dir + "/auth.json");
  if (models) copyFileSync(models, dir + "/models.json");
  const settings = {
    codemode: { mode: codemode, inlineBudget: 0 },
    cacheWarming: "off", compaction: { enabled: false }, retry: { provider: { maxRetries: 0 } },
  };
  writeFileSync(dir + "/settings.json", JSON.stringify(settings));
  const credentials = smoke ? {} : Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /(_API_KEY|_BASE_URL|_AUTH_TOKEN|_ACCESS_TOKEN|_PROXY)$/.test(key)));
  const pi = spawn("pi", [
    "--mode", "rpc", "--no-session", "--offline", "--no-approve",
    "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes",
    "--no-extensions", "-e", "builtin:codemode", "-e", entry,
    "--tools", "+codemode,-edit,-write,-bash", "--model", model, "--thinking", thinking,
  ], { cwd: env.HOME, env: { ...credentials, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  const closed = new Promise(resolve => pi.once("close", resolve));
  pi.stdin.on("error", () => {});
  const stream = events(pi.stdout);

  async function rpc(type, fields, onEvent) {
    let expired = false, forced;
    const timer = setTimeout(() => {
      expired = true;
      pi.stdin.write('{"type":"abort"}\n');
      forced = setTimeout(() => pi.kill("SIGKILL"), 5000);
    }, type === "prompt" ? timeout * 1000 : 30000);
    try {
      pi.stdin.write(JSON.stringify({ type, ...fields }) + "\n");
      for (;;) {
        const { value: e } = await stream.next();
        onEvent?.(e);
        if (e.type === "extension_error") throw Error(e.error);
        if (e.type === "response" && e.command === type) {
          if (!e.success) throw Error(e.error);
          if (type !== "prompt" || fields.message === "/chrome authorize 15m") return e.data;
          if (e.data?.disposition === "handled") throw Error("Prompt consumed");
        }
        if (e.type === "agent_settled") {
          if (expired || e.aborted) throw Error(expired ? "timeout" : "aborted");
          return;
        }
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(forced);
    }
  }

  async function ready() {
    const state = await rpc("get_state");
    if (env.PI_CHROME_BRIDGE_PORT) {
      const commands = await rpc("get_commands");
      if (!commands.commands.some(c => c.name === "chrome")) throw Error("pi-chrome missing");
      // Only the explicitly selected benchmark arm, its disposable profile
      // and random local bridge. Never respond to dialogs during a trial.
      if (!env.PI_BROWSE_USER_DATA_DIR.startsWith(env.HOME + "/") || env.PI_CHROME_BRIDGE_PORT === "17318")
        throw Error("Isolated pi-chrome profile required");
      let granted = false;
      await rpc("prompt", {message:"/chrome authorize 15m"}, e => {
        if (!granted && e.type === "extension_ui_request" && e.method === "confirm" &&
            e.title === "Authorize pi-chrome control?" && e.message.includes("15 minutes")) {
          granted = true;
          pi.stdin.write(JSON.stringify({type:"extension_ui_response",id:e.id,confirmed:true})+"\n");
        }
      });
      if (!granted) throw Error("pi-chrome grant not established");
    }
    const actual = state.model?.provider + "/" + state.model?.id;
    if (model !== actual) throw Error(`Expected ${model}, Pi selected ${actual}`);
    return { model, thinking: state.thinkingLevel, codemode };
  }

  async function prompt(message) {
    const usage = meter();
    let failure;
    try {
      await rpc("prompt", { message }, e => {
        usage.event(e);
        if (e.type === "message_end" && e.message.errorMessage) console.error(e.message.errorMessage);
      });
    } catch (err) {
      failure = err.message;
    }
    const result = usage.result();
    if (failure) result.complete = false;
    const last = result.calls.findLast(c => c.kind === "assistant");
    if (last?.stop !== "stop") failure ??= last?.stop || "no response";
    return { ...result, failure };
  }

  async function close() {
    pi.stdin.end();
    const timer = setTimeout(() => pi.kill("SIGKILL"), 5000);
    const code = await closed;
    clearTimeout(timer);
    if (code !== 0) console.error("Pi shutdown:", code);
    return code;
  }
  return { ready, prompt, close };
}
