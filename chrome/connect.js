const host = "dev.pi_browse";
const alarm = "pi-browse-reconnect";

/** @param {((cmd: import("./protocol.js").Command) => Promise<string>) & {disconnect?:()=>void, assertReloadable?:()=>void}} handle
 * @param {ReturnType<typeof import("./platform.js").createPlatformCredits>} credits */
export function connect(handle, credits) {
  /** @type {chrome.runtime.Port | undefined} */
  let current;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retry;
  let delay = 250;
  let active = 0;
  let reloading = false;

  function reconnect() {
    if (current) handle.disconnect?.();
    current = undefined;
    clearTimeout(retry);
    retry = setTimeout(open, delay);
    delay = Math.min(delay * 2, 30_000);
  }

  function open() {
    if (current) return;
    clearTimeout(retry);
    let port;
    try {
      port = chrome.runtime.connectNative(host);
    } catch {
      reconnect();
      return;
    }
    current = port;
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port === current) reconnect();
    });
    port.onMessage.addListener(async message => {
      if (port !== current) return;
      if (message.ready) {
        delay = 250;
        return;
      }
      const { id, deadline, payload } = message;
      if (!Number.isSafeInteger(id) || !(deadline > Date.now())) return;
      // Maintenance and grants reads are private native operations, not Pi tools.
      const grants = payload?.op === "platformCredits";
      active++;
      try {
        if (reloading) throw Error("Reload in progress.");
        if (payload?.op === "status" || payload?.op === "reload") {
          const live = chrome.runtime.getManifest().version_name;
          if (!live) throw Error("Load the managed Pi Browse extension from the installer path.");
          if (payload.op === "status") {
            port.postMessage({ id, value: live });
            return;
          }
          if (payload.session !== "installer" || payload.from !== live || !handle.assertReloadable)
            throw Error("Reload requires the expected managed Pi Browse version.");
          if (active !== 1) throw Error("Browser busy; reload refused.");
          handle.assertReloadable();
          // No await between the idle check and closing admission. Chrome
          // can destroy this port before the acknowledgement is delivered.
          reloading = true;
          try {
            await credits.closeIdle();
            if (port !== current) throw Error("Chrome disconnected during reload.");
            handle.assertReloadable();
            chrome.runtime.reload();
          } catch (error) { reloading = false; throw error; }
          port.postMessage({ id, value: "Reload requested" });
          return;
        }
        if (grants && (Object.keys(payload).length !== 2 || !Object.hasOwn(payload, "org")))
          throw Error("Invalid grants request");
        const value = grants
          ? await credits.check(payload.org, deadline)
          : await handle(payload);
        if (port !== current) return;
        if (value === undefined) throw Error("Chrome handler must return a JSON value");
        const reply = { id, value };
        if (new TextEncoder().encode(JSON.stringify(reply)).length > 16 * 1024 * 1024) {
          throw Error("Chrome reply exceeds 16 MiB");
        }
        port.postMessage(reply);
      } catch (error) {
        if (port !== current) return;
        try {
          const code = grants && error instanceof Error && "code" in error ? error.code : undefined;
          port.postMessage({ id, ...(code ? {code} : {}), error: String(error instanceof Error ? error.message : error).slice(0, 8192) });
        } catch {
          port.disconnect();
          reconnect();
        }
      } finally {
        active--;
      }
    });
  }

  // connectNative keeps MV3 alive while connected. A timer alone cannot
  // wake a suspended worker if the host was unavailable at startup.
  chrome.runtime.onStartup.addListener(open);
  chrome.runtime.onInstalled.addListener(open);
  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === alarm) open();
  });
  chrome.alarms.create(alarm, { periodInMinutes: 1 });
  open();
}
