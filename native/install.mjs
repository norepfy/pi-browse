import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { isAbsolute, join } from "node:path";
import { name, origin } from "./identity.mjs";
import { isWindows, privateDir } from "./paths.mjs";

const regKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${name}`;

function queryRegistry() {
  const result = spawnSync("reg", ["query", regKey, "/ve"], { encoding: "utf8" });
  if (result.status !== 0 || !result.stdout) return "";
  const match = result.stdout.match(/REG_SZ\s+(.+)/);
  return match ? match[1].trim() : "";
}

function userDataDir() {
  const env = process.env;
  if (env.PI_BROWSE_USER_DATA_DIR) return env.PI_BROWSE_USER_DATA_DIR;
  if (process.platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Google", "Chrome", "User Data");
  if (process.platform === "darwin") return join(homedir(), "Library/Application Support/Google/Chrome");
  if (process.platform !== "linux") throw Error("pi-browse supports Chrome on Linux, macOS, and Windows");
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
const launcher = join(dir, isWindows ? "host.cmd" : "host");
const hosts = join(profile, "NativeMessagingHosts");
const manifest = join(hosts, name + ".json");
const extension = join(dir, "chrome");
const runtime = join(dir, "native");
const marker = join(dir, "installed.json");

const mode = process.argv[2] ?? "--install";
if (!["--sync","--install","--prepare","--status","--reload","--uninstall"].includes(mode)) throw Error("Unknown install mode.");

// One Chrome installation can be shared by multiple Pi processes.
if (mode === "--sync") {
  const lock = join(dir, "sync.lock");
  try { mkdirSync(lock); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") process.exit(75);
    throw error;
  }
  process.on("SIGTERM", () => process.exit(1));
  process.on("exit", () => rmdirSync(lock));
}
const metadata = existsSync(marker) ? JSON.parse(readFileSync(marker,"utf8")) : {};
const source = join(import.meta.dirname,"../chrome");
const files = readdirSync(source).filter(f=>/^[\w-]+\.js$/.test(f) || f==="manifest.json").sort();
const hash = createHash("sha256").update(extension);
for (const file of files) hash.update(file).update(readFileSync(join(source,file)));
const info = JSON.parse(readFileSync(join(source,"manifest.json"),"utf8"));
info.version_name = info.version + "-" + hash.digest("hex").slice(0,12);
const label = "Pi Browse " + info.version_name + " — " + extension;
const registeredManifest = existsSync(manifest) && JSON.parse(readFileSync(manifest,"utf8")).path === launcher;
const registered = isWindows
  ? registeredManifest && queryRegistry().toLowerCase() === manifest.toLowerCase()
  : registeredManifest;
/** @param {string} file */
const contents = file => file === "manifest.json" ? JSON.stringify(info,null,2) :
  readFileSync(join(source,file),"utf8");

const nativeFiles = ["host.mjs","paths.mjs","identity.mjs","frames.mjs"];
function deploy() {
  for (const folder of [hosts,extension,runtime,join(dir,"uploads")]) mkdirSync(folder,{recursive:true,mode:0o700});
  for (const f of nativeFiles) install(join(runtime,f),readFileSync(join(import.meta.dirname,f),"utf8"),0o600);
  for (const f of files) install(join(extension,f),contents(f),0o600);
  /** @param {string} value */
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  /** @param {string} value */
  const escapeCmd = value => {
    if (/["\r\n]/.test(value)) throw Error("Unsupported characters in Windows path: " + value);
    return value.replaceAll("%", "%%");
  };
  const launcherBody = isWindows
    ? `@echo off\r\nset "PI_BROWSE_DIR=${escapeCmd(dir)}"\r\n"${escapeCmd(process.execPath)}" "${escapeCmd(join(runtime, "host.mjs"))}" %*\r\n`
    : `#!/bin/sh\nexport PI_BROWSE_DIR=${quote(dir)}\nexec ${quote(process.execPath)} ${quote(join(runtime, "host.mjs"))} "$@"\n`;
  install(launcher, launcherBody, 0o700);
  install(manifest,JSON.stringify({name,description:"Pi Browse local bridge",path:launcher,type:"stdio",
    allowed_origins:[origin]},null,2)+"\n",0o600);
  if (isWindows) {
    execFileSync("reg", ["add", regKey, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"], { stdio: "pipe" });
  }
  install(marker,JSON.stringify({version:info.version_name,manifest,files,source}),0o600);
}

if (mode === "--status" || mode === "--reload" || mode === "--sync") {
  console.log("Expected:",label,"\nNative host:",registered ? manifest : "not registered");
  const {request} = await import("./client.mjs");
  const signal = AbortSignal.timeout(15_000);
  const status = () => request({op:"status",session:"installer"}, signal, false);
  let live = await status();
  if (mode === "--sync") {
    if (!registered || metadata.manifest !== manifest || typeof live !== "string" || !metadata.version)
      throw Error("No matching managed installation.");
    const release = metadata.version.split("-")[0];
    // Hashes identify builds, not their order. Only the deploying copy may
    // replace a different build of the same release.
    if ([release,live.split("-")[0]].some(v => v.localeCompare(info.version,"en",{numeric:true}) > 0) ||
        (release === info.version && metadata.version !== info.version_name && metadata.source && metadata.source !== source))
      process.exit(0);
    if (metadata.version !== info.version_name) {
      const current = JSON.parse(readFileSync(join(extension,"manifest.json"),"utf8"));
      for (const field of ["key","permissions","host_permissions","optional_permissions","optional_host_permissions"])
        if (JSON.stringify(current[field]) !== JSON.stringify(info[field])) throw Error("Review changed extension permissions before installing.");
      deploy();
      metadata.version = info.version_name;
    }
  }
  if (mode !== "--status") {
    if (!registered || metadata.manifest !== manifest || metadata.version !== info.version_name ||
        !files.every(f => existsSync(join(extension,f)) && readFileSync(join(extension,f),"utf8") === contents(f)))
      throw Error("Deployment missing or changed. Run the installer before --reload.");
    if (live !== info.version_name) {
      // A reload can close the socket mid-reply. Send once, then only probe status.
      try {
        await request({op:"reload",session:"installer",from:live}, signal, false);
      } catch (error) {
        if (mode === "--sync" && error instanceof Error && error.message === "Browser busy; reload refused.") process.exit(75);
        if (!(error instanceof Error) || !/disconnected|ECONNRESET|EPIPE/.test(error.message)) throw error;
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

if (mode === "--uninstall") {
  if (!metadata.version || metadata.manifest !== manifest) throw Error("No matching managed installation.");
  if (isWindows && queryRegistry().toLowerCase() === manifest.toLowerCase()) {
    spawnSync("reg", ["delete", regKey, "/f"], { stdio: "pipe" });
  }
  if (registeredManifest) rmSync(manifest);
  for (const file of [launcher,marker,...nativeFiles.map(f=>join(runtime,f)),...files.map(f=>join(extension,f))]) rmSync(file,{force:true});
  console.log("Removed user-level registration and managed files. Remove Pi Browse in chrome://extensions. Staged files are preserved.");
  process.exit(0);
}
if (metadata.manifest && metadata.manifest !== manifest)
  throw Error("Different Chrome data directory already registered: " + metadata.manifest + ". Uninstall from that profile first.");
// Offline tool calls may prepare a missing host, not replace a managed build.
// The connected session checks versions and permissions before upgrading.
const installed = registered && existsSync(launcher) && metadata.version &&
  metadata.files?.every(/** @param {string} f */ f=>existsSync(join(extension,f))) && nativeFiles.every(f=>existsSync(join(runtime,f)));
if (!installed || mode === "--install") {
  deploy();
}
console.log(`${installed && mode === "--prepare" ? "Pi Browse " + metadata.version + " — " + extension : label}
Native Messaging ready: ${isWindows ? `${manifest} (${regKey})` : manifest}
Open chrome://extensions and keep Developer mode on.
Click Load unpacked and select the folder below, or enable Pi Browse if already installed:
${extension}
After loading, run /pi-browse-setup in Pi to check the connection.
If still disconnected, check extension errors and that chrome://version → Profile Path is under ${profile}.`);
