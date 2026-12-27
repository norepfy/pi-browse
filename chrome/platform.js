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
  for (const table of document.querySelectorAll("table")) {
    if (!/^Received\s+State\s+Balance\s+Expires\s/.test(table.innerText.trim())) continue;
    if (!table.querySelector("tbody td") || table.innerText.length > 32000) return;
    return table.innerText.trim();
  }
}

// Keep one private tab across the five-minute refreshes. Never find a tab by
// URL: a matching page may belong to the user or another session.
const idleMs = 10 * 60_000;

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
  /** @type {{id:number, windowId:number} | undefined} */
  let target;
  /** @typedef {{documentId:string, timer:ReturnType<typeof setTimeout>}} Idle */
  /** @type {Idle | undefined} */
  let idle;
  /** @type {{org:string, result:Promise<{org:string,table:string}>} | undefined} */
  let pending;
  /** @type {Set<number> | undefined} */
  let opening;

  function release() {
    clearTimeout(idle?.timer);
    idle = undefined;
    target = undefined;
    tabs.onActivated.removeListener(activated);
    tabs.onHighlighted.removeListener(highlighted);
    tabs.onDetached.removeListener(touched);
    tabs.onMoved.removeListener(touched);
    tabs.onRemoved.removeListener(touched);
    tabs.onReplaced.removeListener(replaced);
    tabs.onUpdated.removeListener(updated);
    nav.onCommitted.removeListener(committed);
  }
  /** @param {number} id */
  function touched(id) {
    opening?.add(id);
    if (target?.id === id) release();
  }
  /** @param {chrome.tabs.OnActivatedInfo} info */
  function activated(info) { touched(info.tabId); }
  /** @param {chrome.tabs.OnHighlightedInfo} info */
  function highlighted(info) { info.tabIds.forEach(touched); }
  /** @param {number} _ @param {number} old */
  function replaced(_, old) { touched(old); }
  /** @param {number} id @param {chrome.tabs.OnUpdatedInfo} change */
  function updated(id, change) {
    if (change.pinned || change.groupId != null || change.splitViewId != null ||
        (change.url && (idle ? change.url !== grants : !expected(change.url)))) touched(id);
  }
  // Chrome can report "loading" for replaceState on the same URL. Only a
  // different main document or a changed URL ends an idle reservation.
  /** @param {{frameId:number,tabId:number,documentId:string}} event */
  function committed(event) {
    if (idle && event.frameId === 0 && event.documentId !== idle.documentId) touched(event.tabId);
  }

  /** @param {number} windowId */
  async function open(windowId) {
    // Nothing web-accessible until we know which id to exclude from browse.
    // Activation can arrive before create() resolves.
    opening = new Set();
    tabs.onActivated.addListener(activated);
    tabs.onHighlighted.addListener(highlighted);
    tabs.onDetached.addListener(touched);
    tabs.onMoved.addListener(touched);
    tabs.onRemoved.addListener(touched);
    tabs.onReplaced.addListener(replaced);
    tabs.onUpdated.addListener(updated);
    nav.onCommitted.addListener(committed);
    try {
      const {id} = await tabs.create({windowId, active:false, url:"about:blank"});
      if (id == null || opening.has(id)) throw Error("Background tab no longer owned");
      target = {id, windowId};
    } finally {
      opening = undefined;
      if (!target) release();
    }
  }

  /** @param {string} [documentId] */
  async function owned(documentId = idle?.documentId) {
    const current = target;
    const lease = idle;
    if (!current) return;
    const [tab, frame] = await Promise.all([
      tabs.get(current.id).catch(() => undefined),
      documentId ? nav.getFrame({tabId:current.id, frameId:0}).catch(() => null) : null,
    ]);
    if (target !== current || idle !== lease) return;
    if (!tab || tab.active || tab.windowId !== current.windowId || tab.pinned || tab.highlighted ||
        tab.groupId >= 0 || (tab.splitViewId ?? -1) >= 0 ||
        (documentId && (frame?.documentId !== documentId || frame.url !== tab.url)) ||
        (lease && (tab.url !== grants || tab.pendingUrl))) {
      release();
      return;
    }
    return tab;
  }

  /** @param {Idle} [lease] */
  async function close(lease) {
    const tab = await owned();
    // A refresh may have reclaimed the tab while tabs.get was pending.
    if (!target || !tab || lease !== idle) return;
    const {id} = target;
    release();
    // Idle tabs already passed the exact grants URL + document check. On
    // failure, sign-in and permission redirects may end elsewhere on Platform.
    if (expected(tab.url || "about:blank") && (!tab.pendingUrl || expected(tab.pendingUrl)))
      await tabs.remove(id).catch(() => {});
  }

  /** @param {string} org @param {number} until */
  async function check(org, until) {
    const win = await api.windows.getLastFocused({windowTypes:["normal"]});
    if (win.id == null || win.incognito || win.type !== "normal") throw Error("No regular Chrome window");

    /** @param {string} url */
    async function read(url) {
      while (Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 300));
        const tab = await owned();
        if (!target || !tab) throw Error("Background tab no longer owned");
        if (tab.pendingUrl || tab.status !== "complete") continue;
        if (tab.url?.startsWith("https://auth.openai.com/")) throw Object.assign(Error("Platform sign-in required"), {code:"sign-in"});
        if (tab.url !== url) continue;
        const [res] = await api.scripting.executeScript({
          target: {tabId:target.id}, world:"ISOLATED", func:inspect, args:[url],
        });
        if (res?.result && res.documentId) return {result:res.result, documentId:res.documentId};
      }
      throw Error("Platform not ready; check sign-in and billing access");
    }

    try {
      if (!await owned()) {
        await open(win.id);
        const blank = await owned();
        if (!blank || (blank.url && blank.url !== "about:blank") ||
            (blank.pendingUrl && blank.pendingUrl !== "about:blank")) {
          release();
          throw Error("Background tab no longer owned");
        }
      }
      if (!target) throw Error("Background tab no longer owned");
      clearTimeout(idle?.timer);
      idle = undefined;
      await tabs.update(target.id, {url:general});
      const organization = await read(general);
      // Never even open billing for an unrelated organization.
      if (organization.result !== org) throw Object.assign(Error("Platform organization mismatch"), {code:"organization"});
      const tab = await owned(organization.documentId);
      if (!target || tab?.url !== general || tab.pendingUrl) throw Error("Platform tab changed");
      await tabs.update(target.id, {url:grants});
      const table = await read(grants);
      const final = await owned(table.documentId);
      if (!target || final?.url !== grants || final.pendingUrl) throw Error("Platform tab changed");
      const lease = {documentId:table.documentId, timer:setTimeout(() => void close(lease), idleMs)};
      idle = lease;
      return {org:organization.result, table:table.result};
    } catch (error) {
      await close();
      throw error;
    }
  }

  /** @param {string} org @param {number} deadline */
  async function request(org, deadline) {
    if (typeof org !== "string" || !/^org-[\w-]{1,128}$/.test(org)) throw Error("Invalid organization");
    const until = Math.min(deadline, Date.now() + 14000);
    // Share same-org reads; never run two navigations on this tab at once.
    while (pending && pending.org !== org) await pending.result.catch(() => {});
    if (until <= Date.now()) throw Error("Platform check timed out");
    pending ??= {org, result:check(org, until).finally(() => { pending = undefined; })};
    return pending.result;
  }

  return {
    check:request,
    owns: (/** @type {number} */ id) => target?.id === id,
    closeIdle: async () => { if (idle) await close(idle); },
  };
}
