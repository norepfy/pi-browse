import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** @type {{ key: string }} */
const { key } = JSON.parse(readFileSync(new URL("../chrome/manifest.json", import.meta.url), "utf8"));
const id = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex")
  .slice(0, 32).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));

export const origin = `chrome-extension://${id}/`;
export const name = "dev.pi_browse";
