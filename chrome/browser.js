import { validate } from "./protocol.js";
import { debugging } from "./debug.js";
import { page } from "./page.js";

const stale = "Tab/document changed or unavailable. Run tabs, then see. Verify state before retrying.";
/** @typedef {import("./protocol.js").Command} Command
 * @typedef {chrome.webNavigation.WebNavigationTransitionCallbackDetails} Commit
 * @typedef {{url:string, documentId:string}} DocumentRef
 * @typedef {{id?:number, url:string, tabs:Map<number, "started" | DocumentRef | null>}} Opening
 * @typedef {{id:number, session:string, url:string, documentId:string, revision:number,
 *   routed?:boolean, needsCheck?:string, denied?:{status:number}, snapshot?:{query:string,text:string,rows:boolean}, inspecting:number, since?:number, action?:number}} Handle
 * @typedef {{documentId:string, origin:string, pending:Map<string, number>, droppedThrough:number,
 *   log:Map<string, {seq:number, text:string, failure?:number}>}} Watch
 */

/** @param {string | undefined} url */
const web = url => !!url && /^https?:\/\//i.test(url);
/** @param {string} s @param {number} n */
const short = (s, n) => s.length > n ? s.slice(0, n) + "…" : s;
/** @param {string} s @param {string} [filter] */
const matches = (s, filter) => !filter || s.toLowerCase().includes(filter.toLowerCase());

// Match internally on the original URL but never include URL credentials,
// query parameters or fragments in tab listings, open results or traffic.
/** @param {string} value */
function publicUrl(value) {
  const u = new URL(value);
  return u.origin + u.pathname;
}

/** @template K, V @param {Map<K,V>} map @param {number} max */
function trim(map, max) {
  if (map.size > max) {
    for (const [key, value] of map) { map.delete(key); return value; }
  }
}

// Refuse even prefilled fields when draft status is unclear.
function safeToClose() {
  /** @param {Document | ShadowRoot} root @returns {boolean} */
  function empty(root) {
    for (const el of root.querySelectorAll("*")) {
      const shadow = el.shadowRoot ?? (el instanceof HTMLElement && chrome.dom.openOrClosedShadowRoot(el));
      if (shadow && !empty(shadow)) return false;
      if (el.matches("iframe,frame")) return false;
      // Clearing prefilled text is also an unsaved edit.
      if (el instanceof HTMLTextAreaElement && (el.value || el.defaultValue)) return false;
      if (el instanceof HTMLInputElement && !["button","hidden","reset","submit","image"].includes(el.type) &&
          (["checkbox","radio"].includes(el.type) ? el.checked !== el.defaultChecked : el.value || el.defaultValue)) return false;
      if (el instanceof HTMLSelectElement) {
        // A single-line dropdown without a selected attribute defaults to
        // the first enabled option. :disabled also matches options in a
        // disabled select, which still has an implicit selection.
        // Read the first observation from page() in the same isolated
        // document. A replaced or unobserved dropdown is not safe to close.
        const doc = /** @type {Document & {[k:symbol]:{selections?:WeakMap<HTMLSelectElement,HTMLOptionElement|null>}}} */ (document);
        if (!el.multiple && el.size <= 1 &&
            doc[Symbol.for("pi-browse")]?.selections?.get(el) !== el.selectedOptions.item(0)) return false;
        const options = Array.from(el.options);
        const implicit = !el.multiple && el.size <= 1 && !options.some(o => o.defaultSelected)
          ? options.find(o => !o.disabled && !o.closest("optgroup[disabled]")) : undefined;
        if (options.some(o => o.selected !== (o.defaultSelected || o === implicit))) return false;
      }
      if (el instanceof HTMLElement && el.isContentEditable && el.innerHTML) return false;
    }
    return true;
  }
  return empty(document);
}

/** @param {string} before @param {string} after */
function changes(before, after) {
  const a = before.split("\n"), b = after.split("\n");
  let start = 0, end = 0;
  const common = Math.min(a.length, b.length);
  while (start < common && a[start] === b[start]) start++;
  while (end < common-start && a.at(-1-end) === b.at(-1-end)) end++;
  if (start === a.length && start === b.length) return "No change in this slice.";
  if (a.length === b.length) {
    const out = [];
    for (let i=start; i<a.length-end; i++) {
      if (a[i] === b[i]) continue;
      out.push("Line " + (i+1) + ":", "- "+a[i], "+ "+b[i]);
    }
    return out.join("\n");
  }
  return "Changed from line " + (start+1) + ":\n" + [
    ...a.slice(start,a.length-end).map(s=>"- "+s), ...b.slice(start,b.length-end).map(s=>"+ "+s)
  ].join("\n");
}

/** @param {typeof chrome} api @param {(id:number)=>boolean} [reserved] @returns {((cmd: Command) => Promise<string>) & {disconnect:()=>void, assertReloadable:()=>void}} */
export function createBrowser(api, reserved = () => false) {
  // No active/current tab and no persistent target IDs across worker restarts.
  /** @type {Map<string, Handle>} */
  const handles = new Map();
  /** @type {Set<number>} */
  const busy = new Set();
  /** @type {Map<number, Watch>} */
  const watches = new Map();
  // Separate from the rotating traffic window. Keep a stop across SPA URL
  // changes and new sessions; only replacement of the document clears it.
  /** @type {Map<number,{documentId:string,status:number}>} */
  const restrictions = new Map();
  let sequence = 0;
  let connectionEpoch = 0;
  const debug = api.debugger && debugging(api.debugger);
  /** @type {Map<number, DocumentRef & {session:string}>} */
  const opened = new Map();
  /** @type {Set<Opening>} */
  const opening = new Set();

  // Events may precede tabs.create's reply. Only one matching start followed
  // by one main-frame commit proves ownership; null is terminal for this open.
  /** @param {number} id @param {{start:string} | Commit} [event] */
  function track(id, event) {
    for (const pending of opening) {
      if (pending.id != null && pending.id !== id) continue;
      const previous = pending.tabs.get(id);
      if (event && "start" in event && previous === undefined && event.start === pending.url)
        pending.tabs.set(id, "started");
      else if (event && "documentId" in event && event.documentId && previous === "started" &&
          event.transitionQualifiers?.every(q => q === "server_redirect") &&
          (event.url === pending.url || event.transitionQualifiers.length > 0))
        pending.tabs.set(id, {url:event.url, documentId:event.documentId});
      else pending.tabs.set(id, null);
    }
  }

  /** @param {number} id @param {"route" | Commit} [change] */
  function invalidate(id, change) {
    const routed = change === "route";
    track(id, routed ? undefined : change);
    for (const [key, h] of handles) if (h.id === id) {
      h.routed = routed;
      handles.delete(key);
    }
    watches.delete(id);
    opened.delete(id);
    void debug?.release(id);
  }
  /** @param {number} id */
  function removed(id) { invalidate(id); restrictions.delete(id); }
  api.tabs.onRemoved.addListener(removed);
  api.tabs.onReplaced.addListener((_, old) => removed(old));
  const nav = api.webNavigation;
  /** @param {{frameId:number, tabId:number}} e */
  const onRoute = e => { if (e.frameId === 0) invalidate(e.tabId, "route"); };
  nav.onBeforeNavigate.addListener(e => {
    if (e.frameId === 0) track(e.tabId, {start:e.url});
  });
  nav.onCommitted.addListener(e => {
    if (e.frameId !== 0) return;
    if (restrictions.get(e.tabId)?.documentId !== e.documentId) restrictions.delete(e.tabId);
    invalidate(e.tabId, e);
  });
  nav.onHistoryStateUpdated.addListener(onRoute);
  nav.onReferenceFragmentUpdated.addListener(onRoute);

  // Collect only fetch/XHR metadata for inspected main documents. Never headers,
  // bodies, URL credentials, query strings or requests belonging to another page.
  /** @type {chrome.webRequest.RequestFilter} */
  const filter = { urls: ["http://*/*", "https://*/*"], types: ["xmlhttprequest","ping"] };
  /** @param {chrome.webRequest.OnBeforeRequestDetails | chrome.webRequest.OnCompletedDetails | chrome.webRequest.OnErrorOccurredDetails} e
   * @param {boolean} start */
  function observe(e, start) {
    const watch = watches.get(e.tabId);
    if (!watch || watch.documentId !== e.documentId) return;
    // Keep start order independently of the display window. Redirects reuse
    // request IDs; a completion without a known start may predate observation.
    const { requestId } = e;
    const seq = watch.pending.get(requestId) ?? (start ? ++sequence : undefined);
    if (seq === undefined) return;
    watch.pending.delete(requestId);
    if (start) {
      watch.pending.set(requestId, seq);
      trim(watch.pending, 128);
    }
    const url = new URL(e.url);
    const status = "error" in e ? e.error : "statusCode" in e ? e.statusCode : "pending";
    if (status === 403 || status === 429) {
      if (url.origin === watch.origin) {
        restrictions.set(e.tabId, {documentId:watch.documentId, status});
      } else if (e.type === "xmlhttprequest" && !["GET","HEAD","OPTIONS"].includes(e.method)) {
        // A rejected cross-origin mutation can invalidate a pending submission,
        // not the document. Report it once per observer on fresh inspection.
        for (const h of handles.values()) {
          if (h.id === e.tabId && h.documentId === watch.documentId && h.since !== undefined && h.since < seq)
            h.denied = {status};
        }
      }
    }
    // Show recent updates, but use the original start for session and action boundaries.
    watch.log.delete(requestId);
    watch.log.set(requestId, { seq, failure:typeof status === "number" && status >= 400 ? status : undefined, text: `#${requestId} ${e.method} ${status} ${short(url.origin + url.pathname, 180)}` });
    const dropped = trim(watch.log, 40);
    if (dropped) watch.droppedThrough = Math.max(watch.droppedThrough, dropped.seq);
  }
  api.webRequest.onBeforeRequest.addListener(e => { observe(e, true); return undefined; }, filter);
  api.webRequest.onCompleted.addListener(e => {
    if (e.type === "main_frame") {
      if (e.tabId >= 0 && e.documentId && (e.statusCode === 403 || e.statusCode === 429))
        restrictions.set(e.tabId,{documentId:e.documentId,status:e.statusCode});
    } else observe(e, false);
  }, {...filter, types:["main_frame","xmlhttprequest","ping"]});
  api.webRequest.onErrorOccurred.addListener(e => observe(e, false), filter);

  const loading = "Already opening. Check tabs when ready.";
  const sleeping = "Tab unloaded. Wake it manually in Chrome or open with fresh:true for a new tab.";
  const failed = "Navigation failed. Check the page in Chrome or open with fresh:true for a new tab.";

  // Chrome can report a complete, active frame at the requested URL even
  // for its own error page. Never bind it or wake a discarded tab to probe it.
  /** @param {chrome.tabs.Tab | null} t @param {boolean} [settledOnly] */
  async function frame(t, settledOnly = false) {
    if (t?.id == null || reserved(t.id)) return stale;
    if (t.discarded || t.status === "unloaded") return sleeping;
    const ready = t.status === "complete";
    if (t.pendingUrl || (settledOnly && !ready)) return loading;
    const f = await nav.getFrame({ tabId:t.id, frameId:0 }).catch(() => null);
    if (reserved(t.id)) return stale;
    if (f?.documentLifecycle !== "active" || !web(f.url) || f.url !== t.url)
      return ready ? stale : loading;
    if (f.errorOccurred) {
      // Stopping a resource can flag a live editor too. A Chrome error page
      // rejects even a no-op. Target this document only and read no content.
      const [probe] = await api.scripting.executeScript({
        target:{tabId:t.id, documentIds:[f.documentId]}, func:() => true,
      }).catch(() => []);
      if (!probe?.result || probe.documentId !== f.documentId) return failed;
    }
    return { id:t.id, documentId:f.documentId, url:f.url, ready };
  }

  /** @param {number} id */
  async function current(id) {
    return frame(await api.tabs.get(id).catch(() => null));
  }

  /** @param {string} session @param {DocumentRef & {id:number}} target */
  function bind(session, { id, documentId, url }) {
    for (const [key, h] of handles) {
      if (h.session === session && h.id === id && h.documentId === documentId && h.url === url) return key;
    }
    if (handles.size >= 2048) {
      // Never discard an unresolved write or an active debugger owner.
      for (const [key,h] of handles) {
        if (h.needsCheck || h.inspecting || busy.has(h.id) || debug?.owner(h.id) === key) continue;
        handles.delete(key);
        break;
      }
      if (handles.size >= 2048) throw Error("No idle tab handles. Finish pending actions first.");
    }
    const key = id + "-" + crypto.randomUUID().slice(0, 13);
    handles.set(key, { session, id, documentId, url, revision: 0, inspecting: 0 });
    return key;
  }

  async function visibleTabs() {
    return (await api.tabs.query({})).filter(t => t.id == null || !reserved(t.id));
  }

  /** @param {Command} cmd */
  async function list({ session, match, offset = 0, limit = 20 }) {
    const all = (await visibleTabs()).filter(t => web(t.url) && matches(t.title + " " + t.url, match));
    const items = all.slice(offset, offset + Math.min(limit, 100));
    const lines = await Promise.all(items.map(async t => {
      const f = await frame(t);
      const key = typeof f === "string" ? `(${f})` : bind(session, f);
      const title = typeof f === "string" ? "" : short((t.title ?? "").replace(/\s+/g, " "), 100);
      return `${key} w${t.windowId} ${title} ${short(publicUrl(t.url ?? ""), 180)}`;
    }));
    if (offset + items.length < all.length) lines.push(`More: tabs offset=${offset + items.length}`);
    return lines.join("\n") || "No matching web tabs.";
  }

  /** @param {Command} cmd */
  async function open({ session, value = "", active = false, fresh = false }) {
    if (!web(value) || !URL.canParse(value)) throw new Error("open needs an http(s) URL in value.");
    const { href, username, password } = new URL(value);
    if (username || password) throw Error("Do not put credentials in URLs.");
    // Reserve before querying: two concurrent opens can both see an empty list.
    if (!fresh && [...opening].some(o => o.url === href)) return loading;
    /** @type {Opening} */
    const pending = {url:href, tabs:new Map()};
    opening.add(pending);
    try {
      if (!fresh) {
        const same = (await visibleTabs()).filter(t => t.url === href || t.pendingUrl === href);
        if (!opening.has(pending)) throw Error(stale);
        if (same.length) {
          const frames = await Promise.all(same.map(t => frame(t, true)));
          if (!opening.has(pending)) throw Error(stale);
          const settled = frames.filter(f => typeof f !== "string");
          if (!settled.length) {
            if (frames.includes(loading)) return loading;
            if (frames.includes(sleeping)) return sleeping;
            if (frames.includes(failed)) return failed;
            throw Error(stale);
          }
          const keys = settled.slice(0, 10).map(f => bind(session, f));
          const more = settled.length > keys.length ? " (more in tabs)" : "";
          return `Already open. Use see with ${keys.join(", ")}${more}, or open with fresh:true for a new tab.`;
        }
      }
      const { id } = await api.tabs.create({ url: value, active });
      if (id == null) throw new Error(stale);
      pending.id = id;
      const f = await waitForOpen(id);
      if (typeof f === "string") return `Created tab ${id}. ${f}`;
      // A committed document can outlive the readiness deadline. Never infer
      // ownership later from a matching URL, even for the creating session.
      const doc = pending.tabs.get(id);
      if (f && opening.has(pending) && doc && doc !== "started" && doc.documentId === f.documentId && doc.url === f.url)
        opened.set(id, {session, ...doc});
      if (!f?.ready) throw new Error(`Created tab ${id}, page not ready. Check tabs; do not open again.`);
      const key = bind(session, f);
      return `${key} ${short(publicUrl(f.url), 240)}`;
    } finally {
      opening.delete(pending);
    }
  }

  /** @param {number} id */
  async function waitForOpen(id) {
    for (let n = 0; ; n++) {
      const t = await api.tabs.get(id).catch(() => null);
      if (!t) throw new Error(stale);
      const expired = n === 60;
      const f = await frame(t, !expired);
      if (f !== stale && f !== loading) return f;
      if (expired) return null;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  /** @param {Command} cmd @returns {Promise<string>} */
  const run = async cmd => {
    const kind = validate(cmd);
    const { session, tab = "" } = cmd;
    if (kind === "list") return list(cmd);
    if (kind === "open") return open(cmd);
    // A read may resolve a unique URL in one round. Never resolve an action
    // this way: the returned document handle is required even for activation.
    if (cmd.op === "see" && web(tab)) {
      const wanted = new URL(tab);
      const candidates = (await visibleTabs()).filter(t => {
        if (!t.url || !web(t.url)) return false;
        const url = new URL(t.url);
        if (!wanted.hash) url.hash = "";
        if (!wanted.search) url.search = "";
        return url.href === wanted.href;
      });
      const [t] = candidates;
      if (candidates.length !== 1)
        throw Error("Need exactly one settled tab at this URL. Use tabs.");
      const f = await frame(t);
      if (typeof f === "string") throw Error(f);
      const key = bind(session,f);
      return key + "\n" + await run({...cmd,tab:key});
    }
    const h = handles.get(tab);
    if (!h || h.session !== session) throw new Error(stale);
    const { id, documentId, url } = h;
    const epoch = connectionEpoch;
    const write = kind === "write" || cmd.op === "close";
    const pause = () => {
      const block = restrictions.get(id);
      return block?.documentId === documentId
        ? "STOP: HTTP " + block.status + " observed; cause unknown. Preserve this page, no retries. Ask the user to check access and prior results."
        : "";
    };
    const verify = async () => {
      const f = await current(id);
      if (typeof f === "string") throw Error(cmd.op === "see" ? f : stale);
      if (f.documentId !== documentId || f.url !== url || h !== handles.get(tab)) throw Error(stale);
      if (cmd.op === "close" && !f.ready) throw Error("Page not ready to close.");
      if (write && pause()) throw Error(pause());
    };
    await verify();

    if (kind === "log") {
      const watch = watches.get(id);
      const { since, action } = h;
      if (watch?.documentId !== documentId || since === undefined)
        throw new Error("Use see first to start observing this document.");
      const rows = [...watch.log.values()].filter(r => r.seq > since && matches(r.text, cmd.match));
      const limit = cmd.limit ?? 12;
      const lines = rows.slice(-limit).map(r => action !== undefined && r.seq > action ? "+ " + r.text : r.text);
      if (!lines.length) return watch.droppedThrough > since
        ? "No matching fetch/XHR in retained history (truncated)." : "No matching fetch/XHR observed.";
      if (action !== undefined) lines.unshift("Page traffic (+ started since last action began; cause unknown)");
      if (watch.droppedThrough > since) lines.push("History truncated.");
      if (rows.length > limit) lines.push(`Showing last ${limit} of ${rows.length} retained matches.`);
      return lines.join("\n");
    }

    const owner = opened.get(id);
    const owned = owner?.session === session && owner.documentId === documentId && owner.url === url;
    if (cmd.op === "close" && !owned)
      throw Error("Close only an unchanged document opened by this session.");
    const exclusive = write || kind === "debug" || kind === "tab";
    if (write) debug?.assertReady(id);
    if (write && debug?.owner(id) && debug.owner(id) !== tab) throw Error("Another session is tracing this tab.");
    if (write && h.since === undefined) throw new Error("Use see again before acting (new target or another session acted).");
    if (busy.has(id) || (exclusive && h.inspecting > 0))
      throw new Error("Tab busy. Verify state with see before continuing.");
    if (write && h.needsCheck) throw Error("Previous action may have taken effect. Inspect the target or a complete unfiltered see before acting; do not repeat a submission.");
    const submission = ["click","press","drag","upload"].includes(cmd.op);
    const denied = h.denied;
    if (submission && denied)
      throw Error("STOP: Cross-origin HTTP " + denied.status + ". Inspect with see before submitting; do not replay.");
    if (exclusive) busy.add(id);
    if (write) {
      // Page JS may mutate arbitrary controls, including this session's refs.
      if (cmd.op === "eval") {
        h.revision++;
        h.snapshot = undefined;
      }
      h.action = sequence;
      for (const other of handles.values()) {
        if (other === h || other.id !== id) continue;
        other.revision++;
        other.snapshot = undefined;
        other.since = other.action = undefined;
      }
    }
    // A read already in flight must not re-enable an invalidated handle.
    const revision = h.revision;
    const start = sequence;
    if (kind === "inspect") {
      if (!cmd.prose && watches.get(id)?.documentId !== documentId) {
        watches.set(id, { documentId, origin:new URL(url).origin, pending: new Map(), droppedThrough: start, log: new Map() });
        trim(watches, 64);
      }
      h.inspecting++;
    }
    try {
      if (cmd.op === "activate") {
        const t = await api.tabs.update(id,{active:true});
        await verify();
        if (!t?.active) throw Error("Tab activation not confirmed.");
        return "Active in its window.";
      }
      const target = {tabId:id,documentIds:[documentId]};
      if (cmd.op === "close") {
        const [gate] = await api.scripting.executeScript({
          target, world:"ISOLATED", func:page, args:[{...cmd,expectedUrl:url}],
        });
        if (gate?.documentId !== documentId || !gate.result?.text) throw Error(gate?.result?.error || stale);
        const [guard] = await api.scripting.executeScript({target,func:safeToClose});
        if (guard?.documentId !== documentId || guard.result !== true)
          throw Error("Possible draft or embedded page; not closed.");
        await verify();
        await api.tabs.remove(id);
        if (await api.tabs.get(id).catch(()=>null)) throw Error("Close not confirmed; check tabs.");
        return "Closed.";
      }
      const query = JSON.stringify([cmd.match??"",cmd.offset??0,cmd.limit??4000]);
      const previous = h.snapshot;
      if (cmd.op === "diff" && previous?.query !== query)
        throw Error("Use see with the same match, offset and limit first.");
      const rowDiff = cmd.op === "diff" && !!previous?.rows;
      const rows = cmd.op === "rows" || rowDiff;
      // A diff can omit the entire new row. Only an explicit read may
      // consume the pending page-turn evidence.
      const checkRef = rowDiff ? undefined : h.needsCheck;
      let complete = false, stopped = false, checked = false;
      /** @param {import("./protocol.js").InputPhase} [phase] */
      const inject = async (phase) => {
        // Chrome checks documentId on dispatch as well, closing the getFrame/navigation race.
        const [injection] = await api.scripting.executeScript({
          target,
          world: "ISOLATED", func: page, args: [{ ...cmd, file:cmd.trusted ? undefined : cmd.file, checkRef, phase, op:rows?"rows":cmd.op==="diff"?"see":cmd.op, session: tab + ":" + revision, expectedUrl: url }],
        }).catch(() => { throw new Error(stale); });
        const result = injection?.result;
        if (injection?.documentId !== documentId || !result) throw new Error(stale);
        if (handles.get(tab) !== h) {
          // A synchronous history change can invalidate the handle before
          // Chrome delivers the click receipt. Never transfer refs or inspect
          // the destination automatically, even within the same document.
          if (h.routed && cmd.op === "click" && !cmd.trusted && !result.error && result.text) {
            const f = await current(id);
            // Routing already removed h, so disconnect cannot invalidate it again.
            if (epoch === connectionEpoch && typeof f !== "string" && f.documentId === documentId &&
                f.url !== url && new URL(f.url).origin === new URL(url).origin) {
              if (result.text.includes("\nSTOP:")) return result.text;
              return "Route changed. Click dispatched; outcome unknown. Do not repeat. Verify with see tab=" +
                bind(session,f);
            }
          }
          throw new Error(stale);
        }
        if (result.error) throw new Error(result.error);
        if (typeof result.text !== "string") throw new Error(stale);
        if ("checked" in result) {
          complete = !!result.complete;
          stopped = !!result.stopped;
          checked = !!result.checked;
        }
        return result.text;
      };
      // Keep traffic available after uncertain dispatch. Only a fresh inspection
      // may re-enable actions; no automatic replay after lost acknowledgements.
      if (write) h.needsCheck = cmd.ref ?? "page";
      // Only the opener may wake a background page for a whole-page scroll.
      // Never change visibility for existing tabs, nested controls or traces.
      const wake = cmd.op === "scroll" && cmd.ref === undefined && owned &&
        debug && !debug.owner(id) && await inject("scrollReady") === "hidden";
      const text = wake || kind === "debug" || cmd.trusted || cmd.op === "hover" || cmd.op === "drag" || cmd.op === "eval"
        ? await debug.run(id,tab,url,cmd,verify,inject)
        : await inject();
      if (write) {
        if (!submission) h.needsCheck = undefined;
        if (pause()) return text + "\n" + pause();
      }
      if (kind === "inspect") {
        if (revision !== h.revision) throw new Error("Page changed while reading. Use see again.");
        if (cmd.op === "see" && cmd.prose) return pause() || text;
        h.since ??= start;
        // Reconciliation is a read barrier, not proof of business success.
        if (!stopped && (checked || (complete && !rows && cmd.op !== "near" && !cmd.match))) h.needsCheck = undefined;
        if (cmd.op !== "near") h.snapshot = {query,text,rows};
        const view = cmd.op === "diff" && previous ? changes(previous.text,text) : text;
        if (stopped) return text;
        if (pause()) return pause() + "\n" + view;
        if (h.needsCheck) return view + "\nPrevious target not inspected; writes remain paused.";
        if (denied && (cmd.op === "see" || checked)) {
          if (h.denied === denied) h.denied = undefined;
          return view + "\nCross-origin HTTP " + denied.status + "; cause unknown. Check net and prior results; do not replay.";
        }
        if (cmd.op === "near" && h.action !== undefined) {
          const since = h.action;
          const failures = [...(watches.get(id)?.log.values() ?? [])]
            .filter(r => r.seq > since && r.failure).map(r=>r.failure);
          if (failures.length) return view + "\nHTTP " + failures.slice(-3).join(", ") +
            " since action (cause unknown; net has request metadata only).";
        }
        return view;
      }
      return text;
    } finally {
      if (kind === "inspect") h.inspecting--;
      if (exclusive) busy.delete(id);
    }
  };
  function assertReloadable() {
    if (restrictions.size) throw Error("Access restriction active. Preserve the page; reload refused.");
    if ([...handles.values()].some(h => h.needsCheck))
      throw Error("Unverified action. Inspect its outcome before reload; do not replay.");
    debug?.assertReloadable();
  }
  return Object.assign(run, { assertReloadable, disconnect() {
    connectionEpoch++;
    for (const id of new Set([...handles.values()].map(h=>h.id))) invalidate(id);
    opening.clear();
    opened.clear();
    watches.clear();
  }});
}
