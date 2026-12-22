import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isolated, launch, until } from "../bench/chrome.mjs";
import { page } from "../chrome/page.js";

async function search(page, mode, query) {
  const run = (op, opts) => page({ session: "A", op, ...opts });
  const row = (key, status = "Dispatched") =>
    `<tr><td>Juniper</td><td>${key}</td><td>${status}</td></tr>`;
  const other = "<tr><td>Cedar</td><td>M-825</td><td>Pending</td></tr>";
  const initial = mode === "unchanged" ? row(query) : mode === "filtered" ? other + row(query) : other;
  document.body.innerHTML = `
    <input type="search" aria-label="Find order" aria-controls="orders">
    <table id="orders">
      <thead><tr><th>Site</th><th>Order</th><th>Status</th></tr></thead>
      <tbody>${initial}</tbody>
    </table>
    <textarea>PrivateDraft</textarea>
    <table id="unrelated"><tbody></tbody></table>`;
  const input = document.querySelector("input");
  const orders = document.querySelector("#orders");
  if (mode === "unlinked") input.removeAttribute("aria-controls");
  input.oninput = () => {
    document.querySelector("#unrelated tbody").innerHTML =
      `<tr><td>${query}</td><td>UnrelatedRecord</td></tr>`;
    if (mode === "unchanged") return;
    if (mode === "replaced") orders.replaceWith(orders.cloneNode(true));
    const body = document.querySelector("#orders tbody");
    if (mode === "filtered") body.deleteRow(0);
    else if (mode === "partial") body.innerHTML = row(query + "9");
    else if (mode === "regex") body.innerHTML = row(query.replace(".", "X"));
    else if (mode === "multiple") body.innerHTML = row(query) + other;
    else if (mode === "control") body.innerHTML = row(query, "<button>CancelOrder</button>");
    else if (mode === "draft") body.innerHTML = row(query, '<input value="RowDraft">');
    else body.innerHTML = row(query);
  };

  const view = await run("see");
  const ref = view.text?.split("\n").find(line => line.includes("Find order") && line.startsWith("["))
    ?.match(/^\[(\w+)\]/)?.[1];
  if (!ref) throw Error(JSON.stringify(view));
  const reply = await run("fill", { ref, value: query });
  return { reply, value: input.value, fired: !!document.querySelector("#unrelated td") };
}

test("search fill reports only a changed, exact, single plain row from its controlled table", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-search-"));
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
  const tab = await chrome.open("about:blank");
  await until(() => chrome.evaluate(tab, "document.hasFocus()"), "page focus");
  const query = "K.427";
  const positive = ["exact", "filtered"];
  const negative = ["unchanged", "replaced", "partial", "regex", "multiple", "control", "draft", "unlinked"];
  for (const mode of [...positive, ...negative]) {
    await t.test(mode, async () => {
      const { reply, value, fired } = await chrome.evaluate(tab,
        `(${search})(${page}, ${JSON.stringify(mode)}, ${JSON.stringify(query)})`);
      assert.equal(value, query);
      assert.ok(fired, "input handler did not run");
      assert.ok(reply.text, JSON.stringify(reply));
      assert.doesNotMatch(reply.text, /PrivateDraft|RowDraft|UnrelatedRecord|CancelOrder|Cedar|M-825/);
      if (positive.includes(mode)) {
        for (const cell of ["Juniper", query, "Dispatched"]) assert.ok(reply.text.includes(cell), reply.text);
      } else {
        // The field value itself may be echoed; the other cells must not be.
        assert.doesNotMatch(reply.text, /Juniper|Dispatched|K\.4279|KX427/);
      }
    });
  }
});
