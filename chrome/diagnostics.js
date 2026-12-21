// Never cache CDP event objects, arguments, headers, URLs or bodies. Chrome may
// deliver historical Runtime events on enable; discard those before our start.
const fields = new Set(["status","page","limit","count","quantity","action","mode","step","version"]);
/** @typedef {{lines:string[], field?:string, origin:string, since:number}} Trace */

/** @param {typeof chrome.debugger} api */
export function diagnostics(api) {
  /** @type {Map<number, Trace>} */
  const sessions = new Map();
  api.onEvent.addListener(({tabId}, method, event) => {
    const s = tabId === undefined ? undefined : sessions.get(tabId);
    if (!s || !event) return;
    const e = /** @type {{timestamp?:number,type?:string,wallTime?:number,
      request?:{url:string,postData?:string},exceptionDetails?:{lineNumber?:number}}} */ (event);
    let line = "";
    if (method === "Network.requestWillBeSent" && s.field && e.request && (e.wallTime??0)*1000 >= s.since) {
      if (!["Fetch","XHR"].includes(e.type??"")) return;
      try {
        const url = new URL(e.request.url);
        if (url.origin !== s.origin) return;
        const field = s.field;
        let value = url.searchParams.get(field);
        const body = e.request.postData;
        if (body && body.length <= 4096) {
          const data = body.trimStart().startsWith("{") ? JSON.parse(body)[field] : new URLSearchParams(body).get(field);
          if (data != null) value = data;
        }
        if ((typeof value === "string" || typeof value === "number") && /^[\w.-]{1,32}$/.test(String(value)))
          line = "request " + url.host.slice(0,120) + " " + field + "=" + value;
      } catch { return; }
    } else if ((e.timestamp??0) >= s.since) {
      if (method === "Runtime.exceptionThrown") line = "exception line " + ((e.exceptionDetails?.lineNumber??-1)+1);
      if (method === "Runtime.consoleAPICalled" && ["error","warning","assert"].includes(e.type??""))
        line = "console " + e.type;
    }
    if (line) {
      s.lines.push(line);
      if (s.lines.length > 80) s.lines.shift();
    }
  });
  return {
    /** @param {number} id @param {string} origin @param {string} [field] */
    async start(id, origin, field) {
      if (field && !fields.has(field)) throw Error("Trace value must be one of: " + [...fields].join(", "));
      sessions.set(id,{lines:[],field,origin,since:Date.now()});
      try {
        await api.sendCommand({tabId:id},"Runtime.enable");
        if (field) await api.sendCommand({tabId:id},"Network.enable",{maxPostDataSize:4096});
      } catch (error) {
        sessions.delete(id);
        throw error;
      }
    },
    /** @param {number} id */
    stop(id) { sessions.delete(id); },
    /** @param {number} id @param {string} [match] */
    read(id, match) {
      return sessions.get(id)?.lines.filter(l=>!match || l.toLowerCase().includes(match.toLowerCase())).join("\n") ?? "";
    },
  };
}
