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

/** @param {typeof chrome} api @param {string} org @param {number} deadline */
export async function platformCredits(api, org, deadline) {
  if (typeof org !== "string" || !/^org-[\w-]{1,128}$/.test(org)) throw Error("Invalid organization");
  const until = Math.min(deadline, Date.now() + 14000);
  const win = await api.windows.getLastFocused({windowTypes:["normal"]});
  if (win.id == null || win.incognito || win.type !== "normal") throw Error("No regular Chrome window");
  const tabs = api.tabs;
  const touched = new Set();
  /** @param {{tabId:number}} info */
  const activated = info => touched.add(info.tabId);
  /** @param {number} tabId */
  const detached = tabId => touched.add(tabId);
  tabs.onActivated.addListener(activated);
  tabs.onDetached.addListener(detached);
  /** @type {number|undefined} */
  let id;
  // Yield ownership permanently once the user visits or moves this tab.
  async function owned() {
    if (id == null || touched.has(id)) return;
    const tab = await tabs.get(id);
    if (tab.active || tab.windowId !== win.id || touched.has(id) || tab.pinned || tab.highlighted) return;
    return tab;
  }
  /** @param {string} url */
  async function read(url) {
    while (Date.now() < until && id != null) {
      await new Promise(resolve => setTimeout(resolve, 300));
      const tab = await owned();
      if (!tab) throw Error("Background tab no longer owned");
      if (tab.pendingUrl || tab.status !== "complete") continue;
      if (tab.url?.startsWith("https://auth.openai.com/")) throw Error("Platform sign-in required");
      if (tab.url !== url) continue;
      const [res] = await api.scripting.executeScript({
        target: {tabId:id}, world:"ISOLATED", func:inspect, args:[url,org],
      });
      if (res?.result) return res.result;
    }
    throw Error("Platform not ready; check sign-in and billing access");
  }
  try {
    id = (await tabs.create({windowId:win.id, active:false, url:general})).id;
    if (await read(general) !== "match") throw Error("Platform organization mismatch");
    const tab = await owned();
    if (id == null || tab?.url !== general || tab.pendingUrl) throw Error("Platform tab changed");
    await tabs.update(id, {url:grants});
    const table = await read(grants);
    if ((await owned())?.url !== grants) throw Error("Platform tab changed");
    return table;
  } finally {
    try {
      const tab = await owned();
      // A logged-out redirect still belongs to this request unless the user
      // took over. Never close a tab that left the expected sites.
      const expected = (/** @type {string} */ url) => url === "about:blank" ||
        url.startsWith("https://platform.openai.com/") || url.startsWith("https://auth.openai.com/");
      if (id != null && tab && !touched.has(id) && expected(tab.url || "about:blank")
        && (!tab.pendingUrl || expected(tab.pendingUrl))) await tabs.remove(id);
    } catch { /* It may already have closed. */ }
    tabs.onActivated.removeListener(activated);
    tabs.onDetached.removeListener(detached);
  }
}
