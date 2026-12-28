// Private native integration. No caller-supplied URL, script, tab or selectors.
// Read rendered billing data only, never cookies, login tokens or network headers.
const base = "https://platform.openai.com/settings/organization/";
const general = base + "general";
const grants = base + "billing/credit-grants";

/** Runs in an isolated world. @param {string} url */
function inspect(url) {
  if (!document.hidden || location.href !== url) return;
  if (url.endsWith("/general")) {
    const ids = Array.from(document.querySelectorAll("input[readonly]"),
      el => /** @type {HTMLInputElement} */ (el).value).filter(v => /^org-[\w-]+$/.test(v));
    if (ids.length === 1) return ids[0];
    return;
  }
  // Keep the DOM's row and cell boundaries. The reader decides whether a
  // candidate really is the grants table; this layer doesn't interpret labels.
  const tables = [];
  for (const table of document.querySelectorAll("table")) {
    if (!table.checkVisibility({visibilityProperty:true, opacityProperty:true})) continue;
    const header = table.rows[0];
    if (!header || header.cells.length !== 4 ||
        (!table.tHead && !Array.from(header.cells).every(c => c.tagName === "TH"))) continue;
    if (table.innerText.length > 32000 || table.rows.length > 1000) return;
    const rows = Array.from(table.rows, row => {
      if (row.closest("table") !== table || !row.checkVisibility({visibilityProperty:true, opacityProperty:true}) ||
          row.cells.length !== 4 || Array.from(row.cells).some(c => c.colSpan !== 1 || c.rowSpan !== 1 ||
            !c.checkVisibility({visibilityProperty:true, opacityProperty:true}) || c.querySelector("table"))) return [];
      return Array.from(row.cells, cell => cell.innerText.trim());
    });
    tables.push(rows);
  }
  if (tables.some(rows => rows.length > 1) && JSON.stringify(tables).length <= 32000) return tables;
}

const platformOrigin = new URL(base).origin;

/** @param {string} url */
function expected(url) {
  if (url === "about:blank") return true;
  if (!/^https?:\/\//.test(url) || !URL.canParse(url)) return false;
  const origin = new URL(url).origin;
  return origin === platformOrigin || origin === "https://auth.openai.com";
}

/** @param {typeof chrome} api */
export function createPlatformCredits(api) {
  const tabs = api.tabs;
  const nav = api.webNavigation;
  // An unexplained loss of control keeps the tab ID and blocks duplicates.
  // A tab brought to the foreground belongs to the user, not to the check.
  /** @typedef {number | "foreground" | undefined} Slot */
  /** @type {Slot} */
  let outstanding;
  /** @type {number | undefined} */
  let reserved;
  // Activation, replacement or removal can precede tabs.create's reply.
  /** @type {Map<number, Slot> | undefined} */
  let opening;
  /** @type {{org:string, clients:number, stop:AbortController, result:Promise<{org:string,tables:string[][][]}>} | undefined} */
  let pending;

  /** @param {number} id */
  function touched(id) {
    if (reserved === id) reserved = undefined;
    if (opening && !opening.has(id)) opening.set(id, id);
  }
  tabs.onActivated.addListener(info => retired(info.tabId, "foreground"));
  tabs.onHighlighted.addListener(info => info.tabIds.forEach(touched));
  tabs.onDetached.addListener(touched);
  tabs.onMoved.addListener(touched);
  tabs.onUpdated.addListener((id, change) => {
    if (!opening && id !== reserved) return;
    if (change.pinned || change.groupId != null || change.splitViewId != null ||
        (change.url && !expected(change.url))) touched(id);
  });
  /** @param {number} old @param {Slot} [replacement] */
  function retired(old, replacement) {
    if (opening) {
      // A replacement may itself be replaced or closed before create returns.
      for (const [id, live] of opening) if (live === old) opening.set(id, replacement);
      opening.set(old, replacement);
    }
    if (outstanding === old) {
      reserved = undefined;
      outstanding = replacement;
    }
  }
  tabs.onRemoved.addListener(id => retired(id));
  tabs.onReplaced.addListener((id, old) => retired(old, id));

  /** @param {string} org @param {number} until @param {AbortSignal} signal */
  async function check(org, until, signal) {
    try {
      return await inTab(org, until, signal);
    } catch (error) {
      signal.throwIfAborted();
      // One replacement per shared check, under the original deadline.
      // Start from the organization check, never reuse the first result.
      if (outstanding !== "foreground" || Date.now() >= until || (error instanceof Error && "code" in error)) throw error;
      return inTab(org, until, signal);
    }
  }

  /** @param {string} org @param {number} until @param {AbortSignal} signal */
  async function inTab(org, until, signal) {
    if (typeof outstanding === "number") throw Error("Previous check tab still open");
    outstanding = undefined;
    const win = await api.windows.getLastFocused({windowTypes:["normal"]});
    if (win.id == null || win.incognito || win.type !== "normal") throw Error("No regular Chrome window");

    function checkAccess() {
      signal.throwIfAborted();
      if (Date.now() >= until) throw Error("Platform check timed out");
    }

    // Browser-confirmed redirects and error documents can be cleaned up,
    // but never authorize script injection, billing navigation or a result.
    let url = "about:blank";
    let documentId = "";
    let destination = "";
    let started = false;
    let interrupted = false;
    /** @param {{frameId:number,tabId:number,url:string}} event */
    function navigating(event) {
      if (event.frameId || event.tabId !== reserved) return;
      if (!documentId && !started && event.url === "about:blank") return;
      // A second start might be a client redirect. Wait for Chrome's
      // qualifier before granting even cleanup rights. Reload is a handoff.
      if (started || (destination ? event.url !== destination :
          !documentId || event.url === url || !expected(event.url))) return touched(event.tabId);
      started = true;
    }
    /** @param {chrome.webNavigation.WebNavigationTransitionCallbackDetails |
     * chrome.webNavigation.WebNavigationFramedErrorCallbackDetails} event */
    function committed(event) {
      if (event.frameId || event.tabId !== reserved) return;
      if (!documentId && event.url === "about:blank") {
        documentId = event.documentId;
        return;
      }
      const failed = "error" in event;
      const flags = failed ? [] : event.transitionQualifiers;
      const direct = !!destination && event.url === destination;
      const redirect = destination ? flags.includes("server_redirect") : started && flags.includes("client_redirect");
      if (!event.documentId || !expected(event.url) || (!direct && !redirect) ||
          flags.some(q => q !== "server_redirect" && q !== "client_redirect")) return touched(event.tabId);
      interrupted ||= failed || !direct;
      url = event.url;
      documentId = event.documentId;
      destination = "";
      started = false;
    }

    async function owned() {
      if (reserved == null) return;
      // Snapshot before awaiting: the initial blank can commit during tabs.get.
      const initial = !documentId;
      const [tab, frame] = await Promise.all([
        tabs.get(reserved).catch(() => undefined),
        initial ? null : nav.getFrame({tabId:reserved, frameId:0}).catch(() => null),
      ]);
      if (reserved == null) return;
      // An SPA may change route without replacing the document. Require
      // independent tab and frame agreement before closing it.
      if (tab?.url && tab.url !== url && frame?.documentId === documentId &&
          frame.url === tab.url && expected(tab.url)) {
        url = tab.url;
        interrupted = true;
      }
      if (tab?.active) return retired(reserved, "foreground");
      if (!tab || tab.highlighted || tab.pinned || tab.windowId !== win.id ||
          (started && !destination) ||
          tab.groupId >= 0 || (tab.splitViewId ?? -1) >= 0 ||
          (tab.url || "about:blank") !== url ||
          (tab.pendingUrl && tab.pendingUrl !== destination && !(initial && tab.pendingUrl === "about:blank")) ||
          (!initial && (frame?.documentId !== documentId || frame.url !== url))) {
        touched(reserved);
        return;
      }
      return tab;
    }

    /** @param {string} page */
    async function read(page) {
      if (!await owned() || reserved == null || interrupted) throw Error("Background tab no longer owned");
      checkAccess();
      destination = page;
      started = false;
      await tabs.update(reserved, {url:page});
      while (Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, Math.min(300, until - Date.now())));
        signal.throwIfAborted();
        if (reserved != null && started && !destination) continue;
        const tab = await owned();
        if (!tab || reserved == null) throw Error("Background tab no longer owned");
        if (destination || tab.pendingUrl || tab.status !== "complete") continue;
        if (url.startsWith("https://auth.openai.com/")) throw Object.assign(Error("Platform sign-in required"), {code:"sign-in"});
        if (interrupted || url !== page) throw Error("Platform not ready; check sign-in and billing access");
        checkAccess();
        const [res] = await api.scripting.executeScript({
          target:{tabId:reserved, documentIds:[documentId]}, world:"ISOLATED", func:inspect, args:[page],
        });
        if (reserved == null || res?.documentId !== documentId) {
          if (reserved != null) touched(reserved);
          throw Error("Platform tab changed");
        }
        checkAccess();
        if (res.result) return res.result;
      }
      throw Error("Platform not ready; check sign-in and billing access");
    }

    nav.onBeforeNavigate.addListener(navigating);
    nav.onCommitted.addListener(committed);
    nav.onErrorOccurred.addListener(committed);
    let tables;
    try {
      checkAccess();
      // Reserve the id before loading any web content.
      opening = new Map();
      const {id} = await tabs.create({windowId:win.id, active:false, url:"about:blank"});
      if (id == null) throw Error("Background tab no longer owned");
      if (opening.has(id)) {
        outstanding = opening.get(id);
        throw Error("Background tab no longer owned");
      }
      outstanding = reserved = id;
      opening = undefined;
      // Never even open billing for an unrelated organization.
      if (await read(general) !== org) throw Object.assign(Error("Platform organization mismatch"), {code:"organization"});
      tables = await read(grants);
    } finally {
      opening = undefined;
      if (await owned() && reserved != null) {
        // Requesting a close isn't evidence that the tab is gone.
        await tabs.remove(reserved).catch(() => {});
      } else {
        tables = undefined;
      }
      reserved = undefined;
      nav.onBeforeNavigate.removeListener(navigating);
      nav.onCommitted.removeListener(committed);
      nav.onErrorOccurred.removeListener(committed);
    }
    if (!Array.isArray(tables) || interrupted) throw Error("Platform tab changed");
    return {org, tables};
  }

  /** @param {string} org @param {number} deadline @param {AbortSignal} [signal] */
  async function request(org, deadline, signal) {
    if (typeof org !== "string" || !/^org-[\w-]{1,128}$/.test(org)) throw Error("Invalid organization");
    const until = Math.min(deadline, Date.now() + 14000);
    // Never join an abandoned check, even if its private tab is still closing.
    signal?.throwIfAborted();
    while (pending && (pending.org !== org || pending.stop.signal.aborted)) {
      await pending.result.catch(() => {});
      signal?.throwIfAborted();
    }
    if (until <= Date.now()) throw Error("Platform check timed out");
    if (!pending) {
      const stop = new AbortController();
      const result = check(org, until, stop.signal).finally(() => { pending = undefined; });
      pending = {org, clients:0, stop, result};
    }
    // A port can lose one caller while another still needs the same reading.
    const job = pending;
    job.clients++;
    const cancel = () => { if (--job.clients === 0) job.stop.abort(); };
    signal?.addEventListener("abort", cancel, {once:true});
    try {
      const result = await job.result;
      signal?.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  return {
    check:request,
    owns: (/** @type {number} */ id) => reserved === id,
  };
}
