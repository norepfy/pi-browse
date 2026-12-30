/** @typedef {"armClick"|"confirm"|"verifyKeyboard"|"verifyUpload"|"scrollReady"} InputPhase */

// Shared by the Pi schema and service worker. Keep Chrome and Node APIs out
// of this module: the isolated page receives only validated commands.
/** @satisfies {Record<string, {kind: "list"|"open"|"inspect"|"write"|"wait"|"log"|"debug"|"tab",
 * requires: ("tab"|"ref"|"match"|"value")[]}>} */
export const operations = {
  tabs:  { kind: "list",    requires: [] },
  open:  { kind: "open",    requires: ["value"] },
  see:   { kind: "inspect", requires: ["tab"] },
  fill:  { kind: "write",   requires: ["tab", "ref", "value"] },
  click: { kind: "write",   requires: ["tab", "ref"] },
  press: { kind: "write",   requires: ["tab", "ref", "value"] },
  wait:  { kind: "wait",    requires: ["tab"] },
  near:  { kind: "inspect", requires: ["tab","ref"] },
  rows:  { kind: "inspect", requires: ["tab", "match"] },
  diff:  { kind: "inspect", requires: ["tab"] },
  activate: { kind: "tab", requires: ["tab"] },
  close: { kind: "write", requires: ["tab"] },
  shot:  { kind: "debug", requires: ["tab"] },
  trace: { kind: "debug", requires: ["tab"] },
  logs:  { kind: "debug", requires: ["tab"] },
  stop:  { kind: "debug", requires: ["tab"] },
  hover: { kind: "write", requires: ["tab", "ref"] },
  drag:  { kind: "write", requires: ["tab", "ref", "value"] },
  scroll:{ kind: "write", requires: ["tab", "value"] },
  eval:  { kind: "write", requires: ["tab", "value"] },
  upload:{ kind: "write", requires: ["tab", "ref", "value"] },
  net:   { kind: "log",     requires: ["tab"] },
};

/** @typedef {{op: keyof typeof operations, session: string, tab?: string, ref?: string,
 * value?: string, match?: string, offset?: number, limit?: number, active?: boolean, fresh?: boolean, trusted?: boolean, file?: string, prose?: boolean, recoveryPrefix?: string}} Command */

/** @param {Command} cmd */
export function validate(cmd) {
  if (!cmd?.session) throw Error("Missing Pi session.");
  if (!Object.hasOwn(operations, cmd.op)) throw Error("Unknown browse operation.");
  if (cmd.prose !== undefined && (cmd.op !== "see" || typeof cmd.prose !== "boolean"))
    throw Error("Prose is a read-only see option.");
  for (const key of /** @type {const} */ (["active", "fresh"]))
    if (cmd[key] !== undefined && (cmd.op !== "open" || typeof cmd[key] !== "boolean"))
      throw Error(key + " is a boolean for open only.");
  if (cmd.trusted !== undefined && (typeof cmd.trusted !== "boolean" || !["click","fill","press","upload"].includes(cmd.op)))
    throw Error("trusted is a boolean for click, fill, press or upload only.");
  for (const key of /** @type {const} */ (["tab", "ref", "match", "value"]))
    if (cmd[key] !== undefined && typeof cmd[key] !== "string") throw Error("Expected string " + key);
  if (cmd.op === "rows" && !cmd.match?.trim()) throw Error("rows requires a record identifier in match.");
  const rule = operations[cmd.op];
  for (const key of rule.requires) {
    const value = cmd[key];
    if (typeof value !== "string" || (!value && !(cmd.op === "fill" && key === "value")))
      throw Error(`${cmd.op} requires ${key}.`);
  }
  if (cmd.op === "eval") {
    if (cmd.ref !== undefined || cmd.match !== undefined || cmd.offset !== undefined)
      throw Error("eval takes tab, value=JavaScript and optionally limit.");
    if (cmd.limit !== undefined && (!Number.isSafeInteger(cmd.limit) || cmd.limit < 1 || cmd.limit > 20000))
      throw Error("Use limit 1..20000.");
  }
  if (cmd.op === "shot" && cmd.ref !== undefined && (!cmd.ref || cmd.value !== undefined))
    throw Error("Use a screenshot ref or full, not both.");
  if (cmd.op === "shot" && cmd.value !== undefined && cmd.value !== "full")
    throw Error("Omit value for viewport or use full.");
  if (cmd.op === "wait") {
    if (cmd.match === undefined) {
      if (!cmd.value || !/^[1-9]\d{0,3}$/.test(cmd.value) || Number(cmd.value) > 5000)
        throw Error("wait requires match or value=1..5000 ms.");
    } else if (!cmd.match.trim() || (cmd.value !== undefined && cmd.value !== "control")) {
      throw Error("Use nonempty match with value omitted for text or control for controls.");
    }
  }
  return rule.kind;
}
