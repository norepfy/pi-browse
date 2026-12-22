import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isolated, launch, until } from "../bench/chrome.mjs";
import { page } from "../chrome/page.js";

// No extension or user profile. Recreate the function from source, as Chrome does.
function inPage(name, scenario) {
  test(name, async t => {
    const dir = mkdtempSync(join(tmpdir(), "pi-page-"));
    let chrome;
    t.after(async () => {
      await chrome?.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    try {
      chrome = await launch(isolated(dir));
    } catch (error) {
      if (!process.env.CHROME && error.message.includes("spawn google-chrome ENOENT")) return t.skip("Set CHROME to run DOM tests");
      throw error;
    }
    // During headless startup focus() can change activeElement without firing
    // onfocus. Wait for an actual focused document before exercising handlers.
    const tab = await chrome.open("about:blank");
    await until(() => chrome.evaluate(tab, "document.hasFocus()"), "page focus");
    const result = await chrome.evaluate(tab, `(async () => {
      document.title = "Portal";
      const run = (op, opts) => (${page})({session:"A", op, ...opts});
      const check = (ok, detail) => { if (!ok) throw Error(detail || "check failed"); };
      const see = async opts => {
        const result = await run("see", opts);
        check(result.text, result.error);
        return result.text;
      };
      const refOf = (s, label) => {
        const ref = s.split("\\n").find(l => l.includes(label) && l.startsWith("["))
          ?.match(/^\\[(\\w+)\\]/)?.[1];
        check(ref, label + " not found: " + s);
        return ref;
      };
      await (${scenario})();
      return "PASS";
    })()`);
    assert.equal(result, "PASS");
  });
}

inPage("native modal scopes reads and blocks published background refs, not non-modal dialogs", async () => {
  document.body.innerHTML = `<button>Save</button><input aria-label="Draft" value="keep">
    <dialog><button>Save</button></dialog><dialog><button>Confirm</button></dialog>`;
  const [first, second] = document.querySelectorAll("dialog");
  const [background, save] = document.querySelectorAll("button");
  let wrong = 0, right = 0;
  background.onclick = () => wrong++;
  save.onclick = () => right++;
  const before = await see();
  const ref = refOf(before,"Save"), draft = refOf(before,"Draft");
  first.showModal();
  // No intermediate read: a dialog may have opened between batch steps.
  check((await run("click",{ref})).error && !wrong, "clicked behind a modal");
  check((await run("fill",{ref:draft,value:"bad"})).error && document.querySelector("input").value === "keep");
  check((await run("near",{ref})).error);
  check((await run("scroll",{value:"100"})).error);
  const modal = await see();
  check(!modal.includes("keep") && modal.split("Save").length === 2,modal);
  const inside = refOf(modal,"Save");
  check(inside !== ref && (await run("click",{ref:inside})).text && right === 1);
  const recovery = await see({recoveryPrefix:""});
  check(recovery.includes("keep") && recovery.includes("Save"),recovery);
  check((await run("click",{ref})).error && !wrong);
  second.showModal();
  document.activeElement.blur();
  const top = await see();
  check(top.includes("Confirm") && !top.includes("Save"),top);
  check((await run("click",{ref:inside})).error && right === 1);
  second.close();
  first.close();
  // Opening order, not DOM order, determines which dialog is active.
  second.showModal();
  first.showModal();
  check(!(await see()).includes("Confirm"));
  first.close();
  second.close();
  first.show();
  check((await see()).includes("Draft"));
  check((await run("click",{ref:refOf(await see(),"Save")})).text && wrong === 1);
});

inPage("click readback shows only new linked overlay prose, never drafts or a new action grant", async () => {
  for (const mode of ["command","popover","aria"]) {
    const attrs = mode === "command" ? 'commandfor="panel" command="show-modal"' :
      mode === "popover" ? 'popovertarget="panel"' : 'aria-controls="panel"';
    document.body.innerHTML = `<button ${attrs}>Open</button>
      <dialog id="panel" ${mode === "popover" ? "popover" : ""}>
        <p>Check order 184</p><input value="secret"><textarea>secret</textarea>
        <div contenteditable>secret</div><button>Delete</button>
      </dialog><p>Unrelated</p>`;
    const button = document.querySelector("button"), panel = document.querySelector("dialog");
    if (mode === "aria") button.onclick = () => panel.showModal();
    const ref = refOf(await see(),"Open");
    check((await run("click",{ref})).text && panel.matches(":modal,:popover-open"));
    const reply = await run("near",{ref,checkRef:ref});
    check(reply.text?.includes("Check order 184") && !/secret|Unrelated|Delete/.test(reply.text),JSON.stringify(reply));
    if (mode !== "popover") check(!reply.checked && !reply.text.includes("[r"));
    check((await run("click",{ref})).error);
    check((await see()).includes("Delete"));
  }
});

inPage("retargeting commandForElement invalidates a ref even with an empty commandfor attribute", async () => {
  document.body.innerHTML = '<button command="show-modal">Open</button><dialog>A</dialog><dialog>B</dialog>';
  const button = document.querySelector("button"), [a,b] = document.querySelectorAll("dialog");
  let clicks = 0;
  button.onclick = () => clicks++;
  button.commandForElement = a;
  check(button.getAttribute("commandfor") === "" && button.commandForElement === a);
  const ref = refOf(await see(),"Open");
  button.commandForElement = b;
  check(button.getAttribute("commandfor") === "" && button.commandForElement === b);
  const result = await run("click",{ref});
  check(result.error && !clicks && !a.open && !b.open, JSON.stringify({clicks,first:a.open,second:b.open}));
});

inPage("reparenting a pointer inside a submit button invalidates its ref", async () => {
  document.body.innerHTML = '<form><span style="cursor:pointer">Info</span></form>';
  const form = document.querySelector("form"), pointer = form.querySelector("span");
  let clicks = 0, submits = 0;
  pointer.addEventListener("click", () => clicks++);
  form.onsubmit = e => { e.preventDefault(); submits++; };
  const ref = refOf(await see(),"Info");
  const button = document.createElement("button");
  form.append(button);
  button.append(pointer);
  const result = await run("click",{ref});
  check(result.error && !clicks && !submits, JSON.stringify({clicks,submits}));
});

inPage("seeing a covering modal does not reauthorize its opener after human dismissal", async () => {
  document.body.innerHTML = '<button commandfor="panel" command="show-modal">Send</button><dialog id="panel">Processing</dialog>';
  const panel = document.querySelector("dialog");
  let clicks = 0;
  document.querySelector("button").onclick = () => clicks++;
  const ref = refOf(await see(),"Send");
  check((await run("click",{ref})).text && clicks === 1 && panel.matches(":modal"));
  await run("near",{ref,checkRef:ref});
  const modal = await see({checkRef:ref});
  check(modal.includes("Processing") && !modal.includes("Send"),modal);
  panel.close();
  const retry = await run("click",{ref});
  check(retry.error && clicks === 1 && !panel.open, JSON.stringify({clicks,reopened:panel.open}));
  const fresh = refOf(await see(),"Send");
  check((await run("click",{ref:fresh})).text && clicks === 2 && panel.matches(":modal"));
});

inPage("no automatic preview for unrelated, already open or replaced overlays", async () => {
  for (const fault of ["unrelated","before","replace","after","no receipt"]) {
    document.body.innerHTML = '<button aria-controls="panel">Open</button><div id="panel" popover>private</div>';
    const button = document.querySelector("button"), panel = document.querySelector("#panel");
    if (fault === "unrelated") button.removeAttribute("aria-controls");
    if (fault === "before") panel.showPopover();
    button.onclick = () => {
      if (fault === "after") panel.replaceWith(panel.cloneNode(true));
      document.querySelector("#panel").showPopover();
    };
    const ref = refOf(await see(),"Open");
    if (fault === "replace") panel.replaceWith(panel.cloneNode(true));
    const click = await run("click",{ref});
    if (fault === "replace") { check(click.error && !document.querySelector(":popover-open")); continue; }
    check(click.text);
    const reply = await run("near",{ref,checkRef:fault === "no receipt" ? undefined : ref});
    check(!reply.text?.includes("private"),fault);
  }
});

inPage("dense action lists page at a complete line without authorizing omitted controls", async () => {
  const list = Array.from({length:80},(_,i) =>
    `<article>Order #${i+1} with supporting description <button>Edit #${i+1}</button></article>`).join("");
  document.body.innerHTML = '<p role="status">Current</p><section>' + list + '</section>';
  const full = await see({limit:20000,recoveryPrefix:""});
  const last = refOf(full,"Edit #80");
  const opts = {limit:20000,session:"B"};
  const preview = await run("see",opts);
  check(!preview.complete && preview.text.includes("Current") && preview.text.includes("Edit #1") &&
    !preview.text.includes("Edit #80") && preview.text.includes("rows(match)"),preview.text.slice(-140));
  const offset = Number(preview.text.match(/more: see offset=(\d+)/)?.[1]);
  check(offset && offset < 2000);
  const pending = await run("see",{...opts,checkRef:"page",session:"C"});
  check(pending.complete && pending.text.includes("Edit #80"));
  let stitched = preview.text.slice(0,offset);
  for (;;) {
    const tail = await see({...opts,offset:stitched.length});
    const next = tail.match(/\n… more: see offset=(\d+)/);
    if (!next) { stitched += tail; break; }
    check(next.index > 0 && Number(next[1]) === stitched.length + next.index);
    stitched += tail.slice(0,next.index);
    check(stitched.length < 20000);
  }
  check(stitched.replace(/\[r\d+\]/g,"[]") === full.replace(/\[r\d+\]/g,"[]"));
  const ref = refOf(stitched,"Edit #80");
  check(ref !== last);
  // Fresh view: knowing the id of an omitted node is not a read.
  const first = await see({...opts,session:"D"});
  const unseen = "r" + (Number(refOf(first,"Edit #1").slice(1))+79);
  check((await run("click",{ref:unseen,session:"D"})).error);
  const chosen = await run("rows",{session:"D",match:"Order #80"});
  check(refOf(chosen.text,"Edit #80")===unseen && (await run("click",{ref:unseen,session:"D"})).text);
  check((await see({...opts,match:"Edit #80"})).includes("Edit #80"));
  check((await see({...opts,prose:true,match:"Order #80"})).includes("Order #80"));
  document.body.innerHTML=list.replaceAll("button","span");
  check((await run("see",opts)).complete);
});

inPage("large action results stay bounded across continuation and broad filters", async () => {
  document.body.innerHTML = "<h1>Queue</h1>" + Array.from({length:170},(_,i) =>
    `<article>Record ${i+1} · supporting text <button>Review ticket ${i+1}</button></article>`).join("");
  const marker = /\n… more: (?:see|rows) offset=(\d+)/;
  const front = await see({limit:850});
  check(front.includes("rows(match)") && marker.test(front),front.slice(-140));
  for (const [op,match] of [["see",""],["see","ticket"],["rows","Record"]]) {
    const opts = {match,limit:20000};
    const full = await run(op,{...opts,checkRef:"page"});
    check(full.complete && full.text.includes("ticket 170"));
    let offset = 0, pages = 0, joined = "";
    for (;;) {
      const part = await run(op,{...opts,offset});
      ++pages;
      const next = marker.exec(part.text);
      check(!part.complete && pages <= 25 && part.text.length < 2200,op+" "+pages+" "+part.text.length);
      if (!next) { joined += part.text; break; }
      check(next.index > 0 && offset + next.index === Number(next[1]));
      joined += part.text.slice(0,next.index);
      offset = Number(next[1]);
    }
    check(pages > 2 && joined === full.text,op+" "+pages);
  }
  const hit = await run("rows",{match:"Record 170",limit:20000});
  check(hit.complete && hit.text.includes("Review ticket 170") && !hit.text.includes("ticket 169"));
  const continued = await run("see",{offset:850,limit:20000,session:"next"});
  check(continued.text.length < 2200 && !continued.text.includes("ticket 170"));
  const first = continued.text.match(/\[(r\d+)\] button Review ticket (\d+)\n/);
  check(first);
  const last = "r"+(Number(first[1].slice(1))+170-Number(first[2]));
  check((await run("click",{session:"next",ref:last})).error);
});

inPage("dense prose pages at 40 sibling records with an exact continuation and no action grants", async () => {
  const lines = Array.from({length:40},(_,i) =>
    `Order #${i+1} 📦 awaiting review by the shipping team before dispatch to the customer on Friday.`);
  document.body.innerHTML = lines.map((line,i) =>
    `<article>${line} <button>Edit #${i+1}</button></article>`).join("");
  const opts = {prose:true,limit:20000};
  const full = [document.title,...lines].join("\n");
  const preview = await run("see",opts);
  const marker = preview.text.match(/\n… more: see offset=(\d+)/);
  check(!preview.complete && marker,preview.text.slice(-140));
  const offset = Number(marker[1]);
  check(offset === marker.index && offset >= 850 && offset < 2000,"bad preview offset: " + offset);
  const prefix = preview.text.slice(0,offset);
  check(prefix.includes(lines[9]) && (prefix.endsWith("\n") || full[offset] === "\n"));
  const tail = await see({...opts,offset});
  check(prefix + tail === full,"prose continuation skipped, repeated or truncated text");
  check(await see({...opts,match:"Order #"}) === full,"matching prose was shortened");
  for (const ref of ["r1","r40"]) check((await run("click",{ref})).error,"prose armed " + ref);
  check(refOf(await see({match:"Edit #1"}),"Edit #1") === "r1","prose consumed refs");
});

inPage("prose keeps plain articles and separate subthreshold action lists intact", async () => {
  const lines = Array.from({length:78},(_,i) => `Section ${i+1}: supporting details and further reading.`);
  const full = [document.title,...lines].join("\n");
  const read = () => see({prose:true,limit:20000});
  document.body.innerHTML = lines.map(line => `<article>${line}</article>`).join("");
  check(await read() === full,"plain articles were shortened");
  const list = rows => "<section>" + rows.map(line =>
    `<article>${line}<button>Edit</button><button>Save</button></article>`).join("") + "</section>";
  document.body.innerHTML = list(lines.slice(0,39)) + list(lines.slice(39));
  check(await read() === full,"counted buttons or records across different parents");
});

inPage("a modal on a dense page fits in the first preview without hiding recovery evidence", async () => {
  document.body.innerHTML = Array.from({length:200},(_,i) =>
    "<div>Order " + i + " <button>Save</button></div>").join("") +
    "<dialog>Order 184 <button>Save</button></dialog>";
  document.querySelector("dialog").showModal();
  const preview = await run("see",{limit:850});
  check(preview.complete && preview.text.includes("Order 184") && preview.text.split("Save").length === 2);
  const recovery = await run("see",{limit:850,recoveryPrefix:""});
  check(!recovery.complete && recovery.text.includes("Order 0") && recovery.text.includes("… more:"));
  document.body.insertAdjacentHTML("afterbegin",'<h1>429 Too Many Requests</h1>');
  check((await see()).startsWith("STOP:"));
  check((await run("click",{ref:refOf(preview.text,"Save")})).error.startsWith("STOP:"));
});

inPage("an input handler opening a modal cancels the synthetic follow-up change", async () => {
  document.body.innerHTML = '<input aria-label="Query"><dialog>Confirm</dialog>';
  const field = document.querySelector("input");
  let changes = 0;
  field.oninput = () => document.querySelector("dialog").showModal();
  field.onchange = () => changes++;
  const ref = refOf(await see(),"Query");
  const result = await run("fill",{ref,value:"new"});
  check(result.error && !changes && field.value === "new",JSON.stringify(result));
});

inPage("modal boundaries cross open shadow roots and stop at the enclosing frame", async () => {
  document.body.innerHTML = '<button>Outside</button><iframe></iframe><div></div>';
  const frame = document.querySelector("iframe").contentDocument;
  frame.body.innerHTML = '<button>Within</button><dialog><button>Frame action</button></dialog>';
  const shadow = document.querySelector("div").attachShadow({mode:"open"});
  shadow.innerHTML = '<dialog><slot></slot></dialog>';
  shadow.host.innerHTML = '<button>Slotted</button>';
  const original = await see();
  const ref = refOf(original,"Outside"), child = refOf(original,"Within");
  frame.querySelector("dialog").showModal();
  const text = await see();
  check(text.includes("Outside") && !text.includes("Within") && text.includes("Frame action"), text);
  check((await run("click",{ref:child})).error && (await run("click",{ref})).text);
  const nested = refOf(text,"Frame action");
  shadow.querySelector("dialog").showModal();
  check((await run("click",{ref:nested})).error && (await run("click",{ref})).error);
  const active = await see();
  check(!active.includes("Outside") && !active.includes("Frame action"),active);
  check((await run("click",{ref:refOf(active,"Slotted")})).text);
});

inPage("pointer-only widget has one ref, never inherited decorations or nested controls", async () => {
  document.body.innerHTML = `<style>.pointer{cursor:pointer}</style>
    <div class="pointer"><span>Custom</span></div>
    <div class="pointer"><button>Standard</button></div>
    <label class="pointer" for="f">Name</label><input id="f">
    <span class="pointer" hidden>Hidden</span><div>Plain</div>`;
  const widget = document.querySelector("div");
  let clicks = 0;
  widget.addEventListener("click", () => clicks++);
  const text = await see();
  check(text.includes("clickable Custom") && (text.match(/clickable/g) || []).length === 1, text);
  check(text.includes("button Standard") && !text.includes("Hidden"), text);
  const ref = refOf(text,"Custom");
  check((await run("wait",{match:"Custom",value:"control"})).text);
  check((await run("click",{ref,trusted:true})).text);
  check((await run("click",{ref})).text && clicks === 1);
  widget.style.cursor = "auto";
  check((await run("click",{ref})).error && clicks === 1);
  widget.tabIndex = 0;
  check((await run("click",{ref})).error && clicks === 1);
  check(refOf(await see(),"Custom") !== ref);
});

inPage("live draft, labels, states, feedback, hidden data and character paging", async () => {
  document.body.innerHTML = `
    <h2>Expense</h2><label>Purpose <input></label>
    <textarea aria-label="Note">old note</textarea>
    <input value="private" type=password><input type=hidden value="private">
    <input type=checkbox checked disabled><button aria-pressed="true">Help</button>
    <div hidden><button>private</button></div><div style="display:none">private</div>
    <details><summary>Details</summary>private</details>
    <p>${"x".repeat(5000)}content-end</p>
    <p role=alert>Save <b>failed</b>: retry</p><output>Result #42</output>`;
  document.querySelector("input").value = "current";
  document.querySelector("textarea").value = "new note";
  const s = await see();
  for (const term of ["Portal", "Expense", "Purpose", "current", "Note", "new note",
    "password", "checked", "disabled", "pressed=true", "Save failed", "Result #42"]) check(s.includes(term), s);
  check(!/private|old note|content-end/.test(s), s);
  const offset = Number(s.match(/offset=(\d+)/)?.[1]);
  check(offset && (await see({ offset })).endsWith("content-end"));
  const filtered = await see({ match: "FAILED" });
  check(filtered.includes("Save failed") && !filtered.includes("current"), filtered);
  check((await see({ match: "failed", offset: 5, limit: 6 })).startsWith("failed"));
  check((await run("see", { limit: -1 })).error);
});

inPage("prose matches before paging, keeps nearby evidence and never arms a control", async () => {
  document.body.innerHTML = '<p>Unrelated block</p><p>' + 'x'.repeat(24000) + '</p>' +
    '<p>Earlier evidence</p><h2>Appendix target</h2><p>Later evidence</p>' +
    '<input value="target draft"><button>target action</button>' +
    '<div contenteditable>target private</div><p hidden>target hidden</p>';
  const read = match => see({prose:true, match, limit:20000});
  const text = await read("TARGET");
  check(text.includes("Earlier evidence") && text.includes("Appendix target") && text.includes("Later evidence"),text.slice(0,60));
  check(!/draft|action|private|hidden|Unrelated|more:/.test(text));
  check(await read("missing") === "(no matching prose)");
  check((await see({match:"target action"})).includes("[r2]"),"prose changed references");
  document.body.innerHTML = "<pre>"+"a".repeat(30000)+"needle tail</pre>";
  check((await read("needle")).includes("needle tail"));
  document.body.innerHTML = "<p>"+"İ".repeat(3000)+"a.b+() done</p>";
  check((await read("A.B+()")).includes("a.b+() done"));
});

inPage("prose reads visible code inside focusable containers without minting refs or leaking form values", async () => {
  document.body.innerHTML = `
    <div tabindex=0><span>const x = </span><code>42;</code></div>
    <p>See <a href="/doc">the guide</a> now.</p>
    <div role=status><input value="secret" role=link></div>
    <button>Skip action</button><textarea readonly>secret</textarea>
    <div contenteditable=true><span>secret</span></div>
    <select><option>secret</option></select>
    <div role=textbox>secret</div><span hidden>secret</span>`;
  const text = await see({prose:true});
  check(text.includes("const x = 42;") && text.includes("See the guide now."), text);
  check(!/secret|Skip action|\[r\d+\]/.test(text), text);
  check((await run("click",{ref:"r1"})).error);
  check((await see()).includes("[r1] div"), "prose must not consume references");
});

inPage("same node across reads and reorders, never a clone, recycled node or another session", async () => {
  document.body.innerHTML = "<button>Pay</button><button>Cancel</button>";
  const [pay, cancel] = document.querySelectorAll("button");
  const clicks = [];
  document.addEventListener("click", e => clicks.push(e.target));
  const ref = refOf(await see(), "Pay");
  document.body.prepend(cancel);
  check(refOf(await see({ match: "Pay" }), "Pay") === ref);
  const other = refOf(await see({ session: "B" }), "Pay");
  check((await run("click", { ref: other })).error);
  check((await run("click", { ref, expectedUrl: "https://wrong.invalid/" })).error);
  check((await run("click", { ref })).text && clicks.length === 1 && clicks[0] === pay);
  pay.setAttribute("aria-pressed", "true");
  check((await run("click", { ref })).error && clicks.length === 1);
  pay.removeAttribute("aria-pressed");
  pay.disabled = true;
  check((await run("click", { ref })).error);
  pay.disabled = false;
  pay.hidden = true;
  check((await run("click", { ref })).error);
  pay.hidden = false;
  pay.textContent = "Delete";
  check((await run("click", { ref })).error);
  const changed = refOf(await see(), "Delete");
  check(changed !== ref);
  pay.replaceWith(pay.cloneNode(true));
  await see();
  check((await run("click", { ref: changed })).error && clicks.length === 1);
});

inPage("verify actual field effects and key delivery; reject ambiguous options and lost focus", async () => {
  document.body.innerHTML = `<input placeholder="Query"><input readonly placeholder="Locked">
    <select aria-label="Dept"><option>One</option><option value=2>Two</option><option>One</option></select>`;
  const input = document.querySelector("input");
  const select = document.querySelector("select");
  const s = await see();
  const ref = refOf(s, "Query");
  const events = [];
  input.oninput = () => events.push("input");
  input.onchange = () => events.push("change");
  input.onkeydown = e => events.push(e.key);
  check((await run("fill", { ref, value: "test" })).text && input.value === "test");
  check((await run("press", { ref, value: "Enter" })).text && events.join() === "input,change,Enter");
  check((await run("fill", { ref: refOf(s, "Locked"), value: "test" })).error);
  const dept = refOf(s, "Dept");
  check((await run("fill", { ref: dept, value: "One" })).error);
  check((await run("fill", { ref: dept, value: "Two" })).text && select.value === "2");
  input.value = "user edit";
  check((await run("fill", { ref, value: "stale" })).error && input.value === "user edit");
  input.oninput = () => { input.value = "reset"; };
  const refreshed = refOf(await see(), "Query");
  check((await run("fill", { ref: refreshed, value: "rejected" })).error && input.value === "reset");
  input.blur();
  input.onfocus = () => input.replaceWith(input.cloneNode());
  check((await run("press", { ref: refOf(await see(), "Query"), value: "Enter" })).error);
});

inPage("a filtered or clipped read cannot silently approve changing form data", async () => {
  document.body.innerHTML = `<form id=f><input aria-label=Amount value=12>
    <button>Save</button></form><textarea form=f aria-label=Note>old</textarea>
    <form><input aria-label=Other></form>`;
  let posts = 0;
  document.onsubmit = e => { e.preventDefault(); posts++; };
  const input = document.querySelector("input");
  const note = document.querySelector("textarea");
  const save = refOf(await see(), "Save");
  const click = () => run("click", { ref: save });
  input.value = "345";
  check((await click()).error && posts === 0);
  await see({ match: "Save" });
  check((await click()).error && posts === 0);
  await see({ match: "Amount", limit: 5 });
  check((await click()).error && posts === 0);
  await see({ match: "Amount" });
  note.value = "new";
  check((await click()).error && posts === 0);
  await see({ match: "Note" });
  document.querySelector("[aria-label=Other]").value = "unrelated";
  check((await click()).text && posts === 1);
  input.remove();
  check((await click()).error && posts === 1);
});

inPage("select fills bind the observed options, including changes during focus and input", async () => {
  document.body.innerHTML = '<form><select name=payee><option>Choose</option>' +
    '<option value=Alice>Alice</option></select><button>Pay</button></form>';
  const select = document.querySelector("select");
  const alice = select.options[1];
  const posted = [];
  document.onsubmit = e => { e.preventDefault(); posted.push(new FormData(e.target).get("payee")); };
  const fill = ref => run("fill", { ref, value: "Alice" });
  const before = await see();
  const pay = refOf(before, "Pay");
  const old = refOf(before, "payee");
  alice.label = "Bob";
  check((await fill(old)).error && select.selectedIndex === 0);
  check((await run("click", { ref: pay })).error && !posted.length);

  alice.label = "Alice";
  alice.disabled = true;
  const disabled = refOf(await see(), "payee");
  alice.disabled = false;
  check((await fill(disabled)).error && select.selectedIndex === 0);
  const next = refOf(await see(), "payee");
  select.onfocus = () => { alice.value = "wrong"; };
  const result = await fill(next);
  check(result.error && alice.value === "wrong" && select.selectedIndex === 0, "focus remapped payee");
  select.onfocus = null;
  alice.value = "001";
  select.oninput = () => { alice.value = "wrong"; };
  check((await fill(refOf(await see(), "payee"))).error && alice.value === "wrong");
  check((await run("click", { ref: pay })).error && !posted.length);

  select.selectedIndex = 0;
  alice.value = "001";
  select.oninput = () => { alice.label = "Bob"; };
  check((await fill(refOf(await see(), "payee"))).error && alice.label === "Bob");
  check((await run("click", { ref: pay })).error && !posted.length);

  select.oninput = null;
  select.selectedIndex = 0;
  alice.label = "Alice";
  const fresh = await see();
  check((await fill(refOf(fresh, "payee"))).text);
  check((await run("click", { ref: refOf(fresh, "Pay") })).text && posted.join() === "001");
});

inPage("old refs cannot follow a button to another form with identical action and fields", async () => {
  document.body.innerHTML = '<form id=f><button>Send</button></form><form id=g></form>';
  const button = document.querySelector("button");
  const posted = [];
  document.onsubmit = e => { e.preventDefault(); posted.push(e.target.id); };
  const ref = refOf(await see(), "Send");
  button.setAttribute("form", "g");
  check((await run("click", { ref })).error && !posted.length);
  check((await run("press", { ref, value: "Enter" })).error);
  const fresh = refOf(await see(), "Send");
  check(fresh !== ref && (await run("click", { ref })).error);
  check((await run("click", { ref: fresh })).text && posted.join() === "g");
  const g = document.querySelector("#g");
  g.replaceWith(g.cloneNode());
  check((await run("click", { ref: fresh })).error && posted.length === 1);
});

inPage("native form=null is not a fallback to the ancestor, including across focus", async () => {
  document.body.innerHTML = '<form><input form=missing aria-label=Memo value=draft></form>';
  const input = document.querySelector("input");
  const ref = refOf(await see(), "Memo");
  input.onfocus = () => input.removeAttribute("form");
  check((await run("fill", { ref, value: "new" })).error && input.value === "draft");
  const fresh = refOf(await see(), "Memo");
  check((await run("fill", { ref: fresh, value: "new" })).text && input.value === "new");
});

inPage("a multiselect must still have the complete observed selection at submit", async () => {
  document.body.innerHTML = '<form><select name=people multiple><option selected>A</option>' +
    '<option selected>B</option><option>C</option></select><button>Send</button></form>';
  const posted = [];
  document.onsubmit = e => { e.preventDefault(); posted.push(new FormData(e.target).getAll("people").join()); };
  const ref = refOf(await see(), "Send");
  const options = document.querySelector("select").options;
  options[2].selected = true;
  check((await run("click", { ref })).error && !posted.length);
  check((await run("press", { ref, value: "Enter" })).error);
  await see();
  options[2].value = "D";
  check((await run("click", { ref })).error && !posted.length);
  await see();
  check((await run("click", { ref })).text && posted.join() === "A,B,D");
});

inPage("paged controls need a gap-free read of the same draft, even across the 20k limit", async () => {
  document.body.innerHTML = '<form><button>Send</button><textarea aria-label=Draft></textarea></form>';
  const note = document.querySelector("textarea");
  note.value = "a".repeat(24000);
  const submit = { ref: refOf(await see({ match: "Send" }), "Send") };
  let posts = 0;
  document.onsubmit = e => { e.preventDefault(); posts++; };
  const read = offset => see({ offset, match: "Draft", limit: 14000 });
  const old = refOf(await read(0), "Draft");
  await read(14001);
  check((await run("click", submit)).error && !posts);
  check((await run("fill", { ref: old, value: "oops" })).error);
  note.value = "b" + note.value.slice(1);
  await read(14000);
  check((await run("click", submit)).error && !posts);
  const ref = refOf(await read(0), "Draft");
  check(ref !== old);
  await read(13999);
  check((await run("click", submit)).text && posts === 1);
  check((await run("fill", { ref, value: "short" })).text && note.value === "short");
});

inPage("a form's submit handler must not receive an unobserved editor draft", async () => {
  document.body.innerHTML = '<form><div role=textbox aria-label=Chat contenteditable><br></div><button>Send</button></form>';
  const posted = [];
  const editor = document.querySelector("div");
  document.onsubmit = e => { e.preventDefault(); posted.push(editor.innerText); };
  const initial = await see();
  const send = { ref: refOf(initial, "Send") };
  check((await run("fill", { ref: refOf(initial, "Chat"), value: "draft" })).text);
  editor.innerText = "user edit";
  check((await run("click", send)).error && !posted.length);
  await see({ match: "Chat" });
  check((await run("click", send)).text && posted.join() === "user edit");
});

inPage("editor treats a styled placeholder break as empty but preserves multiple paragraphs", async () => {
  const blank = '<p><br class="ProseMirror-trailingBreak"></p>';
  document.body.innerHTML = `<div contenteditable aria-label=Chat>${blank}</div>`;
  const editor = document.querySelector("div");
  const fill = async () => run("fill", { ref: refOf(await see(), "Chat"), value: "hello" });
  const result = await fill();
  check(result.text && editor.innerText === "hello", JSON.stringify(result));
  editor.innerHTML = `<p>first</p>${blank}<p>last</p>`;
  check((await see()).includes(JSON.stringify("first\n\nlast")));
  for (const draft of [blank + blank, '<p><br data-id="42"></p>', '<p contenteditable="false"><br></p>']) {
    editor.innerHTML = draft;
    check((await fill()).error && editor.innerHTML === draft);
  }
});

inPage("insert literal text in an empty editor without overwriting a draft or attachment", async () => {
  document.body.innerHTML = '<div role=textbox aria-label=Chat contenteditable><p><br></p></div>' +
    '<div contenteditable aria-label=Attachment><img alt="photo"></div><input value="elsewhere">';
  const editor = document.querySelector("div");
  const input = document.querySelector("input");
  const value = "Hello <b>world</b> & 你好";
  const fill = ref => run("fill", { ref, value });
  const before = await see();
  const ref = refOf(before, "Chat");
  check((await fill(refOf(before, "Attachment"))).error && document.querySelector("img"));
  editor.innerText = "human";
  check((await fill(ref)).error && editor.innerText === "human");
  check((await fill(refOf(await see(), "Chat"))).error && editor.innerText === "human");
  editor.innerHTML = "<p><br></p>";
  input.select();
  const events = [];
  editor.oninput = () => events.push(editor.innerText);
  const filled = await fill(refOf(await see(), "Chat"));
  check(filled.text && editor.innerText === value && !editor.querySelector("b"), JSON.stringify([filled,editor.innerHTML]));
  check(events.length === 1 && events[0] === value && input.value === "elsewhere");
  editor.innerHTML = "";
  const multiline = "Hello\n\nsecond line";
  const result = await run("fill", { ref: refOf(await see(), "Chat"), value: multiline });
  check(result.text && (await see()).includes(JSON.stringify(multiline)), JSON.stringify(result));
  editor.innerHTML = "";
  editor.oninput = () => { editor.innerText = "reset"; };
  check((await fill(refOf(await see(), "Chat"))).error && editor.innerText === "reset");
  input.focus();
  editor.innerHTML = "";
  editor.onfocus = () => { editor.innerText = "on focus"; };
  check((await fill(refOf(await see(), "Chat"))).error && editor.innerText === "on focus");
});

inPage("wait delay reports only elapsed time and rechecks page and STOP", async () => {
  document.body.textContent = "receipt";
  const pause = () => run("wait", {value:"40", expectedUrl:location.href});
  const start = performance.now();
  check((await pause()).text === "Waited 40 ms." && performance.now() - start >= 40);
  setTimeout(() => location.hash = "changed", 5);
  check((await pause()).error?.includes("Page changed"));
  setTimeout(() => document.title = "Access denied", 5);
  check((await pause()).error?.startsWith("STOP:"));
});

inPage("wait for rendered text, not hidden text or source; timeout is an error", async () => {
  document.body.innerHTML = '<p hidden>Receipt</p><div style="opacity:0">Receipt</div>';
  const p = document.querySelector("p");
  setTimeout(() => { p.hidden = false; }, 300);
  check((await run("wait", { match: "receipt" })).text && !p.hidden);
  check((await run("wait", { match: "missing" })).error);
  check((await run("wait")).error);
});

inPage("crop rejects partial cover outside the center and overlays above a shadow host", async () => {
  document.body.innerHTML = '<div id="host"></div><div style="position:fixed;top:10px;left:10px;width:40px;height:80px;z-index:99"></div>';
  const shadow=document.querySelector("#host").attachShadow({mode:"open"});
  shadow.innerHTML='<button style="position:fixed;top:10px;left:10px;width:200px;height:80px">Detail</button>';
  const ref=refOf(await see(),"Detail");
  check((await run("shot",{ref})).error?.includes("Covered"));
  document.body.lastElementChild.remove();
  const shot = async () => (await run("shot",{ref})).text;
  const original = await shot();
  check(JSON.parse(original).width===200);
  const button=shadow.querySelector("button");
  button.style.left="10.2px";
  check(await shot()===original);
  button.style.left="11px";
  check(await shot()!==original);
});

inPage("boxless main still leads site search, without promoting hidden content",async()=>{
  document.body.innerHTML='<header><a href="#nav">Global site</a></header>'+
    '<main style="display:contents"><div>Article body</div><nav><button>Next step</button></nav></main>';
  const whole=await see();
  check(whole.indexOf("Article body") < whole.indexOf("Global site") && whole.includes("Next step"),whole);
  check((await see({match:"Global site"})).includes("link Global site"));
  document.querySelector("main").parentElement.insertAdjacentHTML("beforeend","<p>After</p>");
  document.querySelector("main").style.display="none";
  const hidden=await see();
  check(!hidden.includes("Article body") && hidden.indexOf("Global site")<hidden.indexOf("After"),hidden);
});

inPage("filtered headings show adjacent prose without navigating or arming unrelated fields",async()=>{
  document.body.innerHTML='<h2 id="limits"><a href="#limits">Range limits</a></h2>'+
    '<p>Returns <a href="#empty"><code>empty</code></a> for <code>n &gt; 9</code>.'+
    '<span hidden>hidden</span><input value="draft"><button>Send</button><span contenteditable>private</span></p>'+
    '<p>Unrelated later text</p><h3>Another section</h3><p>Other prose</p>';
  const found=await see({match:"range limits"});
  check(found.includes("link Range limits") && found.includes("Returns empty for n > 9."),found);
  check(!/draft|Send|hidden|private|later|Other|link empty/.test(found),found);
  check((await run("click",{ref:"r2"})).error && !location.hash);
  check((await see({match:"Another section"})).includes("Other prose"));
  const next=document.querySelector("h3 + p");
  next.innerHTML='<iframe></iframe>';
  next.firstChild.contentDocument.body.textContent="frame secret";
  check(!(await see({match:"Another section"})).includes("secret"));
  next.hidden=true;
  next.textContent="invisible paragraph";
  check(!(await see({match:"Another section"})).includes("invisible"));
  check(!(await see({match:"missing"})).includes("Other prose"));
  check(!(await see({match:"range limits",limit:12})).includes("Returns"));
});

inPage("distinguish site search from a table filter and reject a changed scope",async()=>{
  document.body.innerHTML='<header><form><input placeholder="Search..."></form></header>'+
    '<main><label>Search: <input type=search aria-controls="grid"></label><table id=grid><tr><td>Row</td></tr></table></main>';
  const nav=document.createElement("nav");
  nav.innerText="Site navigation ".repeat(100);
  document.querySelector("header").after(nav);
  document.querySelector("td").textContent = "Row ".repeat(100);
  const front=await see({limit:250});
  check(front.includes("controls=table") && !front.includes("in=header") && !front.includes("Site navigation"),front);
  const result=await see({match:"Search"});
  check(result.includes('Search... "" in=header') && result.includes('Search: "" controls=table'));
  const ref=refOf(result,"controls=table");
  const input=document.querySelector("main input");
  document.querySelector("header").append(input.parentNode);
  check((await run("fill",{ref,value:"item"})).error && input.value==="");
});

inPage("scroll crosses a lazy boundary once, after startup layout, and reads the traversed text",async()=>{
  document.body.innerHTML='<div style="height:110vh">initial</div>';
  setTimeout(()=>{
    document.body.insertAdjacentHTML("beforeend",'<section>waiting</section><div style="height:400vh"></div>');
    const row=document.querySelector("section");
    new IntersectionObserver(entries=>{
      if(entries.some(e=>e.isIntersecting)) setTimeout(()=>{row.textContent="loaded item"},220);
    }).observe(row);
  },180);
  const result=await run("scroll",{value:String(Math.floor(innerHeight*2))});
  check(result.text.includes("loaded item") && scrollY===Math.floor(innerHeight*2),result.text);
});

inPage("manual movement cancels a pending scroll before dispatch",async()=>{
  document.body.innerHTML='<div style="height:115vh">loading</div>';
  setTimeout(()=>scrollTo(0,15),55);
  const result=await run("scroll",{value:"900"});
  check(result.error?.includes("target changed") && scrollY===15,JSON.stringify(result));
});

inPage("scroll observes lazy viewport text but excludes unrelated content, controls, drafts and hidden elements",async()=>{
  document.body.innerHTML='<div style="height:150vh">above</div><section><em>loading</em><input value="private"><textarea>unsent</textarea><div contenteditable>draft</div><p hidden>invisible</p></section><footer style="margin-top:200vh">below</footer>';
  window.addEventListener("scroll",()=>setTimeout(()=>{document.querySelector("em").textContent="recent record";},70),{once:true});
  const result=await run("scroll",{value:String(Math.floor(innerHeight*1.5))});
  check(result.text.includes("recent record"),result.text);
  check(!/above|below|draft|private|unsent|invisible|loading|\[r\d+\]/.test(result.text),result.text);
  check(!(await run("fill",{ref:"r1",value:"x"})).text);
});

inPage("page scroll needs no arbitrary control; invalid refs do not fall back to page scroll",async()=>{
  document.body.style.height="5000px";
  const reply=await run("scroll",{value:"300"});
  check(reply.text.includes("300px") && scrollY===300);
  check((await run("scroll",{value:"200",ref:"r404"})).error && scrollY===300);
  check((await run("scroll",{value:"10001"})).error && scrollY===300);
  document.body.innerHTML="<h1>Access denied</h1>";
  check((await run("scroll",{value:"100"})).error.includes("STOP:") && scrollY===300);
});

inPage("scroll crosses shadow hosts inside an iframe without moving outer containers or pages", async () => {
  document.body.style.height = "3000px";
  const frame = document.body.appendChild(document.createElement("iframe"));
  const doc = frame.contentDocument;
  doc.body.style.height = "2000px";
  doc.body.innerHTML = `<section style="height:100px;overflow:auto">
    <div style="height:60px;overflow:auto"><article></article><aside style="height:300px"></aside></div>
    <footer style="height:400px"></footer></section>`;
  const outer = doc.querySelector("section");
  const inner = doc.querySelector("div");
  doc.querySelector("article").attachShadow({mode:"open"}).innerHTML = "<button>Load more</button>";
  const ref = refOf(await see(), "Load more");
  const result = await run("scroll", {ref, value:"40"});
  check(inner.scrollTop === 40 && result.text?.includes("Scrolled 40px"), JSON.stringify(result));
  check(!outer.scrollTop && !frame.contentWindow.scrollY && !window.scrollY);
});

inPage("three same-origin frames, shadow controls, focus and stale drafts", async () => {
  let doc = document;
  for (let n=0;n<3;n++) {
    const frame = doc.createElement("iframe");
    doc.body.append(frame);
    doc = frame.contentDocument;
  }
  const shadow = doc.body.appendChild(doc.createElement("section")).attachShadow({mode:"open"});
  shadow.innerHTML = '<form><input aria-label="Deep" value="draft"><button type="button">Save deep</button></form>';
  const snap = await see();
  const ref = refOf(snap,"Deep");
  const save = refOf(snap,"Save deep");
  const field = shadow.querySelector("input");
  field.value = "manual";
  check((await run("click",{ref:save})).error);
  check((await run("fill",{ref,value:"wrong"})).error);
  check(field.value === "manual");
  const fresh = refOf(await see(),"Deep");
  check((await run("fill",{ref:fresh,value:"done"})).text);
  check(field.value === "done");
  document.querySelector("iframe").remove();
  check((await run("click",{ref:save})).error);
});

inPage("filter a specific record, retain controls, reject recycled rows and visible challenges", async()=>{
  document.body.innerHTML = '<p>Documentation: captcha, 429 too many requests</p>' +
    '<table><tr><td>Case-350</td><td>Kim</td><td><button>Edit</button></td></tr>' +
    '<tr><td>Case-35</td><td>Kim</td><td><button>Edit</button></td></tr></table>';
  const buttons = document.querySelectorAll("button");
  let actions=0;
  buttons[1].onclick=()=>actions++;
  const {text} = await run("rows",{match:"case-35"});
  check(text.includes("Case-35") && !text.includes("Case-350") && text.match(/Edit/g).length===1,text);
  const ref=refOf(text,"Edit");
  check((await run("click",{ref})).text && actions===1);
  document.querySelectorAll("tr")[1].dataset.id="another";
  check((await run("click",{ref})).error && actions===1);
  document.querySelectorAll("tr")[1].cells[0].textContent="Case-77";
  check((await run("click",{ref})).error && actions===1);
  const next=refOf((await run("rows",{match:"Case-77"})).text,"Edit");
  const shadow=document.body.appendChild(document.createElement("div")).attachShadow({mode:"open"});
  shadow.innerHTML='<input name="captcha" hidden>';
  check(!(await see()).includes("STOP:"));
  shadow.querySelector("input").hidden=false;
  check((await see({match:"Kim"})).includes("STOP:"));
  check((await run("click",{ref:next})).error.includes("STOP:") && actions===1);
});

inPage("only a complete read of the original node counts; a timer and a clone do not",async()=>{
  document.body.innerHTML='<div id="timer">Case 5</div><button>Case send</button>';
  const button=document.querySelector("button");
  const checkRef=refOf(await see({match:"Case"}),"Case send");
  const read=opts=>run("see",{checkRef,match:"Case",...opts});
  document.getElementById("timer").textContent="Case 4";
  check(!(await read({limit:12})).checked);
  check((await read({})).checked);
  button.replaceWith(button.cloneNode(true));
  check(!(await read({})).checked);
});

inPage("wait follows delayed visible enabled controls, not private drafts or hidden fields", async () => {
  document.body.innerHTML = '<p>delayed</p><input id="delayed" hidden disabled value="private">' +
    '<textarea>private</textarea><div contenteditable>private</div><select><option>private</option></select>';
  const input = document.querySelector("input");
  setTimeout(() => { input.hidden = false; }, 80);
  setTimeout(() => { input.disabled = false; }, 400);
  const hit = await run("wait", {match:"delayed",value:"control"});
  check(!input.disabled && !input.hidden && hit.text === "Visible enabled control found.");
  check((await run("fill",{ref:"r1",value:"wrong"})).error && input.value==="private");
  setTimeout(() => document.body.insertAdjacentHTML("beforeend","<p>private</p>"), 350);
  const message = await run("wait",{match:"private"});
  check(document.querySelector("p") && message.text === "Text found.");
});

inPage("click and key dispatch preserve their receipt before the next timer task", async () => {
  for (const op of ["click","press"]) {
    document.body.innerHTML = '<input aria-label="Query">';
    const ref = refOf(await see(),"Query");
    let advanced = false;
    document.querySelector("input").addEventListener(op==="click" ? "click" : "keydown",
      () => setTimeout(()=>{ advanced = true; },0));
    const result = await run(op,{ref,value:"Enter"});
    check(result.text?.includes("dispatched") && !advanced, op);
  }
});

inPage("fill, press and click report STOP on the triggering step", async () => {
  const missed = [];
  for (const [op,event] of [["fill","input"],["press","keydown"],["click","click"]]) {
    document.body.innerHTML = '<input aria-label="Query"><p>429 Too Many Requests</p><div role="alert" hidden>429 Too Many Requests</div>';
    const ref = refOf(await see(), "Query");
    const field = document.querySelector("input");
    field.addEventListener(event, () => queueMicrotask(() => document.querySelector("div").hidden = false));
    const result = await run(op,{ref,value:op === "press" ? "Enter" : "test"});
    if (!result.text?.includes("\nSTOP:")) missed.push([op,result]);
  }
  check(!missed.length, JSON.stringify(missed));
});

inPage("trusted fill recheck never restores focus or selection", async () => {
  document.body.innerHTML = '<input aria-label="Target" value="draft"><input value="human">';
  const [field,other] = document.querySelectorAll("input");
  const args = {ref:refOf(await see(),"Target"),value:"new",trusted:true};
  const verify = () => run("fill",{...args,phase:"verifyKeyboard"});
  check((await run("fill",args)).text && (await verify()).text);
  field.setSelectionRange(2,2);
  check((await verify()).error && field.selectionStart === 2 && field.selectionEnd === 2,"caret reset");
  field.select();
  other.focus();
  check((await verify()).error && document.activeElement === other && other.value === "human","focus stolen");
  const press={...args,value:"Enter"};
  check((await run("press",press)).text);
  other.focus();
  check((await run("press",{...press,phase:"verifyKeyboard"})).error && document.activeElement===other);
});

inPage("trusted fill selects the observed email and rejects stale clears", async () => {
  document.body.innerHTML = '<input type=email aria-label="Address" value="old@example.test">';
  const field = document.querySelector("input");
  const ref = refOf(await see(), "Address");
  const clear = () => run("fill",{ref,value:"",trusted:true});
  check((await clear()).text && getSelection().toString() === field.value);
  field.value = "human@example.test";
  check((await clear()).error && field.value === "human@example.test");
});

inPage("trusted fill refuses masked drafts and unverifiable clears", async () => {
  for (const markup of ['<input type=password value=secret>', '<input autocomplete=current-password value=secret>',
    '<input>', '<textarea>draft</textarea>', '<input readonly value=draft>']) {
    document.body.innerHTML = markup;
    const field = document.body.firstElementChild;
    field.setAttribute("aria-label","Query");
    const ref = refOf(await see(), "Query");
    check((await run("fill",{ref,value:"",trusted:true})).error, markup);
  }
});

inPage("trusted upload never follows a replacement, overwrites a selection or accepts synthetic change", async () => {
  for (const fault of ["clone","selected","synthetic","disabled","challenge"]) {
    document.body.innerHTML='<input type=file id=staged>';
    const el=document.querySelector("input");
    const args={ref:refOf(await see(),"staged"),value:"item.txt",trusted:true};
    check(/^\d+(-\d+){3}$/.test((await run("upload",args)).text));
    if(fault==="clone") el.replaceWith(el.cloneNode(true));
    if(fault==="disabled") el.disabled=true;
    if(fault==="challenge") document.body.insertAdjacentHTML("beforeend","<h1>Access denied</h1>");
    if(["selected","synthetic"].includes(fault)){
      const data=new DataTransfer();
      data.items.add(new File(["human"],args.value));
      el.files=data.files;
      el.dispatchEvent(new Event("change"));
    }
    const phase=fault==="synthetic"?"confirm":"verifyUpload";
    check((await run("upload",{...args,phase})).error, fault);
    if(el.files?.length) check(await el.files[0].text()==="human");
  }
});

inPage("trusted fill confirmation catches newly visible verification", async () => {
  document.body.innerHTML = '<input aria-label="Query"><input name="captcha" hidden>';
  const ref = refOf(await see(), "Query");
  const args = {ref,value:"test",trusted:true};
  check((await run("fill",args)).text);
  document.querySelector("input").value = args.value;
  document.querySelector("[hidden]").hidden = false;
  const result = await run("fill",{...args,phase:"confirm"});
  check(result.text?.includes("\nSTOP:"), JSON.stringify(result));
  document.querySelector("input").remove();
  for (const op of ["fill","click"]) {
    const missing = await run(op,{...args,phase:"confirm"});
    check(missing.error?.startsWith("STOP:"), JSON.stringify(missing));
  }
});

inPage("an absent or synthetic event cannot supply a trusted click receipt", async () => {
  document.body.innerHTML="<button>One</button>";
  const ref=refOf(await see(),"One");
  const click=phase=>run("click",{ref,trusted:true,phase});
  for (const synthetic of [false,true]) {
    check((await click("armClick")).text);
    if (synthetic) document.querySelector("button").click();
    check((await click("confirm")).error.includes("not confirmed"));
  }
});

inPage("a replaced page button can report a changed page marker but cannot hand off its ref", async () => {
  for (const fault of ["ok","other session","other ref","form","new nav","new table","hidden","ambiguous","unchanged","challenge","other table","truncated","changed again","old row"]) {
    const button = '<button type="button" role="link" aria-controls="grid"';
    const current = n => button+' aria-current="page">'+n+'</button>';
    const next = button+'>Next</button>';
    document.body.innerHTML = '<table id="outside"><tr><td>outside</td></tr></table><table id="grid"><tr><td>private cell</td></tr></table><nav>' +
      current(1)+next+'<textarea>private draft</textarea></nav>';
    const nav = document.querySelector("nav");
    if (fault === "form") document.body.appendChild(document.createElement("form")).append(nav);
    const original = nav.lastElementChild.previousElementSibling;
    let clicks = 0;
    nav.addEventListener("click", () => {
      clicks++;
      nav.firstElementChild.outerHTML = current(fault === "unchanged" ? 1 : 2);
      if (fault !== "old row") document.querySelector("#grid tr").outerHTML = "<tr><td>private cell after</td></tr>";
      nav.querySelector("button:last-of-type").outerHTML = next;
      if (fault === "new nav") nav.replaceWith(nav.cloneNode(true));
      if (fault === "new table") document.querySelector("#grid").outerHTML='<table id="grid"></table>';
      if (fault === "hidden") nav.hidden = true;
      if (fault === "ambiguous") nav.insertAdjacentHTML("beforeend",current(3));
    });
    const ref = refOf(await see(fault === "form" ? {} : {match:"Next"}),"Next");
    check((await run("click",{ref})).text, fault);
    if (fault === "challenge") document.body.insertAdjacentHTML("beforeend","<h1>Access denied</h1>");
    const result = await run("near",{ref,checkRef:fault === "other ref" ? "r0" : ref,
      session:fault === "other session" ? "B" : "A"});
    check(!result.checked && !result.text?.includes("private"),"marker alone unlocked writes");
    if (fault === "changed again") nav.firstElementChild.outerHTML = current(3);
    const rows = await run("rows",{checkRef:fault === "other ref" ? "r0" : ref, session:fault === "other session" ? "B" : "A",
      match:fault === "other table" ? "outside" : "private cell",limit:fault === "truncated" ? 3 : 100});
    if (fault === "ok") {
      check(rows.checked && result.text === "Page marker: 1 → 2.",JSON.stringify({result,rows}));
      check((await run("click",{ref})).error && clicks===1);
      check(refOf(await see({match:"Next"}),"Next") !== ref);
      nav.querySelector("button:last-of-type").replaceWith(original);
      check((await run("click",{ref})).error && clicks===1,"detached button was rearmed");
    } else {
      check(!rows.checked,fault);
    }
  }
});

inPage("click readback publishes a fillable ref for a delayed adjacent text input", async () => {
  document.body.innerHTML = '<button aria-controls="nick">Edit</button> <input id="nick" type="text" aria-label="Nickname" hidden>';
  const button = document.querySelector("button"), input = button.nextElementSibling;
  button.onclick = () => setTimeout(() => { input.hidden = false; }, 100);
  const before = await see();
  check(!before.includes("Nickname"),before);
  const ref = refOf(before,"Edit");
  check((await run("click",{ref})).text);
  // Match the automatic click preview delay in src/index.ts.
  await new Promise(resolve => setTimeout(resolve,120));
  const after = await run("near",{ref,checkRef:ref});
  check(after.checked && after.text,JSON.stringify(after));
  const field = refOf(after.text,"Nickname");
  check(field !== ref,after.text);
  const filled = await run("fill",{ref:field,value:"Alex"});
  check(filled.text && input.value === "Alex",JSON.stringify(filled));
});

inPage("a revealed input can be found by type even without a label", async () => {
  document.body.innerHTML = '<button aria-controls="nickname">Edit</button><input id="nickname" hidden>';
  const field = document.querySelector("input");
  document.querySelector("button").onclick = () => field.hidden = false;
  const ref = refOf(await see(),"Edit");
  check((await run("click",{ref})).text);
  const result = await run("near",{ref,checkRef:ref});
  check(/text input.*newly visible/.test(result.text),result.text);
  const found = await see({match:"input"});
  check(!found.includes("newly visible") && refOf(found,"nickname") === refOf(result.text,"nickname"));
  check((await run("wait",{match:"text input",value:"control"})).text);
});

inPage("adjacency alone never authorizes filling or discloses an indirect draft label", async () => {
  for (const target of ["other","unbound","linked"]) {
    const binding = target === "unbound" ? "" : 'aria-controls="' + (target === "other" ? "panel" : "nick") + '"';
    document.body.innerHTML = '<button ' + binding + '>Toggle</button><input hidden id="nick" aria-labelledby="note">' +
      '<div id="panel"></div><div id="note" hidden>Label <span contenteditable>PRIVATE-DRAFT</span></div>';
    const button = document.querySelector("button");
    const input = document.querySelector("input");
    const ref = refOf(await see(),"Toggle");
    check((await run("click",{ref})).text);
    input.hidden = false;
    const after = await run("near",{ref,checkRef:ref});
    check(after.text && !/PRIVATE-DRAFT|nick|Label/.test(after.text),JSON.stringify(after));
    check(!after.text.split("\n").some(line => line.startsWith("[") && !line.startsWith("["+ref+"]")));
    const predicted = "r"+(Number(ref.slice(1))+1);
    check((await run("fill",{ref:predicted,value:"overwrite"})).error && !input.value);
    const explicit = await see({match:"text input"});
    check(!explicit.includes("PRIVATE-DRAFT") && refOf(explicit,"nick"));
  }
});

inPage("a pending reveal cannot cross a new modal or expose a late draft", async () => {
  for (const change of ["modal","draft","navigation"]) {
    document.body.innerHTML = '<button>Edit</button><input hidden aria-label="Nickname"><dialog>Confirm</dialog>';
    const input = document.querySelector("input");
    const ref = refOf(await see(),"Edit");
    const href = location.href;
    check((await run("click",{ref})).text);
    const pending = run("near",{ref,checkRef:ref,expectedUrl:href});
    setTimeout(() => {
      if (change === "modal") document.querySelector("dialog").showModal();
      if (change === "draft") input.value = "human draft";
      if (change === "navigation") location.hash = "elsewhere";
      input.hidden = false;
    },20);
    const result = await pending;
    check(!/Nickname|human draft/.test(result.text ?? "") && input.hidden === false,change);
    if (change !== "draft") check(result.error,JSON.stringify(result));
  }
});

inPage("click readback excludes replaced, prefilled, password and independently revealed adjacent inputs", async () => {
  for (const fault of ["replacement","nonempty","password","no click"]) {
    document.body.innerHTML = '<button>Edit</button> <input type="text" aria-label="Nickname" hidden>';
    const button = document.querySelector("button"), input = button.nextElementSibling;
    button.onclick = () => {
      if (fault === "replacement") input.replaceWith(input.cloneNode());
      if (fault === "nonempty") input.value = "private draft";
      if (fault === "password") input.type = "password";
      button.nextElementSibling.hidden = false;
    };
    const ref = refOf(await see(),"Edit");
    if (fault === "no click") input.hidden = false;
    else check((await run("click",{ref})).text,fault);
    const after = await run("near",{ref,checkRef:ref});
    check(after.text && !/Nickname|private draft|password/.test(after.text) &&
      !after.text.split("\n").some(line => line.startsWith("[") && !line.startsWith("[" + ref + "]")),
      fault + ": " + JSON.stringify(after));
  }
});

inPage("scoped readback reports new controls but keeps neighboring drafts and nested records private", async () => {
  document.body.innerHTML = `
    <article data-id="A"><button>Expand</button>
      <section hidden>Two choices<select><option value="">Left</option><option>Right</option></select></section>
      <input value="private"><textarea>private</textarea><div contenteditable>private</div>
      <select><option>private</option></select>
      <article id="B">private <button>Unrelated</button></article></article>
    <article id="C">private</article>`;
  const btn = document.querySelector("button");
  let count=0;
  btn.onclick=()=>{ count++;document.querySelector("section").hidden=false; };
  const ref=refOf(await see({match:"Expand"}),"Expand");
  check((await run("click",{ref})).text && count===1);
  const after=await run("near",{ref,checkRef:ref});
  check(after.checked && after.text.includes("Two choices") && !/private|Unrelated/.test(after.text),after.text);
  const again=refOf(after.text,"Expand");
  check((await run("click",{ref:again})).error && count===1);
  const picker=refOf(after.text,"options:");
  check((await run("fill",{ref:picker,value:"Right"})).text);
  document.querySelector("article").dataset.id="other";
  check((await run("near",{ref:again})).error);
  check((await run("near",{ref:"r9999"})).error);
});

inPage("clearing a linked filter reports a changed plain status, never nearby records", async () => {
  for (const mode of ["plain","replaced","unlinked","unchanged","control"]) {
    document.body.innerHTML = '<input type=search value="A" aria-controls="tbl">' +
      '<table id=tbl aria-describedby="status"><tbody><tr><td>A</td></tr></tbody></table>' +
      '<div id=status role=status>Before</div>';
    const input = document.querySelector("input");
    const status = document.querySelector("#status");
    input.oninput = () => {
      document.querySelector("tbody").innerHTML += "<tr><td>Other account</td></tr>";
      if (mode === "replaced") status.replaceWith(status.cloneNode(true));
      if (mode === "unlinked") document.querySelector("table").removeAttribute("aria-describedby");
      if (mode === "control") status.innerHTML = "<textarea>Private</textarea>";
      else if (mode !== "unchanged") document.querySelector("#status").textContent = "2 total";
    };
    const ref = refOf(await see(),"search");
    const result = await run("fill",{ref,value:""});
    check(result.text && !/Before|Other account|Private/.test(result.text),JSON.stringify(result));
    check(result.text.includes("2 total") === (mode==="plain"),mode);
  }
});

inPage("near flags a changed disclosure once without exposing or opening it", async () => {
  for (const change of ["child","text","elsewhere","replacement","none"]) {
    document.body.innerHTML = `<form><button type="button">Submit</button></form>
      <details><summary>History</summary><p>private</p></details>
      <details><summary>Other</summary><p>private</p></details>`;
    const [panel,other] = document.querySelectorAll("details");
    const ref = refOf(await see(), "Submit");
    check((await run("click",{ref})).text);
    if (change === "child") panel.lastElementChild.textContent = "secret";
    if (change === "text") panel.lastElementChild.firstChild.data = "secret";
    if (change === "elsewhere") other.lastElementChild.textContent = "secret";
    if (change === "replacement") {
      panel.lastElementChild.textContent = "secret";
      panel.replaceWith(panel.cloneNode(true));
    }
    await Promise.resolve();
    const read = () => run("near",{ref,checkRef:ref});
    const after = await read();
    check(after.checked && !/secret|private|Other/.test(after.text) && !document.querySelector("details[open]"),after.text);
    check(after.text.includes("recently changed") === ["child","text"].includes(change),change + ": " + after.text);
    check(!(await read()).text.includes("recently changed"));
  }
});

inPage("near does not read other cards via a form, or expand a disclosure", async () => {
  document.body.innerHTML=`<form>
    <article><button type=button>Save A</button><output>A OK</output></article>
    <article><output>unrelated B</output></article>
    <button type=button>Check</button><output>Ready</output>
    <textarea>unrelated</textarea></form>
    <details><summary>History</summary>unrelated hidden</details>`;
  const initial=await see();
  const near=label=>run("near",{ref:refOf(initial,label)});
  const first=await near("Save A");
  check(first.text.includes("A OK") && !/unrelated|Ready|History/.test(first.text), first.text);
  const other=await near("Check");
  check(other.text.includes("Ready") && other.text.includes("History collapsed") &&
    !/unrelated|A OK/.test(other.text), other.text);
  check(other.text.includes("History collapsed (click to expand)") &&
    !document.querySelector("details").open && !initial.includes("click to expand"),other.text);
  const disclosure=refOf(other.text,"History");
  check((await run("click",{ref:disclosure})).text);
  const expanded=await run("near",{ref:disclosure,checkRef:disclosure});
  check(expanded.text.includes("History expanded") && expanded.text.includes("unrelated hidden") &&
    !expanded.text.includes("click to expand"),expanded.text);
  const anchor=refOf(initial,"Check");
  document.querySelector("form").replaceWith(document.querySelector("form").cloneNode(true));
  check((await run("near",{ref:anchor})).error);
});
