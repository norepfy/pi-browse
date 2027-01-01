// Serialized by executeScript into the document's ISOLATED world. Open shadows and same-origin frames;
// visibility isn't hit testing, and DOM events aren't trusted keyboard/mouse input.
// see pages the current snapshot (UTF-16 offsets); wait polls visible text and enabled control names or exact kinds, not drafts.
// fill supports text-like fields, single selects and plain text in empty editing hosts.
// press sends keydown/up with KeyboardEvent.key, not native defaults such as submit.
// Unchanged nodes can still acquire new JS handlers. Always verify application effects.
/** @param {import("./protocol.js").Command & {expectedUrl?:string, phase?:import("./protocol.js").InputPhase, checkRef?:string}} cmd */
export async function page(cmd) {
  // Native controls share a small optional surface; narrow to a concrete
  // element before mutation. Types disappear when Chrome serializes page().
  /** @typedef {HTMLElement & Partial<Pick<HTMLInputElement, "value"|"name"|"type"|"form"|"labels"|"alt"|"placeholder"|"checked"|"indeterminate"|"readOnly"|"required"|"validity"|"validationMessage"|"autocomplete">> & {href?:string}} Control
   * @typedef {{key:string, root:Document|ShadowRoot, owner:HTMLFormElement|null, draft:string|boolean|undefined, ref:string, region:Element|null, regionKey:string, published:boolean, overlay?:WeakRef<HTMLElement>, opening?:boolean, takeChange?:()=>HTMLDetailsElement|undefined, reveal?:{node:WeakRef<HTMLInputElement>,until:number}, recheck?:boolean, trustedEdit?:{seen:boolean,signal:AbortSignal}, partial?:{line:string, end:number}, fields:Control[]}} Entry
   * @typedef {{session:string,ref:string,nav:WeakRef<HTMLElement>,table:WeakRef<HTMLTableElement>,rows:WeakSet<Element>,number:string,next:string}} Pager
   * @typedef {{next:number, drafts?:WeakSet<EventTarget>, selections?:WeakMap<HTMLSelectElement,HTMLOptionElement|null>, views:Map<string, WeakMap<Element, Entry>>, pager?:Pager, upload?:{ticket:string,node:WeakRef<HTMLInputElement>,session:string,ref:string,changes:number,signal:AbortSignal}, click?:{session:string,ref:string,count:number,controller:AbortController}}} State */
  class PageError extends Error {}
  try {
    const { op, ref, session, value, match = "", offset = 0, limit = 4000 } = cmd;
    const samePage = () => cmd.expectedUrl === undefined || location.href === cmd.expectedUrl;
    if (!samePage()) return { error: "Page URL changed; refresh tabs and see." };
    if (op === "shot" && !ref) {
      const hidden = document.hidden;
      if (value !== "full") return {text:JSON.stringify({hidden})};
      const root = document.scrollingElement;
      if (!root) return {error:"Page dimensions unavailable."};
      return {text:JSON.stringify({hidden,width:root.scrollWidth,height:root.scrollHeight,dpr:window.devicePixelRatio})};
    }
    // instanceof against the top realm fails in same-origin subframes.
    /** @param {Node|null|undefined} node @returns {node is HTMLElement} */
    const html = node => !!node && node instanceof (node.ownerDocument?.defaultView?.HTMLElement ?? HTMLElement);
    /** @param {Node} node @returns {node is Text} */
    const isText = node => node.nodeType === 3;
    /** @template {keyof HTMLElementTagNameMap} K
     * @param {Element} node @param {K} tag @returns {node is HTMLElementTagNameMap[K]} */
    const is = (node, tag) => node.localName === tag;
    /** @param {Element} el */
    const rootOf = el => /** @type {Document|ShadowRoot} */ (el.getRootNode());
    /** @param {Element} el */
    function connected(el, requireFocus = false) {
      while (el.isConnected) {
        const root = rootOf(el);
        // Check the tab-local chain, including iframe and shadow hosts.
        // document.hasFocus() would reject a correctly targeted background tab.
        if (requireFocus && root.activeElement !== el) return false;
        if ("host" in root) el = root.host;
        else if (root === document) return true;
        else {
          const frame = root.defaultView?.frameElement;
          if (!frame || !is(frame,"iframe") || frame.contentDocument !== root) return false;
          el = frame;
        }
        if (!visible(el)) return false;
      }
      return false;
    }
    const controls = '[draggable=true],a[href],button,input,textarea,select,summary,[onclick],[tabindex]:not([tabindex="-1"]),' +
      '[contenteditable]:not([contenteditable=false]),[role=button],[role=link],[role=tab],[role=checkbox],' +
      '[role=radio],[role=switch],[role=menuitem],[role=option],[role=combobox],[role=textbox]';
    // A CSS pointer is a hint, not evidence of an event listener. Only
    // promote a named wrapper, never its inherited icons or native controls.
    /** @param {HTMLElement} el @param {CSSStyleDeclaration} [style] */
    function pointerWidget(el, style = getComputedStyle(el)) {
      if (!(is(el,"div") || is(el,"span")) || style.cursor !== "pointer") return false;
      // The nearest activatable ancestor can also be across a slot or host.
      for (let parent = composedParent(el); parent; parent = composedParent(parent)) {
        if (parent.matches(controls + ",label,[aria-hidden=true]")) return false;
      }
      return style.pointerEvents !== "none" &&
        style.display !== "contents" && !el.shadowRoot && !el.isContentEditable &&
        (!el.parentElement || getComputedStyle(el.parentElement).cursor !== "pointer") &&
        !el.querySelector(controls + ",label,iframe,slot") &&
        (el.matches("[aria-label],[aria-labelledby],[title]") || !!clean(el.innerText)) && !!name(el);
    }
    /** @param {string|null|undefined} s */
    const clean = s => (s || "").replace(/\s+/g, " ").trim();
    const needle = clean(match).toLowerCase();
    /** @param {string} s */
    const matches = s => cmd.prose || op === "rows" || s.toLowerCase().includes(needle);
    const records = "tr,li,article,[role=row],[role=listitem]";
    // Numeric identifiers must not select a longer number (e.g. 10 vs 100).
    /** @param {HTMLElement} row */
    function recordMatch(row) {
      const s = clean(row.innerText).toLowerCase();
      for (let i = s.indexOf(needle); i !== -1; i = s.indexOf(needle,i+1)) {
        if (/^\d/.test(needle) && /\d/.test(s[i-1] ?? "")) continue;
        if (/\d$/.test(needle) && /\d/.test(s[i+needle.length] ?? "")) continue;
        return true;
      }
      return false;
    }
    /** @param {number} ms */
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    // Never write refs into page markup. A replacement (even a clone) has no
    // entry. IDs are unique across sessions and never recycled in this document.
    const doc = /** @type {Document & {[k:symbol]:State}} */ (document);
    /** @type {State} */
    const state = doc[Symbol.for("pi-browse")] ??= { next: 1, views: new Map() };
    // The worker changes the view key after another session acts. Re-reading
    // even one unrelated line must not revive references from the old view.
    /** @type {WeakMap<Element, Entry>} */
    const nodes = state.views.get(session) ?? new WeakMap();
    state.views.set(session, nodes);
    const oldest = state.views.keys().next().value;
    if (oldest !== undefined && state.views.size > 64) state.views.delete(oldest);
    /** @param {Control} el */
    function name(el) {
      const ids = el.getAttribute("aria-labelledby")?.split(/\s+/) || [];
      const button = is(el,"input") && /^(submit|button|reset)$/.test(el.type);
      const text = el.matches("input,textarea,select") || el.isContentEditable || el.querySelector(controls)
        ? "" : clean(el.innerText);
      const label = clean(ids.map(id => {
        const target = rootOf(el).getElementById(id);
        // textContent includes hidden descendants, even other editors.
        const editor = "input,textarea,select,[contenteditable],[role=textbox]";
        if (!target || target.closest(editor) || target.querySelector(editor)) return "";
        return target.textContent;
      }).join(" ")) ||
        clean(el.getAttribute("aria-label")) ||
        clean(Array.from(el.labels || [], l => l.innerText.replace(el.innerText, "")).join(" "));
      if (label && text && label !== text) return label + " " + text;
      return label || text || clean(button ? el.value : el.alt || el.placeholder || el.title || el.name || el.id);
    }
    // A native control's null form (e.g. unmatched form=) is authoritative.
    // Only controls without a form property use their surrounding form.
    /** @param {Control} el */
    const owner = el => el.form === undefined ? el.closest("form") : el.form;
    /** @param {Control} el */
    function inputScope(el) {
      if (!is(el,"input") || !["text","search"].includes(el.type)) return "";
      const landmark = el.closest("header,nav,footer")?.localName;
      const table = el.ariaControlsElements?.some(node => node.matches("table,[role=grid],[role=table]"));
      return [landmark && "in=" + landmark, table && "controls=table"].filter(Boolean).join(" ");
    }
    /** @param {Control} el */
    const region = el => el.closest("details," + records);
    // Scope a deferred reveal to the same, previously hidden, empty text
    // input. No forms, values, password fields or unassociated siblings.
    /** @param {Control} el @param {Entry} entry */
    function adjacentInput(el,entry) {
      if (entry.region || entry.owner || !(is(el,"button") || (is(el,"input") && el.type === "button"))) return;
      const next = el.nextElementSibling;
      if (el.matches("[commandfor],[popovertarget]") || (el.hasAttribute("aria-controls") &&
          (el.ariaControlsElements?.length !== 1 || el.ariaControlsElements[0] !== next))) return;
      if (next && is(next,"input") && next.type === "text" && !next.form && !next.value &&
          !next.defaultValue && !password(next) && !disabled(next) && !next.readOnly) return next;
    }
    /** @param {Control} el @param {Entry} entry */
    function disclosure(el, entry) {
      const next = !entry.region && (entry.owner ?? el).nextElementSibling;
      if (next && is(next,"details") && !next.open) return next;
    }
    // A click can update a neighboring disclosure without opening it. Keep
    // only a change bit for the next readback, not hidden text or mutations.
    /** @param {Control} el @param {Entry} entry */
    function watchDisclosure(el, entry) {
      entry.takeChange?.();
      const panel = disclosure(el,entry);
      if (!panel) return;
      let changed = false;
      const observer = new MutationObserver(() => {
        changed = true;
        observer.disconnect();
      });
      observer.observe(panel,{subtree:true,childList:true,characterData:true});
      const take = () => {
        observer.disconnect();
        clearTimeout(timer);
        delete entry.takeChange;
        return changed ? panel : undefined;
      };
      const timer = setTimeout(take,2000);
      entry.takeChange = take;
    }
    /** @param {Element|null} el */
    const regionKey = el => JSON.stringify(el && ["id","data-key","data-id","aria-rowindex"].map(k=>el.getAttribute(k)));
    /** @param {Control} el */
    function identity(el, label = name(el)) {
      const row = el.closest(records);
      // fill accepts labels and values. Bind both, including unselected options;
      // selecting an existing option changes only the draft, not this mapping.
      const options = is(el,"select")
        ? Array.from(el.options, o => [o.value, o.label, o.matches(":disabled")]) : null;
      return JSON.stringify([el.ownerDocument.URL, el.localName, el.type, el.id, el.name, el.href, el.getAttribute("role"), el.matches(controls),
        el.getAttribute("command"), el.getAttribute("commandfor"), el.getAttribute("popovertarget"), el.getAttribute("popovertargetaction"),
        label, inputScope(el), options, owner(el)?.action, el.getAttribute("formaction"), el.getAttribute("aria-controls"), el.getAttribute("aria-current"),
        html(row) ? [row.id, row.dataset.id, row.dataset.key, row.getAttribute("aria-rowindex"), row.innerText] : null,
        el.checked, el.indeterminate, el.getAttribute("aria-checked"), el.getAttribute("aria-pressed")]);
    }
    // Bind explicit disclosure targets by node, not just id. A replacement
    // between see and click must not receive the old button's command.
    /** @param {Control} el */
    function overlay(el) {
      if (!el.matches("[commandfor],[popovertarget],[aria-controls]")) return;
      // Assigning the IDL property directly leaves commandfor="".
      const command = /** @type {Control & {commandForElement?:Element|null}} */ (el).commandForElement;
      const target = command ?? (is(el,"button") || is(el,"input") ? el.popoverTargetElement : null) ??
        (el.ariaControlsElements?.length === 1 ? el.ariaControlsElements[0] : null);
      if (html(target) && target.matches("dialog,[popover]")) return target;
    }
    /** @param {Control} el @param {Entry|undefined} entry */
    function sameControl(el, entry, key = identity(el)) {
      if (entry?.key !== key || !sameRegion(el,entry)) return false;
      const panel = overlay(el);
      return panel ? panel === entry.overlay?.deref() : !entry.overlay;
    }
    /** @param {Control} el @param {Entry} entry */
    function sameRegion(el, entry) {
      const box = region(el);
      return entry.root === rootOf(el) && entry.owner === owner(el) &&
        entry.region === box && entry.regionKey === regionKey(box);
    }
    // Don't cache passwords. For those fields only an empty/nonempty change is detectable.
    /** @param {Control} el */
    const password = el => el.type === "password" || /^(new|current)-password$/.test(el.autocomplete ?? "");
    /** @param {HTMLElement} el */
    const editingHost = el => el.isContentEditable && !el.parentElement?.isContentEditable;
    /** @param {Control} el */
    function draft(el) {
      if (is(el,"select")) return JSON.stringify(Array.from(el.selectedOptions, o => o.index));
      if (password(el)) return Boolean(el.value);
      return editingHost(el) ? el.innerHTML : el.value;
    }
    /** @param {Control} el @param {string} label */
    function reference(el, label) {
      const key = identity(el, label);
      const old = nodes.get(el);
      const value = draft(el);
      if (old && sameControl(el, old, key) && old.draft === value) return old.ref;
      const box = region(el);
      const id = "r" + state.next++;
      const target = overlay(el);
      nodes.set(el, { key, overlay:target && new WeakRef(target), root:rootOf(el), owner: owner(el), region:box, regionKey:regionKey(box), recheck:old?.recheck, draft: value, ref: id, published: false, fields: [] });
      return id;
    }
    /** @param {Element} el */
    const disabled = el => el.matches(":disabled") || el.closest('[inert],[aria-disabled=true]');
    /** @param {Control} el */
    const readonly = el => el.readOnly || el.getAttribute("aria-readonly") === "true";
    /** @param {Element} el */
    const visible = el => el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
    /** @type {Map<HTMLFormElement, Control[]>} */
    const formFields = new Map();
    // Native form ownership includes controls outside the form with form=.
    // Compare live controls, not FormData (which can trigger page listeners).
    /** @param {Control} el */
    function fields(el) {
      const form = owner(el);
      if (!form) return [];
      const known = formFields.get(form);
      if (known) return known;
      const live = Array.from(form.elements).filter(node => html(node))
        .filter(node => node.matches("input,textarea,select") && visible(node) && !disabled(node));
      // Editing hosts aren't in form.elements, but submit handlers can read them.
      for (const node of form.querySelectorAll("[contenteditable]")) {
        if (html(node) && editingHost(node) && visible(node) && !disabled(node)) live.push(node);
      }
      formFields.set(form, live);
      return live;
    }
    /** @param {Control} el */
    function observed(el) {
      const entry = nodes.get(el);
      return entry?.published && sameControl(el, entry) && entry.draft === draft(el);
    }
    /** @param {Control} el */
    function formCurrent(el) {
      const previous = nodes.get(el)?.fields;
      if (!previous) return false;
      formFields.clear(); // focus handlers may have changed the form
      const live = fields(el);
      return previous.length === live.length &&
        live.every((field, i) => previous[i] === field && observed(field));
    }
    /** @param {Element} line */
    function emptyLine(line) {
      const br = line.firstElementChild;
      return !line.hasChildNodes() || (line.childNodes.length === 1 && br?.matches("br") &&
        br.getAttributeNames().every(name => name === "class"));
    }
    /** @param {HTMLElement} el */
    function emptyEditor(el) {
      const block = el.firstElementChild;
      return emptyLine(el) || (el.childNodes.length === 1 && block?.matches("p,div") &&
        !block.hasAttributes() && emptyLine(block));
    }
    // Chrome inserts a paragraph per line in editors like Quill. innerText
    // adds paragraph spacing, and an empty paragraph uses a placeholder <br>.
    /** @param {HTMLElement} el */
    function editorText(el) {
      if (emptyLine(el)) return "";
      const lines = [];
      for (const node of el.childNodes) {
        if (!lines.length && isText(node)) lines.push(node.data);
        else if (html(node) && node.matches("p,div") && visible(node))
          lines.push(emptyLine(node) ? "" : node.innerText);
        else return el.innerText;
      }
      return lines.join("\n");
    }
    // A bare "text" followed by a fallback id is easy to mistake for
    // static prose. Make the interactive type discoverable without a label.
    /** @param {Control} el */
    function controlKind(el) {
      if (!el.matches(controls)) return "clickable";
      const role = el.getAttribute("role");
      if (role) return role;
      if (is(el,"input")) return el.type === "text" ? "text input" : el.type;
      return el.localName === "a" ? "link" : el.localName;
    }
    /** @param {Control} el @param {string} label */
    function describe(el, label) {
      const input = is(el,"input");
      const kind = controlKind(el);
      const parts = [`[${reference(el, label)}]`, kind, label];
      if (el.matches("input:is([type=checkbox],[type=radio])")) {
        parts.push(el.indeterminate ? "mixed" : el.checked ? "checked" : "unchecked");
      } else if (is(el,"select")) {
        parts.push(JSON.stringify(Array.from(el.selectedOptions, o => o.label).join(", ")));
        parts.push("options:" + Array.from(el.options, o => o.label).join("|"));
      } else if (is(el,"input") && el.type==="file") {
        parts.push(el.files?.length ? "selected" : "empty");
      } else if (password(el)) {
        parts.push(el.value ? "••••" : "empty");
      } else if (el.localName === "textarea" || (input && !/^(submit|button|reset|image|file)$/.test(el.type))) {
        parts.push(JSON.stringify(el.value));
      } else if (el.isContentEditable) {
        parts.push(JSON.stringify(editorText(el)));
      }
      if (el === revealed) parts.push("(newly visible)");
      parts.push(inputScope(el));
      if (disabled(el)) parts.push("disabled");
      if (readonly(el)) parts.push("readonly");
      if (is(el,"summary") && el.parentElement && is(el.parentElement,"details") &&
          el.parentElement.querySelector(":scope > summary") === el) {
        parts.push(el.parentElement.open ? "expanded" : "collapsed");
        if (op === "near" && !el.parentElement.open && !disabled(el))
          parts.push(el.parentElement === updated ? "(recently changed; click to expand)" : "(click to expand)");
      }
      if (el.required) parts.push("required");
      for (const attr of ["checked", "selected", "pressed", "expanded", "invalid"]) {
        if (el.hasAttribute("aria-" + attr)) parts.push(attr + "=" + el.getAttribute("aria-" + attr));
      }
      if (el.matches(":user-invalid") || el.validity?.customError)
        parts.push(password(el) ? "invalid" : clean(el.validationMessage));
      return parts.filter(Boolean).join(" ");
    }

    /** @param {string|undefined} id @param {Document|ShadowRoot} root @returns {HTMLElement|undefined} */
    function find(id, root = document) {
      if (!id) return;
      for (const node of root.querySelectorAll("*")) {
        if (nodes.get(node)?.ref === id && html(node) && (node.matches(controls) || pointerWidget(node))) return node;
        const child = node.shadowRoot ?? (is(node,"iframe") ? node.contentDocument : null);
        if (child) {
          const found = find(id,child);
          if (found) return found;
        }
      }
    }
    // showModal() makes the rest of that document inert, but Chrome still
    // allows .click() there. Collect native dialogs during the existing scan.
    /** @type {Map<Document, HTMLDialogElement[]>} */
    const modals = new Map();
    /** @param {Element} el @returns {Element|null} */
    function composedParent(el) {
      const root = rootOf(el);
      return el.assignedSlot ?? el.parentElement ?? ("host" in root ? root.host : null);
    }
    /** @param {Document} doc */
    function modal(doc) {
      const stack = modals.get(doc);
      if (!stack || stack.length === 1) return stack?.[0];
      // DOM order is not top-layer order. Chrome hit-tests the top dialog
      // (including its backdrop) even when no field has focus.
      let hit = doc.elementFromPoint(0,0);
      while (hit?.shadowRoot) {
        const child = hit.shadowRoot.elementFromPoint(0,0);
        if (!child || child === hit) break;
        hit = child;
      }
      for (; hit; hit = composedParent(hit)) {
        if (is(hit,"dialog") && stack.includes(hit)) return hit;
      }
      throw new PageError("Cannot identify the top modal.");
    }
    /** @param {Element} el */
    function inScope(el) {
      if (covered) return false;
      if (!modals.size) return true;
      for (;;) {
        const doc = el.ownerDocument;
        const active = modal(doc);
        if (active) {
          /** @type {Element|null} */
          let ancestor = el;
          while (ancestor && ancestor !== active) ancestor = composedParent(ancestor);
          if (!ancestor) return false;
        }
        if (doc === document) return true;
        const frame = doc.defaultView?.frameElement;
        if (!frame) return false;
        el = frame;
      }
    }

    // Evidence belongs to the document, not a session or a published ref.
    // Remember nodes, not their contents. Trusted input also covers a field
    // populated and cleared entirely between inspections.
    function watchEdits() {
      const edited = new WeakSet();
      document.addEventListener("input", event => {
        if (event.isTrusted) edited.add(event.composedPath()[0]);
      }, true);
      return edited;
    }
    const drafts = state.drafts ??= watchEdits();
    /** @param {HTMLElement} el */
    function editorDraft(el) {
      if (is(el,"textarea")) return el.readOnly ? el.value !== el.defaultValue : !!(el.value || el.defaultValue);
      if (is(el,"input")) {
        if (["button","hidden","reset","submit","image"].includes(el.type)) return false;
        if (["checkbox","radio"].includes(el.type)) return el.checked !== el.defaultChecked;
        if (el.type === "range" || el.type === "color" || (el.readOnly && el.type !== "file")) {
          // Let Chrome compute the pristine value (including implicit range
          // midpoints, step rounding and color normalization) off the page.
          const pristine = document.createElement("input");
          for (const name of ["min","max","step","multiple","alpha","colorspace","value","type"]) {
            const attr = el.getAttribute(name);
            if (attr !== null) pristine.setAttribute(name, attr);
          }
          return el.value !== pristine.value;
        }
        return !!(el.value || el.defaultValue);
      }
      return editingHost(el) && !!el.innerHTML;
    }
    // Check even invisible editors and closed roots. Emptying prefilled text or
    // returning a script-initialized dropdown to its default is still an edit.
    /** @param {HTMLElement} el */
    function possibleDraft(el) {
      if (el.matches("iframe,frame") || drafts.has(el)) return true;
      if (is(el,"select")) {
        const single = !el.multiple && el.size <= 1;
        if (single && state.selections?.get(el) !== el.selectedOptions.item(0)) return true;
        const options = Array.from(el.options);
        // Disabled selects still implicitly select the first enabled option.
        const implicit = single && !options.some(o => o.defaultSelected)
          ? options.find(o => !o.disabled && !o.closest("optgroup[disabled]")) : undefined;
        return options.some(o => o.selected !== (o.defaultSelected || o === implicit));
      }
      return editorDraft(el);
    }
    let draftRisk = false;
    /** @param {HTMLElement} el */
    function guardElement(el) {
      if (op === "close") draftRisk ||= possibleDraft(el);
      else if (!drafts.has(el) && editorDraft(el)) drafts.add(el);
      return el.shadowRoot ?? globalThis.chrome?.dom?.openOrClosedShadowRoot(el);
    }
    // Never issue refs into closed roots.
    /** @param {ShadowRoot} root @returns {boolean} */
    function opaqueModal(root) {
      if (root.querySelector("dialog:modal")) return true;
      for (const el of root.querySelectorAll("*")) {
        const child = html(el) && guardElement(el);
        if (child && opaqueModal(child)) return true;
      }
      return false;
    }
    let covered = false;
    // Visible controls are observations, not evidence of an HTTP access restriction.
    const signals = new Set();
    /** @param {string} text */
    const report = text => signals.size ? text + "\nVisible: " + [...signals].join(", ") + "." : text;
    function scanGuards() {
      signals.clear();
      modals.clear();
      // An existing tab may have loaded before network observation started.
      // Headings and alerts are page content, not HTTP status codes.
      const navigation = /** @type {PerformanceNavigationTiming | undefined} */ (performance.getEntriesByType("navigation")[0]);
      if (navigation?.responseStatus === 403 || navigation?.responseStatus === 429) return true;
      /** @param {Document|ShadowRoot} root */
      function visit(root) {
        for (const node of root.querySelectorAll("*")) {
          if (!html(node)) continue;
          const nested = guardElement(node);
          if (nested?.mode === "closed" && opaqueModal(nested)) covered = true;
          if (op !== "close" && is(node,"select") && !node.multiple && node.size <= 1) {
            // Markup defaults alone miss a script-prefilled selection later
            // edited back to the implicit first option. Remember node identity.
            const initial = state.selections ??= new WeakMap();
            if (!initial.has(node)) initial.set(node,node.selectedOptions.item(0));
          }
          if (!node.shadowRoot && !node.matches("iframe,input,[data-sitekey],dialog[open]")) continue;
          if (is(node,"dialog") && node.matches(":modal")) {
            const doc = node.ownerDocument;
            const stack = modals.get(doc) ?? [];
            stack.push(node);
            modals.set(doc,stack);
          }
          if (node.shadowRoot) visit(node.shadowRoot);
          if (!visible(node)) continue;
          if (is(node,"iframe")) {
            // A frame's title is descriptive, not proof of verification.
            const src = URL.parse(node.getAttribute("src") ?? "", node.baseURI);
            if (!node.hasAttribute("srcdoc") && src?.protocol === "https:" && (
              (["www.google.com", "www.recaptcha.net"].includes(src.hostname) &&
                /^\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)$/.test(src.pathname) &&
                (src.pathname.endsWith("/bframe") || src.searchParams.get("size") !== "invisible")) ||
              (src.hostname === "challenges.cloudflare.com" && src.pathname.startsWith("/cdn-cgi/challenge-platform/")) ||
              (src.hostname === "newassets.hcaptcha.com" && src.pathname.startsWith("/captcha/") &&
                ["checkbox", "challenge"].includes(new URLSearchParams(src.hash.slice(1)).get("frame") ?? ""))
            )) signals.add("verification frame");
            if (node.contentDocument) visit(node.contentDocument);
          }
          if (node.matches('input[autocomplete="one-time-code"]')) signals.add("one-time-code input");
          if (node.getAttribute("data-sitekey")?.trim() && node.getAttribute("data-size") !== "invisible")
            signals.add("data-sitekey element");
        }
      }
      visit(document);
      return false;
    }
    const halt = "STOP: HTTP 403/429 on the main document. Leave the page intact; ask the user to check access. Do not retry.";
    const confirm = cmd.phase === "confirm";
    const blocked = scanGuards();
    if (covered && !confirm) return {error:"Inaccessible modal; close it manually before continuing."};
    if (blocked && op !== "see" && op !== "rows" && op !== "near" && !(confirm && op === "fill")) return {error:halt};
    // Preserve the receipt so batch records this step but sends no further input.
    /** @param {string} text */
    function afterInput(text) {
      const stopped = confirm ? blocked : scanGuards();
      return {text: stopped ? text + "\n" + halt : report(text)};
    }

    // The target may have disappeared in its click handler. Retain only a
    // short-lived receipt in the isolated document, never page markup/events.
    if (confirm && op === "click") {
      const receipt = state.click;
      if (receipt && receipt.session === session && receipt.ref === ref) {
        receipt.controller.abort();
        delete state.click;
        if (receipt.count === 1) return {text:report("Trusted click observed; effect unknown. Verify with see.")};
      }
      return {error:"Trusted click not confirmed. Effect unknown; inspect with see, do not replay."};
    }

    if (op === "close") return {text:"", safeToClose:!draftRisk && !!globalThis.chrome?.dom?.openOrClosedShadowRoot};
    if (op === "eval") return {text:""};
    const waitingControl = op === "wait" && value === "control";
    /** @type {HTMLDetailsElement|undefined} */
    let updated;
    /** @type {HTMLInputElement|undefined} */
    let revealed;
    let checked = false, controlFound = false, newRow = false;
    let viewportTop = 0;
    let sliceEnd = offset + limit;
    let denseResults = false;
    const pager = state.pager?.session === session && state.pager.ref === cmd.checkRef ? state.pager : undefined;
    /** @param {Control} [anchor] @param {HTMLElement} [paragraph] @returns {string} */
    function snapshot(anchor, paragraph) {
      const viewport = op === "scroll" ? document.createRange() : undefined;
      const prose = !!paragraph || !!viewport || (op === "see" && cmd.prose);
      // Lost replies require an unfiltered inspection, including background
      // form state. The action guard still applies to every published ref.
      /** @param {Document} doc */
      const scope = doc => (!prose && cmd.recoveryPrefix === undefined && modal(doc)) || doc.body;
      const reading = !prose && (op === "see" || op === "rows" || op === "near");
      /** @type {string[]} */
      const lines = [], feedback = [];
      /** @type {Map<number, Control>} */
      const candidates = new Map();
      // Long lists of actions otherwise repeat in every model turn, even
      // via read (where controls are deliberately never described).
      const previewFloor = 850, sample = 10, dense = 4 * sample;
      const overview = !paragraph && (op === "see" || op === "rows") && !cmd.checkRef &&
        cmd.recoveryPrefix === undefined && (!prose || (!needle && !offset));
      /** @type {Map<Element, Map<Element, number>>} */
      const lists = new Map();
      // Keep the task's controls ahead of site-wide navigation. Defer
      // whole landmarks, not individual fields separated from their labels.
      const main = reading && op === "see" ? document.querySelector("main,[role=main]") : null;
      /** @type {HTMLElement[]} */
      const navigation = [];
      let defer = html(main) && (visible(main) || (getComputedStyle(main).display === "contents" &&
        Array.from(main.children).some(visible)));
      /** @type {Control|undefined} */
      let previousTarget;
      let line = "";
      function flush() {
        const s = clean(line);
        if (s && (paragraph || matches(s))) lines.push(s);
        line = "";
      }
      /** @param {Control} el */
      function walk(el, inRecord = false) {
        if (controlFound || el.matches("script,style,noscript,template")) return;
        if ((viewport || paragraph) && el.matches("iframe,frame,[contenteditable]")) return;
        if (defer && el.ownerDocument === document && el.matches("header,nav,[role=banner],[role=navigation]") &&
            !el.contains(main) && !el.closest("main,[role=main],article,section,form,dialog")) {
          navigation.push(el);
          return;
        }
        if (anchor && el !== anchor) {
          // Stay inside this one record, even for nested lists and shared
          // forms. Never expand a nearby read into prefilled drafts.
          if (el.matches(records) && el !== region(anchor)) return;
          if (el.matches("iframe,frame,[contenteditable]")) return;
          if (el.matches("textarea,select,input:not([type=button],[type=submit],[type=reset])") &&
              (el.value || el.checked) && !observed(el)) return;
        }
        // Read rendered text nodes, never control labels/values. Focusable
        // containers (including code viewers) are not necessarily inputs.
        if (overview && el.matches("button,[role=button],input[type=button]") && visible(el)) {
          const row = region(el);
          if (row?.parentElement && row.matches(records)) {
            const siblings = lists.get(row.parentElement) ?? new Map();
            siblings.set(row, -1);
            lists.set(row.parentElement, siblings);
          }
        }
        if (prose && el.matches("button,[role=button],[role=textbox],[role=searchbox],[role=combobox],[role=spinbutton]")) return;
        const style = getComputedStyle(el);
        const display = style.display;
        if (display !== "contents" && !visible(el)) return;
        if (waitingControl && (el.matches(controls) || pointerWidget(el,style))) {
          // Never call describe/reference while waiting: detecting a control
          // must neither reveal its value nor authorize an unseen write.
          if (!disabled(el) && visible(el) && (matches(name(el)) || controlKind(el) === needle))
            controlFound = true;
        }
        if (!reading && (el.matches("input,textarea,select") || el.isContentEditable)) return;
        const record = op === "rows" && el.matches(records);
        if (record) {
          flush();
          inRecord = recordMatch(el);
          if (inRecord) {
            if (pager && is(el,"tr") && el.parentElement?.localName === "tbody" &&
                el.closest("table") === pager.table.deref() && !pager.rows.has(el)) newRow = true;
            const index = el.getAttribute("aria-rowindex") ?? (is(el,"tr") ? el.rowIndex + 1 : null);
            lines.push(index === null ? "— record —" : "— row " + index + " —");
          }
        }
        const include = op !== "rows" || inRecord;
        // Mark the source of a local receipt without interpreting it as
        // success. Keep the exact visible message separate from the submit.
        if (anchor && is(el,"output") && !el.childElementCount && !el.isContentEditable &&
            el.form && el.form === owner(anchor) && !el.matches(controls)) {
          const message = clean(el.innerText);
          if (message && matches(message)) feedback.push("Form output: " + message);
          return;
        }
        // Surface explicit feedback even when it follows thousands of list rows.
        if (include && !prose && op === "see" && el.matches("output,[role=alert],[role=status]") && !el.querySelector(controls)) {
          const message = clean(el.innerText);
          if (message && matches(message)) feedback.push(message);
          return;
        }
        const control = include && reading && (el.matches(controls) || pointerWidget(el,style));
        const block = control || el.localName === "br" || !display.startsWith("inline") && display !== "contents";
        if (control) {
          const label = name(el);
          if (clean(line) === label && el.labels?.length) line = "";
          flush();
          // describe can rotate the ref when a draft or control changes.
          // Only the original node, not a neighbouring timer, counts as seen.
          if (cmd.checkRef && nodes.get(el)?.ref === cmd.checkRef) previousTarget = el;
          const description = describe(el, label);
          if (matches(description)) {
            candidates.set(lines.length, el);
            lines.push(description);
          }
          if (el.matches("input,textarea,select") || (!el.shadowRoot && !el.querySelector(controls) && !is(el,"iframe"))) return;
        } else if (block) flush();
        const heading = include && !viewport && (reading || prose) && el.matches("h1,h2,h3,h4,h5,h6,[role=heading]");
        const before = lines.length;
        if (heading) line += "# ";
        const closed = is(el,"details") && !el.open;
        if (is(el,"iframe")) {
          const body = el.contentDocument && scope(el.contentDocument);
          if (body) walk(body, inRecord);
          return;
        }
        const children = is(el,"slot") && el.assignedNodes().length ? el.assignedNodes({flatten:true})
          : (el.shadowRoot ?? el).childNodes;
        for (const node of children) {
          if (closed && !(html(node) && node.localName === "summary")) continue;
          if (include && !waitingControl && isText(node)) {
            if (viewport) {
              if (!node.data.trim()) { line += " "; continue; }
              viewport.selectNodeContents(node);
              const r = viewport.getBoundingClientRect();
              if (!r.width || !r.height || r.bottom <= viewportTop || r.top >= innerHeight || r.left >= innerWidth || r.right <= 0) continue;
            }
            line += node.data;
          }
          else if (html(node)) walk(node, inRecord);
        }
        if (block) flush();
        if (overview && block && el.parentElement) {
          const siblings = lists.get(el.parentElement);
          if (siblings?.has(el)) siblings.set(el, lines.length);
        }
        // A heading may itself be a permalink. Include its definition as
        // prose, not clickable refs or form values, without following it.
        if (heading && reading && op === "see" && needle && lines.length > before &&
            !el.closest("form,nav,[role=navigation],[contenteditable]")) {
          const next = el.nextElementSibling;
          if (html(next) && is(next,"p")) {
            const text = snapshot(undefined,next);
            if (text) lines.push(text.length > 480 ? text.slice(0,480) + "…" : text);
          }
        }
      }
      if (paragraph) {
        walk(paragraph);
        flush();
        return lines.join(" ");
      }
      const title = clean(document.title);
      if (op === "see" && title && matches(title)) feedback.push(title);
      if (anchor) {
        const prior = nodes.get(anchor);
        if (anchor.matches("input,select,textarea,[contenteditable]") && !observed(anchor))
          throw new PageError("Field changed.");
        const box = region(anchor);
        if (!prior?.published || !connected(anchor) || !visible(anchor) || !sameRegion(anchor,prior))
          throw new PageError("Target region changed.");
        // Read the addressed record or disclosure, never adjacent rows or a
        // whole parent form. Outside a record, only surface form feedback.
        if (html(box) && inScope(box) && (is(box,"details") || box.id || box.hasAttribute("data-key") || box.hasAttribute("data-id"))) {
          walk(box);
        } else {
          walk(anchor);
          // Timing and proximity alone cannot authorize a write or a
          // label read. Require the opener to explicitly own this field.
          if (revealed && anchor.ariaControlsElements?.length === 1 &&
              anchor.ariaControlsElements[0] === revealed && !revealed.labels?.length &&
              !revealed.hasAttribute("aria-labelledby")) walk(revealed);
          else if (revealed) feedback.push("Newly visible text input; see for ref.");
          // A neighboring disclosure may contain a receipt or diagnostics.
          // Expose only its visible summary, never its collapsed contents.
          const summary = disclosure(anchor,prior)?.querySelector(":scope > summary");
          if (summary && html(summary) && inScope(summary)) walk(summary);
          for (const status of prior.owner?.querySelectorAll("output,[role=alert],[role=status]") ?? []) {
            if (html(status) && inScope(status) && region(status) === box && visible(status) &&
                !status.querySelector(controls + "," + records) && !status.matches(controls)) {
              const message = clean(status.innerText);
              if (message && matches(message)) feedback.push(is(status,"output") ? "Form output: " + message : message);
            }
          }
        }
      } else if (document.body) {
        walk(scope(document));
        defer = false;
        for (const el of navigation) walk(el);
      }
      flush();
      if (cmd.prose && needle) {
        // Search rendered prose before paging. Bound the context on both sides:
        // a single code block may be longer than the entire transport window.
        const text = feedback.concat(lines).join("\n");
        // Index the original string: case-folding can change UTF-16 length.
        const literal = clean(match).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        let result = "", end = 0;
        for (const hit of text.matchAll(new RegExp(literal, "giu"))) {
          const i = hit.index;
          const start = Math.max(end, i-360);
          if (start > end) result += (end ? "\n" : "") + "…";
          end = Math.min(text.length, i+hit[0].length+1100);
          result += text.slice(start,end);
          if (result.length > offset+limit) break;
        }
        if (end && end < text.length) result += "…";
        return result || "(no matching prose)";
      }
      // A broad match or continuation can be as large as the original
      // page. Count distinct rendered boundaries, not buttons: filtered-out
      // siblings end at the same line. Never crop reconciliation reads.
      const boundaries = new Set();
      for (const siblings of lists.values()) {
        if (siblings.size < dense) continue;
        const ends = new Set(siblings.values());
        ends.delete(-1);
        if (ends.size < dense) continue;
        denseResults = true;
        let count = 0;
        // Do not split off a short tail just to save a few lines.
        for (const end of ends) {
          if (++count >= sample && ends.size - count >= sample) boundaries.add(end);
        }
      }
      // Accumulate only a contiguous prefix of the same control line. A gap,
      // changed description or new draft cannot authorize an unseen suffix.
      let pos = feedback.reduce((sum, s) => sum + s.length + 1, 0);
      for (const [index, line] of lines.entries()) {
        if (pos >= sliceEnd) break;
        if (pos >= offset + previewFloor && boundaries.has(index)) {
          sliceEnd = pos;
          break;
        }
        const el = candidates.get(index);
        if (el && pos + line.length > offset) {
          const entry = nodes.get(el);
          if (!entry) throw new PageError("Control disappeared.");
          const prefix = entry.partial?.line === line ? entry.partial.end : 0;
          const end = sliceEnd - pos;
          if (offset <= pos + prefix && end > prefix) {
            if (end >= line.length) {
              entry.published = true;
              // An automatic readback may show NEW controls, but cannot
              // re-arm the clicked control itself for a second submission.
              if (!anchor) entry.recheck = false;
              else if (el === previousTarget) entry.recheck = true;
              if (el === previousTarget) checked = true;
              entry.fields = fields(el);
              entry.partial = undefined;
            } else entry.partial = { line, end };
          }
        }
        pos += line.length + 1;
      }
      return feedback.concat(lines).join("\n");
    }
    // A pager can replace all of its buttons on each turn. Only inspect a
    // numeric marker on the original navigation landmark and original table.
    /** @param {HTMLElement} nav @param {Element} table */
    function pageNumber(nav, table) {
      if (!connected(nav) || !visible(nav) || !connected(table) || !visible(table)) return;
      const markers = nav.querySelectorAll('[aria-current="page"]');
      const marker = markers[0];
      if (markers.length !== 1 || !html(marker) || !visible(marker) || marker.childElementCount ||
          !is(marker,"button") || marker.type !== "button" || marker.form || marker.isContentEditable ||
          marker.closest("nav") !== nav || marker.ariaControlsElements?.length !== 1 ||
          marker.ariaControlsElements[0] !== table) return;
      const n = marker.innerText.trim();
      if (/^[1-9]\d{0,8}$/.test(n)) return n;
    }
    /** @param {Pager} prior */
    function currentPage(prior) {
      const nav = prior.nav.deref(), table = prior.table.deref();
      return nav && table && pageNumber(nav,table) === prior.next;
    }
    if (op === "see" || op === "rows" || op === "near") {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20000)
        return { error: "Use offset >= 0 and limit 1..20000." };
      if (op === "near" && blocked) return {text:halt, checked:false, stopped:true, complete:false};
      const anchor = op === "near" ? find(ref) : undefined;
      // After a click, the opener can be behind its own modal. Only read
      // prose from the exact newly opened panel. Do not inspect neighboring
      // forms, publish its refs, or clear a covered opener's write barrier.
      const entry = anchor && cmd.checkRef === ref && !needle && !offset ? nodes.get(anchor) : undefined;
      const reveal = entry?.reveal;
      if (entry) delete entry.reveal;
      const field = reveal?.node.deref();
      if (anchor && entry?.recheck && field && reveal && observed(anchor) && inScope(anchor)) {
        // Wait only for this node, without refreshing or repeating the click.
        while (Date.now() < reveal.until && adjacentInput(anchor,entry) === field && !visible(field))
          await sleep(75);
        if (!samePage()) return {error:"Page changed during reveal. Use see."};
        if (scanGuards()) return {text:halt,checked:false,stopped:true,complete:false};
        if (observed(anchor) && adjacentInput(anchor,entry) === field && visible(field) && inScope(field))
          revealed = field;
      }
      updated = entry?.takeChange?.();
      const panel = entry?.opening && entry.overlay?.deref();
      if (entry) delete entry.opening;
      let preview = "";
      if (anchor && panel && observed(anchor) && connected(panel) && visible(panel) &&
          inScope(panel) && panel.matches(":modal,:popover-open")) {
        const message = snapshot(undefined,panel);
        if (message) preview = (panel.matches(":modal") ? "Modal: " : "Popover: ") + message;
      }
      if (anchor && !inScope(anchor)) {
        if (preview) return {text:preview.length > limit ? preview.slice(0,limit) + "…" : preview,
          checked:false, stopped:false, complete:false};
        return {error:"Target behind modal; use see."};
      }
      if (op === "near" && !anchor) {
        if (pager && pager.ref === ref && !needle && !offset) {
          const text = "Page marker: " + pager.number + " → " + pager.next + ".";
          if (currentPage(pager) && text.length <= limit)
            return {text,checked:false,stopped:false,complete:false};
          delete state.pager;
        }
        return {error:"Original control unavailable. Use see."};
      }
      const all = snapshot(anchor) + (preview ? "\n" + preview : "");
      const end = sliceEnd;
      let more = end < all.length ? `\n… more: ${op} offset=${end}${needle ? " (same match)" : ""}` : "";
      if (more && denseResults) more += "; rows(match) searches across this list";
      let complete = offset === 0 && !more;
      if (!more && cmd.recoveryPrefix && op === "see" && !needle && !cmd.prose && offset > 0) {
        if (offset < all.length && crypto.subtle) {
          const prefix = new Uint16Array(offset);
          for (let i=0;i<offset;i++) prefix[i]=all.charCodeAt(i);
          const digest = await crypto.subtle.digest("SHA-256",prefix);
          const hash = Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
          complete = hash === cmd.recoveryPrefix && samePage();
        }
        if (!complete) more = "\n… more: see offset=0 (page changed or prefix unverified)";
      }
      const slice = all.slice(offset,end) + more || (all ? "(end)" : needle ? "(no match)" : "(empty)");
      const stopped = blocked || (!!cmd.recoveryPrefix && scanGuards());
      // A marker alone cannot authorize anything. Require a complete explicit
      // inspection of a newly rendered row of that same table, once.
      if (pager && op === "rows") {
        delete state.pager;
        if (!stopped && complete && newRow && currentPage(pager)) checked = true;
      }
      return { text: stopped ? halt + "\n" + slice : report(slice), checked, stopped, complete };
    }
    if (op === "wait") {
      const delay = cmd.match === undefined ? Number(value) : 0;
      if (!needle && !(Number.isInteger(delay) && delay >= 1 && delay <= 5000))
        return { error: "wait requires match or value=1..5000 ms." };
      const until = performance.now() + (delay || 5000);
      while (true) {
        if (!samePage()) return { error: "Page changed during wait." };
        if (scanGuards()) return {error:halt};
        const remaining = until - performance.now();
        if (remaining <= 0) {
          if (delay) return { text: report(`Waited ${delay} ms.`) };
          break;
        }
        if (!delay) {
          const text = snapshot();
          if (controlFound) return { text: report("Visible enabled control found.") };
          if (text) return { text: report("Text found.") };
        }
        await sleep(Math.min(250, Math.ceil(remaining)));
      }
      return { error: waitingControl ? "Timed out waiting for visible enabled control." : "Timed out waiting for text." };
    }

    /** @param {Element} [anchor] */
    async function scroll(anchor) {
      const dy = Number(value);
      if (!Number.isInteger(dy) || !dy || Math.abs(dy)>10000) return {error:"Use ±1..10000 pixels."};
      let scroller = anchor ?? null;
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight &&
        /auto|scroll/.test(getComputedStyle(scroller).overflowY))) {
        scroller = composedParent(scroller);
      }
      scroller ??= (anchor?.ownerDocument ?? document).scrollingElement;
      if (!scroller || !inScope(scroller)) return {error:"No accessible scroll target. Use see."};
      if (cmd.phase === "scrollReady") return {text:document.hidden ? "hidden" : "visible"};
      const before = scroller.scrollTop;
      const animate = !anchor && !document.hidden;
      if (animate) {
        // A complete document can still be a short loading shell. Wait for
        // room before dispatching once; never fight manual scrolling.
        const deadline = performance.now() + 2600;
        while (dy > 0 && scroller.scrollHeight - scroller.clientHeight - before < Math.min(dy,innerHeight) &&
            performance.now() < deadline) {
          await sleep(120);
          if (!samePage() || document.hidden || scroller !== document.scrollingElement || scroller.scrollTop !== before)
            return {error:"Scroll target changed. Use see."};
          if (scanGuards()) return {error:halt};
          if (!inScope(scroller)) return {error:"Modal opened. Use see."};
        }
      }
      // One native animation crosses intermediate lazy-load sentinels.
      scroller.scrollBy({top:dy,behavior:animate ? "smooth" : "instant"});
      if (animate) await sleep(1450);
      const moved = scroller.scrollTop-before;
      const visibility = scroller.ownerDocument.hidden ? " Hidden tab; lazy loading may need activate(tab)." : "";
      const receipt = "Scrolled " + moved + "px; verify loaded content." + visibility;
      if (!animate || visibility || !samePage()) return {text:report(receipt)};
      if (scanGuards()) return {text:receipt + "\n" + halt};
      // Include newly crossed rows even if the final viewport overshot them.
      viewportTop = Math.min(0,innerHeight-moved);
      const excerpt = snapshot().slice(0,Math.min(cmd.limit ?? 1000,20000));
      return {text:report(excerpt ? receipt + "\n" + excerpt : receipt)};
    }
    if (op === "scroll" && ref === undefined) return scroll();

    const el = find(ref);
    if (!html(el)) return { error: blocked ? halt : "Unknown ref; use see." };
    const entry = nodes.get(el);
    if (!confirm && !inScope(el)) return {error:"Target behind modal; use see."};
    const current = () => connected(el) && samePage() && visible(el) && inScope(el) &&
      sameControl(el, entry);
    if (confirm && op === "upload") {
      const receipt = state.upload;
      delete state.upload;
      if (!cmd.trusted || !entry?.published || !current() || !is(el,"input") ||
          !receipt || receipt.session !== session || receipt.ref !== ref || receipt.signal.aborted ||
          receipt.node.deref() !== el || receipt.changes !== 1 || el.files?.length !== 1 || el.files[0].name !== value)
        return {error:"Trusted selection unconfirmed. Check the page; do not repeat."};
      entry.draft = draft(el);
      return afterInput("Trusted file selection observed; server upload not confirmed. Use within 10 min and before host exit.");
    }
    const needsEdit = value === "" || (is(el,"input") && el.type === "email");
    if (confirm) {
      const edit = entry?.trustedEdit;
      if (entry) delete entry.trustedEdit;
      if (op !== "fill" || !cmd.trusted || !entry?.published || !current() ||
          !(is(el,"input") || is(el,"textarea")) || password(el) || el.value !== value ||
          (needsEdit && (!edit?.seen || edit.signal.aborted)))
        return {error:blocked ? halt : "Trusted fill not confirmed. Use see before continuing."};
      entry.draft = draft(el);
      return afterInput("Field value verified.");
    }
    if (!entry?.published || !current() || entry.draft !== draft(el)) return { error: "Unknown, hidden or stale ref; use see." };
    if (op === "shot") {
      const r = el.getBoundingClientRect();
      if (el.ownerDocument !== document || window.visualViewport?.scale !== 1 ||
          r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight ||
          r.width < 1 || r.height < 1)
        return {error:"Need a control fully inside the main viewport."};
      // Sample inside the edges as well as the centre, including overlays
      // above a shadow host. This is a crop, not a redaction boundary.
      for (const dx of [0.1,0.5,0.9]) for (const dy of [0.1,0.5,0.9]) {
        const x = r.left+r.width*dx, y = r.top+r.height*dy;
        let node = el;
        for (;;) {
          const root = rootOf(node);
          const hit = root.elementFromPoint(x,y);
          if (!hit || !node.contains(hit)) return {error:"Covered target. Inspect with see."};
          if (!("host" in root)) break;
          if (!html(root.host)) return {error:"Unsupported shadow host."};
          node = root.host;
        }
      }
      // Fractional desktop scaling may shift a centered control by a
      // subpixel when Chrome captures it. Bind both reads and the clip to
      // the same device pixel; size, scroll and DPR must still match exactly.
      /** @param {number} n */
      const pixel = n => Math.round(n*devicePixelRatio)/devicePixelRatio;
      return {text:JSON.stringify({hidden:document.hidden,x:pixel(r.left+scrollX),y:pixel(r.top+scrollY),
        width:r.width,height:r.height,dpr:devicePixelRatio,scrollX,scrollY})};
    }
    if (entry.recheck) return {error:"Already dispatched. Inspect with see or rows before acting again; do not repeat a submission."};
    if (disabled(el)) return { error: "Control disabled." };
    const changed = { error: "Form changed or fields not observed. Read the form with see before acting." };
    if (op === "scroll") return scroll(el);
    if (op === "upload") {
      if (!is(el,"input") || el.type!=="file" || el.files?.length || !value || !ref || el.webkitdirectory)
        return {error:"Need an empty file input and one staged file."};
      if (cmd.trusted) {
        if (cmd.phase === "verifyUpload") {
          const receipt = state.upload;
          if (!receipt || receipt.session !== session || receipt.ref !== ref || receipt.signal.aborted ||
              receipt.node.deref() !== el || receipt.changes) return {error:"Upload target changed. Use see."};
          return {text:"Ready."};
        }
        const ticket = crypto.getRandomValues(new Uint32Array(4)).join("-");
        const receipt = state.upload = {ticket,node:new WeakRef(el),session,ref,changes:0,signal:AbortSignal.timeout(10_000)};
        el.addEventListener("change",event=>{ if (event.isTrusted) receipt.changes++; },
          {capture:true,signal:receipt.signal});
        return {text:ticket};
      }
      if (typeof cmd.file !== "string") return {error:"Need staged bytes."};
      const transfer = new DataTransfer();
      const bytes = Uint8Array.from(atob(cmd.file), c=>c.charCodeAt(0));
      transfer.items.add(new File([bytes],value));
      el.files = transfer.files;
      el.dispatchEvent(new Event("input",{bubbles:true,composed:true}));
      if (scanGuards()) return {error:halt};
      if (current()) el.dispatchEvent(new Event("change",{bubbles:true}));
      if (!current() || el.files?.[0]?.name !== value || el.files[0].size !== bytes.length)
        return {error:"File selection not confirmed; check page before retrying."};
      return {text:"File selected; server upload not confirmed."};
    }
    if (op === "click" && (!cmd.trusted || cmd.phase === "armClick")) {
      watchDisclosure(el,entry);
      const field = adjacentInput(el,entry);
      entry.reveal = field && !visible(field) ? {node:new WeakRef(field),until:Date.now()+1800} : undefined;
      const panel = entry.overlay?.deref();
      entry.opening = !!panel && !panel.matches(":modal,:popover-open") && !visible(panel);
    }
    if (cmd.trusted || op === "hover" || op === "drag") {
      /** @param {HTMLElement} node */
      function point(node) {
        if (!connected(node) || !inScope(node) || !observed(node) || disabled(node)) throw new PageError("Stale target.");
        const r = node.getBoundingClientRect();
        let x = r.left+r.width/2, y = r.top+r.height/2;
        for (;;) {
          const root = rootOf(node);
          const hit = root.elementFromPoint(x,y);
          if (!hit || !node.contains(hit)) return undefined;
          if (hit !== node && hit.closest(controls) !== node && !(html(node) && pointerWidget(node))) return undefined;
          if ("host" in root) {
            if (!html(root.host)) throw new PageError("Unsupported shadow host.");
            node = root.host;
          } else if (root === document) return {x,y};
          else {
            const frame = root.defaultView?.frameElement;
            if (!html(frame)) throw new PageError("Frame unavailable.");
            if (getComputedStyle(frame).transform !== "none") throw new PageError("Cannot target a transformed frame.");
            const box = frame.getBoundingClientRect();
            x += box.left + frame.clientLeft;
            y += box.top + frame.clientTop;
            node = frame;
          }
        }
      }
      if ((op === "click" || op === "press") && !formCurrent(el)) return changed;
      const keyboard = op === "press" || op === "fill";
      if (keyboard) {
        if (op === "fill" && (typeof value !== "string" || readonly(el) || password(el) ||
            !(is(el,"textarea") || is(el,"input") && /^(text|search|tel|url|email)$/.test(el.type)) ||
            (value === "" && (!is(el,"input") || !el.value))))
          return {error:"Trusted fill requires a writable text field."};
        const verifying = cmd.phase === "verifyKeyboard";
        if (!verifying) {
          el.focus();
          if (scanGuards()) return {error:halt};
        }
        if (!current() || !observed(el) || rootOf(el).activeElement !== el || disabled(el) ||
            (op === "press" && !formCurrent(el))) return changed;
        if (op === "fill" && (is(el,"textarea") || is(el,"input"))) {
          if (readonly(el) || password(el)) return changed;
          if (!verifying) el.select();
          // Chrome exposes no selection offsets for email; compare the selected display text.
          if (el.type === "email" ? el.ownerDocument.getSelection()?.toString() !== el.value :
              el.selectionStart !== 0 || el.selectionEnd !== el.value.length) return changed;
          if (needsEdit && !verifying) {
            const edit = {seen:false,signal:AbortSignal.timeout(10_000)};
            entry.trustedEdit = edit;
            el.addEventListener("input", event => {
              edit.seen = event.isTrusted && el.value === value;
            }, {capture:true, once:true, signal:edit.signal});
          }
        }
      }
      const start = point(el);
      if (!start) return {error:"Covered target. Inspect the page with see."};
      if (cmd.phase === "armClick" && op === "click" && ref) {
        state.click?.controller.abort();
        const controller = new AbortController();
        const receipt = state.click = {session,ref,count:0,controller};
        el.addEventListener("click", event => {
          if (event.isTrusted) { receipt.count++; entry.recheck = true; }
        }, {
          capture:true, signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10_000)])
        });
      }
      if (op === "drag") {
        const to = find(value);
        if (!to) return {error:"Use target ref as value."};
        const end = point(to);
        if (!end) return {error:"Covered drop target. Inspect the page with see."};
        return {text:JSON.stringify({...start,toX:end.x,toY:end.y,hidden:document.hidden})};
      }
      return {text:JSON.stringify({...start,hidden:document.hidden,focused:keyboard && connected(el,true)})};
    }
    if (op === "click") {
      if (!formCurrent(el)) return changed;
      /** @type {{event?:MouseEvent}} */
      const captureResult = {};
      delete state.pager;
      const nav = is(el,"button") && el.type === "button" && !el.form && el.matches('[role="link"]')
        ? el.closest("nav") : null;
      const target = nav && el.ariaControlsElements?.length === 1 ? el.ariaControlsElements[0] : null;
      const table = target && is(target,"table") ? target : null;
      const number = nav && table && pageNumber(nav,table);
      const rows = number && table && new WeakSet(table.rows);
      /** @param {MouseEvent} e */
      const capture = e => { captureResult.event = e; };
      el.addEventListener("click", capture, true);
      try { el.click(); } finally { el.removeEventListener("click", capture, true); }
      // A modal-only see may release the tab barrier so its controls
      // can be used. It must not re-arm the opener hidden underneath.
      entry.recheck = true;
      const { event } = captureResult;
      if (!event) return { error: "Click not observed; check with see before retrying." };
      // Let queued microtasks update verification UI without waiting through navigation.
      await Promise.resolve();
      if (!el.isConnected) {
        nodes.delete(el);
        if (number && nav && table && rows && ref) {
          const next = pageNumber(nav,table);
          if (next && next !== number) {
            state.views.delete(session);
            state.pager = {session,ref,nav:new WeakRef(nav),table:new WeakRef(table),rows,number,next};
          }
        }
      }
      return afterInput(`Click dispatched${event.defaultPrevented ? " (default prevented)" : ""}; verify with see.`);
    }

    if (typeof value !== "string") return { error: "Missing value." };
    if (op === "fill" && readonly(el)) return { error: "Control readonly." };
    const fillable = is(el,"textarea") || is(el,"select") ||
      (is(el,"input") && /^(text|search|url|email|tel|password|number|date|time|datetime-local|month|week)$/.test(el.type));
    const editor = editingHost(el);
    if (op !== "press" && (op !== "fill" || !(fillable || editor)))
      return { error: "Fill needs a text field, single select or empty editor." };
    if (op === "press" && !formCurrent(el)) return changed;
    el.focus();
    if (scanGuards()) return {error:halt};
    if (!current() || disabled(el) || rootOf(el).activeElement !== el) return { error: "Focus failed or target changed; use see." };
    if (op === "press") {
      if (!observed(el) || !formCurrent(el)) return changed;
      /** @param {string} type */
      const key = type => el.dispatchEvent(new KeyboardEvent(type, { key: value, bubbles: true, cancelable: true, composed: true }));
      const accepted = key("keydown");
      if (scanGuards()) return {text:"Keydown dispatched.\n" + halt};
      if (!current() || rootOf(el).activeElement !== el) return { error: "Target changed after keydown; verify with see." };
      key("keyup");
      await Promise.resolve();
      return afterInput(`Synthetic key events dispatched${accepted ? "" : " (keydown canceled)"}; no native typing/submit. Verify with see.`);
    }

    if (readonly(el) || entry.draft !== draft(el)) return { error: "Field changed; use see before filling." };
    // Only a changed table explicitly controlled by a search input can
    // contribute evidence. Never grant refs, inspect other tables or
    // mistake a lone partial match for the requested record.
    /** @param {Control} field */
    function filterEvidence(field) {
      if (!is(field,"input") || field.type !== "search" || field.ariaControlsElements?.length !== 1) return;
      const table = field.ariaControlsElements[0];
      if (!is(table,"table") || !visible(table) || !inScope(table) || table.tBodies.length !== 1) return;
      const body = table.tBodies[0];
      const count = body.rows.length, first = body.rows[0];
      const status = table.ariaDescribedByElements?.length === 1 && table.ariaDescribedByElements[0];
      const label = status && html(status) && status.matches('[role=status]') &&
        !status.childElementCount && !status.isContentEditable && visible(status) && inScope(status) ? status : null;
      const before = label?.innerText;
      return () => {
        if (field.ariaControlsElements?.length !== 1 || field.ariaControlsElements[0] !== table ||
            table.tBodies.length !== 1 || table.tBodies[0] !== body || !visible(table) || !inScope(table) ||
            (count === body.rows.length && first === body.rows[0])) return "";
        if (!field.value) {
          if (label && table.ariaDescribedByElements?.[0] === label && label.matches('[role=status]') &&
              !label.childElementCount && !label.isContentEditable && visible(label) && inScope(label) &&
              label.innerText !== before && label.innerText.length <= 160)
            return "\nTable status: " + clean(label.innerText);
          return "";
        }
        const row = body.rows[0];
        if (body.rows.length !== 1 || !visible(row) || row.isContentEditable || row.cells.length > 16) return "";
        const cells = Array.from(row.cells);
        if (cells.some(cell => cell.childElementCount || cell.isContentEditable || !visible(cell))) return "";
        const parts = cells.map(cell => clean(cell.innerText));
        const line = parts.join(" | ");
        return line.length <= 400 && parts.includes(field.value) ? "\n1 table row: " + line : "";
      };
    }
    const evidence = filterEvidence(el);
    if (editor) {
      // Insert plain text through the editor's own input path. Never replace
      // existing text, attachments, or a selection in another editing host.
      if (!editingHost(el) || !emptyEditor(el))
        return { error: "Only empty editors can be filled; preserve the existing draft." };
      if (!value) return { text: "Editor already empty." };
      const selection = el.ownerDocument.getSelection();
      if (!selection) return { error: "Cannot select editor." };
      selection.selectAllChildren(el);
      if (!el.ownerDocument.execCommand("insertText", false, value))
        return { error: "Editor rejected input; check with see." };
      await sleep(0);
      if (!current() || editorText(el) !== value.replace(/\r\n?/g, "\n"))
        return { error: "Editor text not confirmed; check with see before retrying." };
      entry.draft = draft(el);
      return afterInput("Editor text verified.");
    }
    let confirmed;
    if (is(el,"select")) {
      const options = Array.from(el.options).filter(o => o.value === value || o.label === value);
      if (el.multiple || options.length !== 1 || options[0].matches(":disabled"))
        return { error: "Need one unambiguous, enabled option (label or value) in a single select." };
      const option = options[0];
      el.selectedIndex = option.index;
      confirmed = () => current() && el.selectedOptions[0] === option;
    } else if (is(el,"textarea") || is(el,"input")) {
      const previous = el.value;
      el.value = value;
      if (el.value !== value) {
        el.value = previous;
        return { error: "Field did not accept that value." };
      }
      confirmed = () => current() && el.value === value;
    } else return { error: "Unsupported field." };
    for (const type of ["input", "change"]) {
      // Input listeners can open a dialog synchronously before change.
      if (type === "change" && scanGuards()) return {error:halt};
      if (!confirmed()) break;
      el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
    }
    await sleep(0);
    if (!confirmed()) return { error: "Value not confirmed after fill; check with see." };
    entry.draft = draft(el);
    const result = afterInput("Field value verified.");
    if (evidence && !covered && !result.text.includes("\nSTOP:")) result.text += evidence();
    return result;
  } catch (error) {
    // Browser exceptions can include private page data.
    const reason = error instanceof PageError ? error.message : "No result for " + cmd.op + ".";
    return { error: reason + " Check with see before retrying." };
  }
}
