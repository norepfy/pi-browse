import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { isAbsolute, join } from "node:path";
import { name, origin } from "./identity.mjs";
import { privateDir } from "./paths.mjs";

function userDataDir() {
  const env = process.env;
  if (env.PI_BROWSE_USER_DATA_DIR) return env.PI_BROWSE_USER_DATA_DIR;
  if (process.platform === "darwin") return join(homedir(), "Library/Application Support/Google/Chrome");
  if (process.platform !== "linux") throw Error("pi-browse supports Chrome on Linux and macOS");
  // A temporary HOME may still inherit the real desktop's XDG_CONFIG_HOME.
  const config = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME;
  const root = config?.startsWith(homedir() + "/") ? config : join(homedir(), ".config");
  return join(root, "google-chrome");
}

/**
 * @param {string} path
 * @param {string} contents
 * @param {number} mode
 */
function install(path, contents, mode) {
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, contents, { mode, flag: "wx" });
  renameSync(tmp, path);
}

if (process.env.PI_BROWSE_DIR && !process.env.PI_BROWSE_USER_DATA_DIR)
  throw Error("A custom PI_BROWSE_DIR requires an explicit PI_BROWSE_USER_DATA_DIR; refusing to change desktop Chrome.");
const profile = userDataDir();
if (!isAbsolute(profile)) throw Error("Chrome user data directory must be absolute");
const dir = privateDir(true);
const launcher = join(dir, "host");
const hosts = join(profile, "NativeMessagingHosts");
const manifest = join(hosts, name + ".json");
const extension = join(dir, "chrome");
const runtime = join(dir, "native");
const marker = join(dir, "installed.json");
const metadata = existsSync(marker) ? JSON.parse(readFileSync(marker,"utf8")) : {};
const mode = process.argv[2] ?? "--install";
if (!["--install","--prepare","--status","--reload","--uninstall"].includes(mode)) throw Error("Unknown install mode.");

const source = join(import.meta.dirname,"../chrome");
const files = readdirSync(source).filter(f=>/^[\w-]+\.js$/.test(f) || f==="manifest.json").sort();
const hash = createHash("sha256").update(extension);
for (const file of files) hash.update(file).update(readFileSync(join(source,file)));
const info = JSON.parse(readFileSync(join(source,"manifest.json"),"utf8"));
info.version_name = info.version + "-" + hash.digest("hex").slice(0,12);
const label = "Pi Browse " + info.version_name + " — " + extension;
const registered = existsSync(manifest) && JSON.parse(readFileSync(manifest,"utf8")).path === launcher;
/** @param {string} file */
const contents = file => file === "manifest.json" ? JSON.stringify(info,null,2) :
  readFileSync(join(source,file),"utf8");

if (mode === "--status" || mode === "--reload") {
  console.log("Expected:",label,"\nNative host:",registered ? manifest : "not registered");
  const {request} = await import("./client.mjs");
  const signal = AbortSignal.timeout(15_000);
  const status = () => request({op:"status",session:"installer"}, signal, false);
  let live = await status();
  if (mode === "--reload") {
    if (!registered || metadata.manifest !== manifest || metadata.version !== info.version_name ||
        !files.every(f => existsSync(join(extension,f)) && readFileSync(join(extension,f),"utf8") === contents(f)))
      throw Error("Deployment missing or changed. Run the installer before --reload.");
    if (live !== info.version_name) {
      // A reload can close the socket mid-reply. Send once, then only probe status.
      try {
        await request({op:"reload",session:"installer",from:live}, signal, false);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        if (/Unknown browse operation/.test(error.message))
          throw Error("Old extension: reload Pi Browse once in chrome://extensions.");
        if (!/disconnected|ECONNRESET|EPIPE/.test(error.message)) throw error;
      }
      while (live !== info.version_name && !signal.aborted) {
        await sleep(250);
        try { live = await status(); }
        catch (error) {
          if (signal.aborted) break;
          if (!(error instanceof Error) || !/not connected|disconnected|ECONNRESET|EPIPE|Reload in progress/.test(error.message))
            throw error;
        }
      }
      if (live !== info.version_name)
        throw Error("Reload unconfirmed. Check --status and chrome://extensions; no automatic retry.");
    }
  }
  if (!registered || live !== info.version_name)
    throw Error("Loaded version " + live + " differs. Run installer and --reload, or reload Pi Browse in chrome://extensions.");
  console.log("Connected; loaded version and deployment match.");
  process.exit(0);
}
const nativeFiles = ["host.mjs","paths.mjs","identity.mjs","frames.mjs"];
if (mode === "--uninstall") {
  if (!metadata.version || metadata.manifest !== manifest) throw Error("No matching managed installation.");
  if (registered) rmSync(manifest);
  for (const file of [launcher,marker,...nativeFiles.map(f=>join(runtime,f)),...files.map(f=>join(extension,f))]) rmSync(file,{force:true});
  console.log("Removed user-level registration and managed files. Remove Pi Browse in chrome://extensions. Staged files are preserved.");
  process.exit(0);
}
if (metadata.manifest && metadata.manifest !== manifest)
  throw Error("Different Chrome data directory already registered: " + metadata.manifest + ". Uninstall from that profile first.");
const installed = registered && existsSync(launcher) && metadata.version === info.version_name &&
  files.every(f=>existsSync(join(extension,f))) && nativeFiles.every(f=>existsSync(join(runtime,f)));
if (!installed || mode === "--install") {
  for (const folder of [hosts,extension,runtime,join(dir,"uploads")]) mkdirSync(folder,{recursive:true,mode:0o700});
  for (const f of nativeFiles) install(join(runtime,f),readFileSync(join(import.meta.dirname,f),"utf8"),0o600);
  for (const f of files) install(join(extension,f),contents(f),0o600);
  /** @param {string} value */
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  install(launcher, `#!/bin/sh
export PI_BROWSE_DIR=${quote(dir)}
exec ${quote(process.execPath)} ${quote(join(runtime, "host.mjs"))} "$@"
`, 0o700);
  install(manifest,JSON.stringify({name,description:"Pi Browse local bridge",path:launcher,type:"stdio",
    allowed_origins:[origin]},null,2)+"\n",0o600);
  install(marker,JSON.stringify({version:info.version_name,manifest,files}),0o600);
}
console.log(`${label}
Native Messaging ready: ${manifest}
For updates, keep Developer mode on and run this installer with --reload.
On first upgrade or if disconnected, enable or reload Pi Browse in chrome://extensions.
Only for migration, remove the old project copy first.
If missing: turn on Developer mode (top right), click Load unpacked and select:
${extension}
Confirm Pi Browse is enabled. In Pi ask: “List only Chrome tabs matching pi-browse-connection-check.” No matching tabs also confirms the connection. If still disconnected, check Chrome's extension Errors and that chrome://version → Profile Path is under ${profile}.`);
