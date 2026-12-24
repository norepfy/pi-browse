// Private native integration. No caller-supplied URL, script, tab or selectors.
// Read rendered billing data only, never cookies, login tokens or network headers.
const base = "https://platform.openai.com/settings/organization/";
const general = base + "general";
const grants = base + "billing/credit-grants";

/** Runs in an isolated world. @param {string} url @param {string} org */
function inspect(url, org) {
  if (!document.hidden || location.href !== url) return;
  if (url.endsWith("/general")) {
    const ids = Array.from(document.querySelectorAll("input[readonly]"),
      el => /** @type {HTMLInputElement} */ (el).value).filter(v => /^org-[\w-]+$/.test(v));
    if (ids.length === 1) return ids[0] === org ? "match" : "mismatch";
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

/** @param {chrome.tabs.Tab | undefined} tab */
function atGrants(tab) {
  return tab?.url === grants && !tab.pendingUrl && tab.status === "complete";
}

/** @param {typeof chrome} api */
export function createPlatformCredits(api) {
  const tabs = api.tabs;
  /** @type {{id:number, windowId:number} | undefined} */
  let target;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let idle;
  /** @type {{org:string, result:Promise<string>} | undefined} */
  let pending;
  /** @type {Set<number> | undefined} */
  let opening;

  function release() {
    clearTimeout(idle);
    idle = undefined;
    target = undefined;
    tabs.onActivated.removeListener(activated);
    tabs.onDetached.removeListener(touched);
    tabs.onMoved.removeListener(touched);
    tabs.onRemoved.removeListener(touched);
    tabs.onUpdated.removeListener(updated);
  }
  /** @param {number} id */
  function touched(id) {
    opening?.add(id);
    if (target?.id === id) release();
  }
  /** @param {chrome.tabs.OnActivatedInfo} info */
  function activated(info) { touched(info.tabId); }
  /** @param {number} id @param {chrome.tabs.OnUpdatedInfo} change */
  function updated(id, change) {
    if (change.pinned || change.groupId != null || change.splitViewId != null ||
        (idle != null && (change.url || change.status === "loading"))) touched(id);
  }

  /** @param {number} windowId */
  async function open(windowId) {
    // Activation may arrive before create() returns the new id.
    opening = new Set();
    tabs.onActivated.addListener(activated);
    tabs.onDetached.addListener(touched);
    tabs.onMoved.addListener(touched);
    tabs.onRemoved.addListener(touched);
    tabs.onUpdated.addListener(updated);
    try {
      const {id} = await tabs.create({windowId, active:false, url:general});
      if (id == null || opening.has(id)) throw Error("Background tab no longer owned");
      target = {id, windowId};
    } finally {
      opening = undefined;
      if (!target) release();
    }
  }

  async function owned() {
    const current = target;
    if (!current) return;
    const tab = await tabs.get(current.id).catch(() => undefined);
    if (target !== current) return;
    if (!tab || tab.active || tab.windowId !== current.windowId || tab.pinned || tab.highlighted) {
      release();
      return;
    }
    return tab;
  }

  /** @param {ReturnType<typeof setTimeout>} [timer] */
  async function close(timer) {
    const tab = await owned();
    // A refresh may have reclaimed the tab while tabs.get was pending.
    if (!target || !tab || timer !== idle) return;
    const {id} = target;
    release();
    // Idle cleanup is stricter than cleanup during a failed sign-in.
    const expected = (/** @type {string} */ url) => url === general || url === grants ||
      url === "about:blank" || url.startsWith("https://auth.openai.com/");
    const safe = timer != null ? atGrants(tab) :
      expected(tab.url || "about:blank") && (!tab.pendingUrl || expected(tab.pendingUrl));
    if (safe) await tabs.remove(id).catch(() => {});
  }

  /** @param {string} org @param {number} deadline */
  async function check(org, deadline) {
    const until = Math.min(deadline, Date.now() + 14000);
    const win = await api.windows.getLastFocused({windowTypes:["normal"]});
    if (win.id == null || win.incognito || win.type !== "normal") throw Error("No regular Chrome window");

    /** @param {string} url */
    async function read(url) {
      while (Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 300));
        const tab = await owned();
        if (!target || !tab) throw Error("Background tab no longer owned");
        if (tab.pendingUrl || tab.status !== "complete") continue;
        if (tab.url?.startsWith("https://auth.openai.com/")) throw Error("Platform sign-in required");
        if (tab.url !== url) continue;
        const [res] = await api.scripting.executeScript({
          target: {tabId:target.id}, world:"ISOLATED", func:inspect, args:[url,org],
        });
        if (res?.result) return res.result;
      }
      throw Error("Platform not ready; check sign-in and billing access");
    }

    try {
      const previous = await owned();
      if (target && atGrants(previous)) {
        clearTimeout(idle);
        idle = undefined;
        await tabs.update(target.id, {url:general});
      } else {
        if (target) release();
        await open(win.id);
      }
      if (await read(general) !== "match") throw Error("Platform organization mismatch");
      const tab = await owned();
      if (!target || tab?.url !== general || tab.pendingUrl) throw Error("Platform tab changed");
      await tabs.update(target.id, {url:grants});
      const table = await read(grants);
      if (!atGrants(await owned())) throw Error("Platform tab changed");
      const timer = setTimeout(() => void close(timer), idleMs);
      idle = timer;
      return table;
    } catch (error) {
      await close();
      throw error;
    }
  }

  /** @param {string} org @param {number} deadline */
  return async function platformCredits(org, deadline) {
    if (typeof org !== "string" || !/^org-[\w-]{1,128}$/.test(org)) throw Error("Invalid organization");
    if (pending && pending.org !== org) throw Error("Platform check in progress");
    pending ??= {org, result:check(org, deadline).finally(() => { pending = undefined; })};
    return pending.result;
  };
}
