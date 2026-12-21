import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";

export function privateDir(create = false) {
  const path = process.env.PI_BROWSE_DIR ?? join(homedir(), ".local/share/pi-browse");
  if (!isAbsolute(path)) throw Error("PI_BROWSE_DIR must be absolute");
  const dir = normalize(path).replace(/\/$/, "");
  // sockaddr_un.sun_path is only 104 bytes on macOS. Never allow truncation.
  if (Buffer.byteLength(join(dir, "xxxxxxxxxxxx.sock")) > 103) {
    throw Error("Unix socket path too long; choose a shorter PI_BROWSE_DIR");
  }
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) {
    throw Error(`Expected a private directory (owned by you, mode 0700): ${dir}`);
  }
  return dir;
}
