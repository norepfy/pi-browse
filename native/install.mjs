import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { isAbsolute, join } from "node:path";
import { name, origin } from "./identity.mjs";
import { isWindows, privateDir } from "./paths.mjs";

const regKey = `Software\\Google\\Chrome\\NativeMessagingHosts\\${name}`;
// HKCU is shared by all Chrome profiles. Compare Unicode strings in Windows,
// not localized reg.exe output. Recheck ownership in the mutating operation.
/** @param {"query"|"add"|"remove"} action */
function registry(action) {
  const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const script = `
    $ErrorActionPreference = 'Stop'
    $root = [Microsoft.Win32.Registry]::CurrentUser
    $path = '${regKey}'
    $action = $env:PI_REG_ACTION
    $key = $root.OpenSubKey($path, ($action -ne 'query'))
    if ($action -eq 'add' -and !$key) { $key = $root.CreateSubKey($path) }
    if (!$key -or $key.GetValueNames() -notcontains '') {
      if ($action -ne 'add') { return 'missing' }
      $key.SetValue('', $env:PI_REG_MANIFEST, 'String')
    }
    if ($key.GetValueKind('') -ne 'String' -or
        ![string]::Equals($key.GetValue(''), $env:PI_REG_MANIFEST, 'OrdinalIgnoreCase')) { return 'conflict' }
    if ($action -eq 'remove') { $key.DeleteValue('') }
    return 'owned'
  `;
  const result = execFileSync(shell, ["-NoProfile","-NonInteractive","-Command",script], {
    env: {...process.env, PI_REG_ACTION:action, PI_REG_MANIFEST:manifest},
    encoding:"utf8", windowsHide:true, timeout:10_000,
  }).trim();
  if (!["missing","conflict","owned"].includes(result)) throw Error("Unexpected Windows registry response.");
  return result;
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

// Publish a nonempty directory atomically. Reapers can only remove the
// observed owner's unique file; rmdir cannot evict a replacement owner.
function lockSync() {
  const lock = join(dir, "sync.lock");
  const token = process.pid + "-" + randomUUID();
  const tmp = join(dir, ".sync-" + token);
  try {
    const stat = lstatSync(lock, {throwIfNoEntry:false});
    if (stat) {
      if (!stat.isDirectory()) throw Error("Unsafe sync.lock");
      const entries = readdirSync(lock);
      if (entries.length) {
        const owner = entries[0];
        const pid = /^(\d+)-[a-f0-9-]{36}$/.exec(owner);
        if (entries.length !== 1 || !pid) throw Error("Unknown sync.lock owner");
        try { process.kill(Number(pid[1]), 0); process.exit(75); }
        catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) process.exit(75);
        }
        rmSync(join(lock,owner));
      }
      rmdirSync(lock);
    }
    mkdirSync(tmp);
    try {
      writeFileSync(join(tmp,token), "");
      renameSync(tmp, lock);
    } finally { rmSync(tmp, {recursive:true,force:true}); }
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || existsSync(lock) &&
        ["ENOTEMPTY","EEXIST","EPERM","EACCES"].includes(String(error.code)))) process.exit(75);
    throw error;
  }
  process.on("SIGTERM", () => process.exit(1));
  process.on("exit", () => {
    rmSync(join(lock,token));
    try { rmdirSync(lock); }
    catch (error) {
      // A successor may already have removed the empty directory or taken ownership.
      if (!(error instanceof Error && "code" in error && ["ENOENT","ENOTEMPTY","EEXIST"].includes(String(error.code)))) throw error;
    }
  });
}
if (mode === "--sync") lockSync();
const metadata = existsSync(marker) ? JSON.parse(readFileSync(marker,"utf8")) : {};
const source = join(import.meta.dirname,"../chrome");
const files = readdirSync(source).filter(f=>/^[\w-]+\.js$/.test(f) || f==="manifest.json").sort();
// Publish the entry point last: the new host imports helpers absent in older builds.
const nativeFiles = ["paths.mjs","identity.mjs","frames.mjs","host.mjs"];
const native = nativeFiles.map(file => ({
  file, path:join(runtime,file), contents:readFileSync(join(import.meta.dirname,file),"utf8"),
}));
/** @param {string} value */
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function windowsLauncher() {
  if (/["\r\n]/.test(process.execPath)) throw Error("Unsupported Windows executable path");
  // %~dp0 expands to the launcher's Unicode directory, independent of the
  // batch file code page. Only Node's absolute path needs to be embedded.
  return "@echo off\r\nsetlocal DisableDelayedExpansion\r\n" +
    (/[^\x00-\x7f]/.test(process.execPath) ? "chcp 65001 >nul || exit /b 1\r\n" : "") +
    'set "PI_BROWSE_DIR=%~dp0"\r\n' +
    `"${process.execPath.replaceAll("%", "%%")}" "%~dp0native\\host.mjs" %*\r\n`;
}
const launcherBody = isWindows ? windowsLauncher() :
  `#!/bin/sh\nexport PI_BROWSE_DIR=${quote(dir)}\nexec ${quote(process.execPath)} ${quote(join(runtime, "host.mjs"))} "$@"\n`;
const hash = createHash("sha256").update(extension).update(launcherBody);
for (const {file,contents} of native) hash.update(file).update(contents);
for (const file of files) hash.update(file).update(readFileSync(join(source,file)));
const info = JSON.parse(readFileSync(join(source,"manifest.json"),"utf8"));
info.version_name = info.version + "-" + hash.digest("hex").slice(0,12);
const label = "Pi Browse " + info.version_name + " — " + extension;
const hasManifest = existsSync(manifest);
const registeredManifest = hasManifest && JSON.parse(readFileSync(manifest,"utf8")).path === launcher;
const registration = isWindows ? registry("query") : undefined;
const registered = registeredManifest && (!isWindows || registration === "owned");
/** @param {string} file */
const contents = file => file === "manifest.json" ? JSON.stringify(info,null,2) :
  readFileSync(join(source,file),"utf8");

function deploy() {
  if (isWindows) {
    if (registration === "conflict" || (hasManifest && !registeredManifest))
      throw Error("Windows Chrome already has a different Pi Browse registration. Uninstall it first.");
    if (process.env.PI_BROWSE_USER_DATA_DIR && !(registered && metadata.manifest === manifest))
      throw Error("Windows Chrome registration is user-wide. Isolated installations require a separate Windows account.");
  }
  for (const folder of [hosts,extension,runtime,join(dir,"uploads")]) mkdirSync(folder,{recursive:true,mode:0o700});
  for (const {path,contents} of native) install(path,contents,0o600);
  for (const f of files) install(join(extension,f),contents(f),0o600);
  install(launcher, launcherBody, 0o700);
  install(manifest,JSON.stringify({name,description:"Pi Browse local bridge",path:launcher,type:"stdio",
    allowed_origins:[origin]},null,2)+"\n",0o600);
  if (isWindows && registration === "missing" && registry("add") !== "owned")
    throw Error("Windows Chrome registration changed during installation.");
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
        !files.every(f => existsSync(join(extension,f)) && readFileSync(join(extension,f),"utf8") === contents(f)) ||
        !native.every(({path,contents}) => existsSync(path) && readFileSync(path,"utf8") === contents) ||
        readFileSync(launcher,"utf8") !== launcherBody)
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
  if (isWindows && registeredManifest && registration === "owned") registry("remove");
  if (registeredManifest) rmSync(manifest);
  for (const file of [launcher,marker,...native.map(f=>f.path),...files.map(f=>join(extension,f))]) rmSync(file,{force:true});
  console.log("Removed user-level registration and managed files. Remove Pi Browse in chrome://extensions. Staged files are preserved.");
  process.exit(0);
}
if (metadata.manifest && metadata.manifest !== manifest)
  throw Error("Different Chrome data directory already registered: " + metadata.manifest + ". Uninstall from that profile first.");
// Offline tool calls may prepare a missing host, not replace a managed build.
// The connected session checks versions and permissions before upgrading.
const installed = registered && existsSync(launcher) && metadata.version &&
  metadata.files?.every(/** @param {string} f */ f=>existsSync(join(extension,f))) && native.every(f=>existsSync(f.path));
if (!installed || mode === "--install") {
  deploy();
}
console.log(`${installed && mode === "--prepare" ? "Pi Browse " + metadata.version + " — " + extension : label}
Native Messaging ready: ${isWindows ? `${manifest} (HKCU\\${regKey})` : manifest}
Open chrome://extensions and keep Developer mode on.
Click Load unpacked and select the folder below, or enable Pi Browse if already installed:
${extension}
After loading, run /setup-browse in Pi to check the connection.
If still disconnected, check extension errors and that chrome://version → Profile Path is under ${profile}.`);
