import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { execFile, spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { frame, frames, isObject, replyLimit, requestLimit, timeout } from "./frames.mjs";
import { isWindows, pipeName, pipePattern, privateDir } from "./paths.mjs";

/** @import { Socket } from "node:net" */

const installer = fileURLToPath(new URL("./install.mjs", import.meta.url));

/** @returns {Promise<"done" | "busy" | "failed">} */
export function syncExtension() {
  return new Promise(resolve => {
    execFile(process.execPath, [installer, "--sync"], {timeout: 20000}, error =>
      resolve(!error ? "done" : error.code === 75 ? "busy" : "failed"));
  });
}

export class SetupRequired extends Error {}

// Distinguish lost replies after dispatch from local failures and explicit
// host rejections, without guessing from OS- or browser-specific messages.
export class MissingReply extends Error {
  /** @param {unknown} cause */
  constructor(cause) {
    super(cause instanceof Error ? cause.message : "Chrome reply lost", {cause});
    if (cause instanceof Error) this.name = cause.name;
  }
}

// Each Chrome host publishes a unique socket. Never choose between profiles,
// and never send anything until discovery is complete.
/** @param {AbortSignal} signal */
async function findHost(signal) {
  /** @type {Socket | undefined} */
  let host;
  try {
    const dir = privateDir();
    for (const file of readdirSync(dir)) {
      const pattern = isWindows ? /^[a-f0-9]{12}\.pipe$/ : /^[a-f0-9]{12}\.sock$/;
      if (!pattern.test(file)) continue;
      const path = join(dir, file);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      let endpoint = path;
      if (isWindows) {
        if (!stat.isFile()) throw Error("Unsafe pi-browse endpoint: " + path);
        try { endpoint = readFileSync(path, "utf8"); }
        catch (error) {
          // A retiring host can remove just this marker after lstat.
          if (isObject(error) && error.code === "ENOENT") continue;
          throw error;
        }
        if (!pipePattern.test(endpoint) || endpoint !== pipeName(dir, file.slice(0, -5))) {
          throw Error("Unsafe pi-browse endpoint: " + path);
        }
      } else if (!stat.isSocket() || stat.uid !== process.getuid?.() || stat.mode & 0o077) {
        throw Error("Unsafe pi-browse socket: " + path);
      }
      const socket = createConnection({ path: endpoint, signal });
      // A candidate can disconnect while we're still checking other hosts.
      socket.on("error", () => {});
      try {
        await once(socket, "connect");
      } catch (error) {
        socket.destroy();
        if (!isObject(error)) throw error;
        if (error.code === "ENOENT") {
          if (isWindows) rmSync(path, { force: true });
          continue;
        }
        if (error.code !== "ECONNREFUSED") throw error;
        // Published only after listen(), never reused, even after SIGKILL.
        rmSync(path, { force: true });
        continue;
      }
      if (host) {
        socket.destroy();
        throw Object.assign(Error("Multiple pi-browse profiles connected; enable the extension in just one"), {code:"profiles"});
      }
      host = socket;
    }
    return host;
  } catch (error) {
    host?.destroy();
    if (isObject(error) && error.code === "ENOENT") return;
    throw error;
  }
}

/**
 * @param {unknown} payload JSON value
 * @param {AbortSignal} [signal]
 * @returns {Promise<unknown>}
 */
export async function request(payload, signal, prepare = true) {
  signal?.throwIfAborted();
  const deadline = Date.now() + timeout;
  const timer = AbortSignal.timeout(timeout);
  const stop = signal ? AbortSignal.any([signal, timer]) : timer;
  const data = frame({ payload, deadline }, requestLimit - 64);
  /** @type {Socket | undefined} */
  let socket;
  let awaitingReply = false;
  try {
    socket = await findHost(stop);
    stop.throwIfAborted();
    if (!socket) {
      if (!prepare || (process.env.PI_BROWSE_DIR && !process.env.PI_BROWSE_USER_DATA_DIR))
        throw Object.assign(Error("Chrome not connected; check the configured Chrome user data directory and enable Pi Browse."), {code:"offline"});
      // Prepare the user-level host registration once the tool is first used.
      // No browser UI can be automated here; report the exact remaining step.
      const prepared = spawnSync(process.execPath, [installer, "--prepare"], { encoding: "utf8", timeout: 15_000 });
      const output = prepared.stdout?.trim();
      const detail = prepared.error?.message || prepared.stderr?.trim();
      if (prepared.status !== 0) throw Error(`Chrome not connected; setup failed${detail ? `: ${detail}` : ""}`);
      throw new SetupRequired(`Chrome not connected.\n${output}`);
    }
    socket.write(data);
    awaitingReply = true;
    for await (const reply of frames(socket, replyLimit)) {
      stop.throwIfAborted();
      if (isObject(reply)) {
        if (typeof reply.error === "string") {
          awaitingReply = false;
          const error = Error(reply.error);
          if (typeof reply.code === "string") Object.assign(error, {code:reply.code});
          throw error;
        }
        if (Object.hasOwn(reply, "value")) return reply.value;
      }
      throw Error("Invalid Chrome reply");
    }
    throw Error("Chrome disconnected; check the page before repeating the action");
  } catch (error) {
    const reason = timer.aborted ? Error("Chrome request timed out; check the page before repeating the action")
      : signal?.aborted ? signal.reason : error;
    throw awaitingReply ? new MissingReply(reason) : reason;
  } finally {
    socket?.destroy();
  }
}
