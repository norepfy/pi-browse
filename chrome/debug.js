import { diagnostics } from "./diagnostics.js";

/** @typedef {import("./protocol.js").Command} Command */

/** @param {string | undefined} file @param {string} value */
function uploadSnapshot(file, value) {
  if (typeof file !== "string") return false;
  const windows = /^[a-z]:\\/i.test(file);
  if (!windows && !file.startsWith("/")) return false;
  const parts = file.slice(windows ? 3 : 1).split(windows ? "\\" : "/");
  if (!value || value.startsWith(".") || parts.at(-1) !== value ||
      !/^\.upload-[a-zA-Z0-9]{6}$/.test(parts.at(-2) ?? "")) return false;
  return parts.every(part => part && part !== "." && part !== ".." && !/[\\/\0]/.test(part) &&
    (!windows || !/[<>:"|?*\x00-\x1f]|[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part)));
}

// Never execute page JS in an extension world. Only the worker chooses
// the debugger target, protocol method and context.
/** @param {typeof chrome.debugger} api @param {number} [timeoutMs] */
export function debugging(api, timeoutMs) {
  // Hidden tabs can leave Page.captureScreenshot pending beyond the native
  // request deadline. Bound only setup, read-only capture and cleanup, never
  // release a lock by racing a mutating input command against a timer.
  /** @template T @param {Promise<T>} work @param {string} stage @param {number} [budget] */
  async function bounded(work, stage, budget = 10_000) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(stage + " timed out. " +
        (stage === "Screenshot" ? "No image. Use see or make the tab visible." : "Verify the tab; no automatic retry."))), timeoutMs ?? budget);
    });
    try { return await Promise.race([work, deadline]); }
    finally { clearTimeout(timer); }
  }
  // No new attachment or write until late setup/cleanup has actually settled.
  const attaching = new Set();
  /** @type {Map<number,Promise<void>>} */
  const detaching = new Map();
  /** @param {number} id */
  function assertReady(id) {
    if (detaching.has(id)) throw Error("Debugger cleanup unresolved; writes paused. Check Chrome and use see.");
    if (attaching.has(id)) throw Error("Debugger attachment unresolved. Use see.");
  }
  const log = diagnostics(api);
  /** @type {Map<number,{owner:string,timer?:ReturnType<typeof setTimeout>}>} */
  const attached = new Map();

  /** @param {number} id */
  function clear(id) {
    clearTimeout(attached.get(id)?.timer);
    attached.delete(id);
    log.stop(id);
  }
  api.onDetach.addListener(({tabId}) => {
    if (tabId !== undefined) { clear(tabId); detaching.delete(tabId); }
  });
  /** @param {number} id */
  async function release(id) {
    if (!attached.has(id)) return;
    clear(id);
    const pending = api.detach({tabId:id}).then(() => {
      if (detaching.get(id) === pending) detaching.delete(id);
    });
    detaching.set(id,pending);
    // Navigation/trace expiry may call release without awaiting it. On failure
    // keep the guard until Chrome itself confirms detach.
    await bounded(pending, "Debugger detach").catch(() => {});
  }

  /** @param {number} id @param {string} owner @param {string} url @param {Command} cmd
   * @param {()=>Promise<void>} verify @param {(phase?:import("./protocol.js").InputPhase)=>Promise<string>} locate */
  async function run(id, owner, url, cmd, verify, locate) {
    const {op, value = ""} = cmd;
    assertReady(id);
    const previous = attached.get(id);
    if (previous && previous.owner !== owner) throw Error("Another session is tracing this tab.");
    if (op === "logs" || op === "stop") {
      if (!previous?.timer) throw Error("No trace for this document. Start trace before acting.");
      if (op === "logs") return log.read(id, cmd.match) || "No matching diagnostics observed.";
      await release(id);
      assertReady(id);
      return "Trace cleared.";
    }
    if (previous && op === "trace") throw Error("Trace already running. Use logs or stop.");
    if (op === "eval" && previous) throw Error("Stop the trace before eval.");
    if (op === "upload") {
      if (previous) throw Error("Stop the trace before a trusted upload.");
      if (!cmd.trusted || !uploadSnapshot(cmd.file, value))
        throw Error("Missing native upload snapshot. Check the installed version.");
      if (!await chrome.extension.isAllowedFileSchemeAccess())
        throw Error("Chrome does not allow trusted file selection. No file selected.");
    }
    const target = {tabId:id};
    const connection = previous ?? {owner};
    if (!previous) {
      attaching.add(id);
      const pending = api.attach(target, "1.3");
      try {
        await bounded(pending, "Debugger attach");
        attached.set(id, connection);
        attaching.delete(id);
      } catch (error) {
        // A late attach still belongs to this request. Do not detach a new client.
        void pending.then(() => {
          attached.set(id,connection);
          return release(id);
        }, () => {}).finally(() => attaching.delete(id));
        throw error;
      }
    }
    function checkConnection() {
      if (attached.get(id) !== connection) throw Error("Debugger disconnected. Verify state before retrying.");
    }
    async function check() {
      await verify();
      checkConnection();
    }
    /** @param {string} method @param {object} args */
    async function send(method, args) {
      await check();
      return api.sendCommand(target, method, args);
    }
    // Runtime.enable enumerates current contexts. The default world of a
    // specific frame and this extension's isolated worlds are disjoint.
    /** @param {string} [mainFrame] */
    async function contexts(mainFrame) {
      /** @type {string[]} */
      const worlds = [];
      /** @type {Parameters<typeof api.onEvent.addListener>[0]} */
      const onContext = (source,method,args) => {
        if (source.tabId !== id || source.sessionId || method !== "Runtime.executionContextCreated") return;
        const {context} = /** @type {{context?:{origin:string,uniqueId:string,auxData?:{type:string,frameId:string,isDefault:boolean}}}} */ (args ?? {});
        const data = context?.auxData;
        if (!context?.uniqueId || !data) return;
        if (mainFrame !== undefined
          ? data.type === "default" && data.isDefault && data.frameId === mainFrame
          : data.type === "isolated" && context.origin === "chrome-extension://" + chrome.runtime.id)
          worlds.push(context.uniqueId);
      };
      api.onEvent.addListener(onContext);
      try { await send("Runtime.enable",{}); }
      finally { api.onEvent.removeListener(onContext); }
      return worlds;
    }
    let emulating = false, painting = false, failed = false;
    const emulate = "Emulation.setFocusEmulationEnabled";
    async function focus() {
      await check();
      emulating = true;
      await bounded(api.sendCommand(target,emulate,{enabled:true}), "Background focus");
    }
    // Keep hidden pages painting, without consuming or forwarding any frames.
    async function startPainting() {
      await check();
      painting = true;
      await bounded(api.sendCommand(target,"Page.startScreencast",{
        format:"jpeg",quality:1,maxWidth:2,maxHeight:2,everyNthFrame:1_000_000
      }), "Compositor setup");
    }
    try {
      if (op === "trace") {
        await check();
        await log.start(id, new URL(url).origin, value || undefined);
        await check();
        connection.timer = setTimeout(() => { void release(id); }, 60_000);
        return "Tracing for 60s. Read logs, then stop.";
      }
      if (op === "eval") {
        const {frameTree} = /** @type {{frameTree?:{frame:{id:string}}}} */ (await send("Page.getFrameTree",{}));
        const root = frameTree?.frame.id;
        if (!root) throw Error("Missing top frame.");
        const worlds = await contexts(root);
        if (worlds.length !== 1) throw Error("No unique page context. Use see.");
        await locate();
        // A unique context ID cannot be reused by another renderer after
        // navigation. Never fall back to the currently active execution world.
        const uncertain = "JS outcome unknown; inspect with see, do not repeat.";
        await check();
        const reply = await bounded(api.sendCommand(target,"Runtime.evaluate", {
          uniqueContextId:worlds[0], expression:value, returnByValue:true,
          awaitPromise:true, timeout:8000, silent:true
        }),"Page JS").catch(()=>{ throw Error(uncertain); });
        try {
          await check();
          await locate();
        } catch (error) {
          // Navigation or a late access check can lose a successful dispatch.
          const stop = error instanceof Error && error.message.startsWith("STOP:") ? error.message + "\n" : "";
          throw Error(stop + uncertain);
        }
        const {exceptionDetails,result} = /** @type {{exceptionDetails?:{lineNumber:number},result?:{type:string,value?:unknown,unserializableValue?:string}}} */ (reply);
        if (exceptionDetails) throw Error("JS exception on line " + (exceptionDetails.lineNumber+1) + ". " + uncertain);
        if (!result) throw Error(uncertain);
        const text = typeof result.value === "string" ? result.value :
          result.unserializableValue ?? (result.type === "undefined" ? "undefined" : JSON.stringify(result.value));
        if (text === undefined) throw Error("Not serializable. " + uncertain);
        const limit = cmd.limit ?? 4000;
        return text.length > limit ? text.slice(0,limit) + "\n… truncated" : text;
      }
      if (op === "upload") {
        // Resolve the exact previously inspected node in our isolated world.
        // Never target a selector, the active field, or a page-provided object.
        const ticket = await locate();
        const worlds = await contexts();
        // A reload can leave several worlds with our origin in one tab.
        // Only the isolated injection above knows this single-use ticket.
        let objectId;
        for (const uniqueContextId of worlds) {
          const {result} = /** @type {{result?:{objectId?:string,subtype?:string}}} */ (await send("Runtime.evaluate",{
            uniqueContextId, expression:`(u=>u?.ticket===${JSON.stringify(ticket)} ? u.node.deref() : null)(document[Symbol.for("pi-browse")]?.upload)`
          }));
          if (result?.subtype !== "node" || !result.objectId) continue;
          if (objectId) throw Error("No unique upload context. No file selected.");
          objectId = result.objectId;
        }
        if (!objectId) throw Error("Upload target unavailable. No file selected.");
        await locate("verifyUpload");
        await check();
        await api.sendCommand(target,"DOM.setFileInputFiles",{objectId,files:[cmd.file]})
          .catch(()=>{ throw Error("Trusted selection unconfirmed. Inspect before continuing; do not repeat."); });
        await check();
        return await locate("confirm");
      }
      if (op === "scroll") {
        if (previous) throw Error("Cannot wake a traced tab.");
        await focus();
        await startPainting();
        await check();
        const result = await locate();
        await check();
        return result; // One-shot connection; finally restores focus and detaches.
      }
      if (op === "shot") {
        const targetView = await bounded(locate(), "Screenshot target");
        const {hidden,width,height,dpr,x=0,y=0} = JSON.parse(targetView);
        let clip;
        if (value === "full" || cmd.ref) {
          if (![width,height].every(n => Number.isFinite(n) && n >= 1 && n <= 8192) ||
              width * height > 12_000_000 || !Number.isFinite(dpr) || dpr <= 0)
            throw Error("Unsupported screenshot dimensions. Use a viewport shot.");
          clip = {x,y,width,height,scale:1/Math.max(1,dpr)};
        }
        if (hidden) await startPainting();
        const shot = /** @type {{data?:string}} */ (await bounded(send("Page.captureScreenshot",
          {format:"jpeg",quality:75,fromSurface:true,captureBeyondViewport:value === "full",clip}), "Screenshot", 15_000));
        if (painting) {
          await check();
          await bounded(api.sendCommand(target,"Page.stopScreencast",{}), "Screenshot cleanup")
            .catch(() => { throw Error("Screenshot cleanup failed. Check debugger state."); });
          painting = false;
        }
        await check();
        if (cmd.ref && await bounded(locate(), "Screenshot target") !== targetView)
          throw Error("Screenshot target changed. Inspect with see.");
        if (!shot?.data) throw Error("No screenshot.");
        return shot.data;
      }
      const keys = {Enter:13, Tab:9, Escape:27, Backspace:8, Delete:46, ArrowLeft:37,
        ArrowUp:38, ArrowRight:39, ArrowDown:40, Home:36, End:35, " ":32};
      if (op === "press" && !Object.hasOwn(keys,value)) throw Error("Unsupported trusted key.");
      await check();
      let point = JSON.parse(await locate());
      if (point.hidden && (op === "click" || op === "drag")) {
        // Focus/visibility handlers can change the form or replace the target.
        // Check before emulation, then resolve the original ref again afterwards.
        await focus();
        point = JSON.parse(await locate());
        if (point.hidden) throw Error("Background target still hidden. No click sent.");
      }
      const {x,y,toX,toY} = point;
      if (![x,y].every(Number.isFinite)) throw Error("No trusted target.");
      if (op === "fill" || op === "press") {
        if (!point.focused) throw Error("Target focus not verified.");
        // CDP targets focus, not a node. Keep the final DOM check next to dispatch.
        await check();
        const ready = JSON.parse(await locate("verifyKeyboard"));
        checkConnection();
        if (!ready.focused) throw Error("Target focus not verified.");
        if (op === "fill") {
          await api.sendCommand(target, "Input.insertText", {text:value});
          await check();
          return await locate("confirm");
        } else {
          const key = {key:value,windowsVirtualKeyCode:keys[/** @type {keyof typeof keys} */ (value)]};
          await api.sendCommand(target,"Input.dispatchKeyEvent", {...key,type:"keyDown",text:value==="Enter"?"\r":value===" "?" ":""});
          await send("Input.dispatchKeyEvent", {...key,type:"keyUp"});
        }
      } else {
        /** @param {string} type @param {number} x @param {number} y @param {number} buttons */
        const mouse = (type,x,y,buttons) => send("Input.dispatchMouseEvent", {
          type,x,y,buttons,button:type==="mouseMoved" && !buttons?"none":"left",
          clickCount:type==="mouseMoved"?0:1,
        });
        await mouse("mouseMoved",x,y,0);
        if (op !== "hover") {
          const again = JSON.parse(await locate(op === "click" ? "armClick" : undefined));
          if (emulating && again.hidden) throw Error("Background focus lost. No click sent.");
          if (again.x!==x || again.y!==y || again.toX!==toX || again.toY!==toY)
            throw Error("Target moved during hover. Use see.");
          if (op === "drag" && ![toX,toY].every(Number.isFinite)) throw Error("No drop target.");
          await mouse("mousePressed",x,y,1);
          if (op === "drag") {
            for (let i=1;i<=8;i++) await mouse("mouseMoved",x+(toX-x)*i/8,y+(toY-y)*i/8,1);
          }
          await mouse("mouseReleased",toX??x,toY??y,0);
        }
      }
      await check();
      if (op === "click") return await locate("confirm");
      return "Trusted input dispatched; effect unknown. Verify with see.";
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (emulating && attached.get(id) === connection) {
        try { await bounded(api.sendCommand(target, emulate,{enabled:false}), "Focus restore"); }
        catch {
          await release(id);
          // Preserve any original STOP/access error. A pending detach still
          // blocks writes independently of inspection or a new Pi session.
          if (!failed) throw Error("Focus restore failed. Input outcome unknown; verify state and debugger before continuing.");
        }
      }
      // On uncertain screenshot setup/capture/stop, detach even during a trace
      // so no compositor stream or late frame can survive the failed request.
      if ((!connection.timer || painting) && attached.get(id) === connection)
        await release(id);
      if (!failed) assertReady(id);
    }
  }
  function assertReloadable() {
    if (attaching.size || attached.size || detaching.size)
      throw Error("Debugger busy or cleanup pending. Stop tracing or check Chrome before reload.");
  }
  return {run,release,assertReady,assertReloadable,owner:/** @param {number} id */ id => attached.get(id)?.owner};
}
