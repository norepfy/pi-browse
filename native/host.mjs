import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { frame, frames, isObject, replyLimit, requestLimit, timeout } from "./frames.mjs";
import { origin } from "./identity.mjs";
import { isWindows, pipeName, privateDir, uploadName } from "./paths.mjs";

/** @import { Socket } from "node:net" */

if (process.argv[2] !== origin) throw Error("Unexpected Chrome extension origin");
if (!isWindows) process.umask(0o077);

/** @type {Map<number, Socket>} */
const pending = new Map();
let sequence = 0;

// Chrome reads a selected file lazily. Give it a private, bounded snapshot
// of the bytes staged by Pi, never an absolute path supplied by a client.
/** @type {Set<string>} */
const copies = new Set();
/** @param {string} dir */
function discard(dir) {
  rmSync(dir,{recursive:true,force:true});
  copies.delete(dir);
}
process.on("exit",()=>{ for (const dir of copies) discard(dir); });
/** @param {unknown} value @param {unknown} data */
function snapshot(value,data) {
  if (typeof value !== "string" || !uploadName(value) ||
      typeof data !== "string" || copies.size >= 32) return;
  const bytes = Buffer.from(data,"base64");
  if (bytes.toString("base64") !== data || bytes.length > 700*1024) return;
  const dir = mkdtempSync(join(privateDir(),".upload-"));
  copies.add(dir);
  setTimeout(()=>discard(dir),600_000).unref();
  const path = join(dir,value);
  writeFileSync(path,bytes,{flag:"wx",mode:0o600});
  return path;
}

/** @param {Socket} socket */
async function serve(socket) {
  const id = ++sequence;
  const expires = Date.now() + timeout;
  let timer = setTimeout(() => socket.destroy(), timeout);
  let grants = false;
  socket.on("close", () => {
    clearTimeout(timer);
    if (pending.delete(id) && grants) process.stdout.write(frame({ cancel: id }, requestLimit));
  });
  try {
    for await (const message of frames(socket, requestLimit)) {
      if (socket.destroyed || socket.writableEnded || pending.has(id) ||
          !isObject(message) || !Object.hasOwn(message, "payload") ||
          typeof message.deadline !== "number" || !Number.isSafeInteger(message.deadline) ||
          message.deadline <= Date.now()) {
        throw Error("Invalid or expired request");
      }
      if (process.stdout.writableLength > 64 * requestLimit) {
        socket.end(frame({ error: "Chrome busy; action not sent" }, replyLimit));
        return;
      }
      const cmd = message.payload;
      if (isObject(cmd) && cmd.op === "upload" && cmd.trusted === true) {
        const path = snapshot(cmd.value,cmd.file);
        if (!path) {
          socket.end(frame({error:"Invalid staged upload or private snapshot limit reached."},replyLimit));
          return;
        }
        cmd.file = path;
      }
      const data = frame({ id, payload: cmd, deadline: message.deadline }, requestLimit);
      grants = isObject(cmd) && cmd.op === "platformCredits";
      if (grants && message.deadline < expires) {
        clearTimeout(timer);
        timer = setTimeout(() => socket.destroy(), message.deadline - Date.now());
      }
      pending.set(id, socket);
      process.stdout.write(data);
    }
  } catch {
    socket.destroy();
  }
}

// Only advertise a listening endpoint. Unique names avoid clobbering a live
// host when two Chrome profiles start or a service worker restarts.
const dir = privateDir();
const id = randomBytes(6).toString("hex");
const path = join(dir, id);
const marker = isWindows ? path + ".pipe" : path + ".sock";
const endpoint = isWindows ? pipeName(dir, id) : path;
const server = createServer(serve);
server.maxConnections = 64;
server.listen(endpoint);
await once(server, "listening");
if (isWindows) {
  writeFileSync(path, endpoint, { flag: "wx", mode: 0o600 });
} else {
  chmodSync(path, 0o600);
}
renameSync(path, marker);
process.on("exit", () => rmSync(marker, { force: true }));
for (const event of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(event, () => process.exit(0));
process.stdout.on("error", () => process.exit(1));
process.stdout.write(frame({ ready: true }, requestLimit));

for await (const reply of frames(process.stdin, replyLimit)) {
  if (!isObject(reply) || typeof reply.id !== "number") continue;
  const socket = pending.get(reply.id);
  if (!socket || socket.destroyed || socket.writableEnded) continue;
  pending.delete(reply.id);
  socket.end(frame(reply, replyLimit));
}
// EOF means the Chrome port is gone. Drop every outstanding local request.
process.exit(0);
