import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, parse } from "node:path";

export const isWindows = process.platform === "win32";
export const pipePattern = /^\\\\\.\\pipe\\pi-browse-[a-f0-9]{12}-[a-f0-9]{12}$/;

/**
 * @param {NodeJS.Platform} [platform]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function defaultDir(platform = process.platform, env = process.env) {
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "pi-browse");
  }
  return join(homedir(), ".local/share/pi-browse");
}

/**
 * @param {string} dir
 * @param {string} id 12 hex chars
 */
export function pipeName(dir, id) {
  const scope = createHash("sha256").update(dir.toLowerCase()).digest("hex").slice(0, 12);
  return `\\\\.\\pipe\\pi-browse-${scope}-${id}`;
}

/** @param {string} value @param {boolean} [windows] */
export function uploadName(value, windows = isWindows) {
  if (!value || value.startsWith(".") || /[/\\\0]/.test(value)) return false;
  // Reject NTFS streams, device names and trailing characters Win32 strips.
  return !windows || (!/[<>:"|?*\x00-\x1f]|[. ]$/.test(value) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(value));
}

export function privateDir(create = false) {
  const path = process.env.PI_BROWSE_DIR ?? defaultDir();
  if (!isAbsolute(path)) throw Error("PI_BROWSE_DIR must be absolute");
  const normalized = normalize(path);
  const { root } = parse(normalized);
  const dir = normalized.length > root.length ? normalized.replace(/[\\/]+$/, "") : normalized;
  // sockaddr_un.sun_path is only 104 bytes on macOS. Never allow truncation.
  if (!isWindows && Buffer.byteLength(join(dir, "xxxxxxxxxxxx.sock")) > 103) {
    throw Error("Unix socket path too long; choose a shorter PI_BROWSE_DIR");
  }
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  const unsafe = isWindows
    ? !stat.isDirectory()
    : !stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077;
  if (unsafe) {
    throw Error(`Expected a private directory (owned by you, mode 0700): ${dir}`);
  }
  return dir;
}
