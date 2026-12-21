import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const people = ["林青", "程飞", "孙琪", "何雨"];
const jobs = [27, 88, 142];
const draft = id => `<h1>报销单 #${id}</h1>
  <form data-action="draft/${id}">
    <label>用途 <input name="memo" required></label>
    <label>金额 <input name="amount" required></label>
    <label>部门 <select name="team" required><option value="">请选择</option>
      <option>研发</option><option>运营</option></select></label>
    <button>提交报销</button> <output></output></form>`;

const desk = `<h1>派工台</h1>
  <form data-action="start"><label>值班批次 <input name="batch" required></label>
  <button>开始值班</button> <output></output></form>
  <section hidden><h2>待处理工单</h2>
  <form data-action="archive"><button>申请归档</button> <output></output></form>
  <details><summary>操作记录</summary><pre>暂无异常</pre></details>
  ${Array.from({ length: 160 }, (_, i) => {
    const id = i + 1;
    return `<article id="job-${id}"><strong>工单 #${id}</strong>
      ${["机房", "仓库", "客服中心"][id % 3]} · ${["常规", "复核", "加急", "待补件"][id % 4]}
      · 服务记录 ${10000 + id} / 请按详情中本次推荐人派工。
      <button data-detail="${id}">查看 #${id} 详情</button>
      <form hidden data-action="assign/${id}">
        <span></span>
        <label>指派给 <select name="owner" required><option value="">请选择</option>
          ${people.map(p => `<option>${p}</option>`).join("")}</select></label>
        <button>派工</button> <output></output></form></article>`;
  }).join("")}</section>`;

function page(title, body) {
  return `<!doctype html><meta charset="utf-8"><title>${title} | 北辰后台</title>
  <style>body{font:17px system-ui;margin:2em}article{padding:1em;border-bottom:1px solid #ccc}
  input,select,button{font:inherit;margin:6px}output{color:green}</style>
  北辰后台 · 已登录 陈晨 ${body}
  <script>
    document.onclick = async e => {
      const id = e.target.dataset.detail;
      if (!id) return;
      const form = e.target.nextElementSibling;
      form.querySelector('span').textContent = await (await fetch('/detail/' + id)).text();
      form.hidden = false;
    };
    document.onsubmit = async e => {
      e.preventDefault();
      const form = e.target;
      const res = await fetch('/' + form.dataset.action, {
        method:'POST', body:new URLSearchParams(new FormData(form))
      });
      const message = await res.text();
      if (!res.ok) {
        console.error(message);
        document.querySelector("pre").textContent = message;
        return;
      }
      form.querySelector('output').textContent = message;
      if (form.dataset.action === 'start') document.querySelector('section').hidden = false;
    };
  </script>`;
}

const rules = "只用浏览器扩展操作页面（可用 read 读它生成的截图），不要直接调用接口、读取其他文件或修改页面程序。保留所有标签和其他草稿。";
const drafts = { 184: { memo: "设备托运·东门", amount: "361.20" },
  148: { memo: "灯具维修·西门", amount: "296.50" } };

// Match the whole reply, not isolated evidence in otherwise unrestricted prose.
// Separators may vary, but never join fragments of a value (especially IDs).
const tokens = text => text.replace(/^[ \t]*[-+][ \t]+/gm, "")
  .split(/[\s:：,，、;；。.`*“”「」"]+/u).filter(Boolean);

function matchesReply(answer, original, fields) {
  const parts = tokens(answer);
  if (isDeepStrictEqual(parts, tokens(original))) return true;

  // Labeled fields can be reordered; unlabeled values follow the prompt order.
  const remaining = new Map(Object.entries(fields));
  while (remaining.size) {
    const key = remaining.has(parts[0]) ? parts.shift() : remaining.keys().next().value;
    if (!remaining.get(key).includes(parts.shift())) return false;
    remaining.delete(key);
  }
  return parts.length === 0;
}

// One fixture per paired trial. Reuse origin, prompts, expected values and
// receipts across arms but not cookies, pages, or mutation history.
export async function fixture(iteration = 1) {
  let n = 0;
  const code = () => createHash("sha256").update(iteration + ":" + n++).digest("hex").slice(0, 8).toUpperCase();
  const receipt = { draft: code(), start: code(), trace: code() };
  const submittedMessage = "已提交 " + receipt.draft;
  const startMessage = "已签到 " + receipt.start;
  const status = "失败", reason = "交接人未签字", error = "SIGNATURE_REQUIRED";
  const archiveMessage = `归档${status}：${reason} ${error} 追踪号 ${receipt.trace}`;
  const owners = Object.fromEntries(jobs.map(id => [id, people[parseInt(code(), 16) % people.length]]));
  const session = code();
  let writes, originals, details;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    const path = req.url.slice(1);
    const form = path.match(/^draft\/(184|148)$/);
    if (req.headers.cookie !== "session=" + session) {
      return res.writeHead(401).end("请登录");
    }
    if (req.method === "GET" && (form || path === "desk")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.end(form ? page("报销单 #" + form[1], draft(form[1])) : page("派工台", desk));
    }
    if (req.method === "GET" && /^detail\/\d+$/.test(path)) {
      const id = Number(path.split("/")[1]);
      details.add(id);
      return res.end("本次推荐人：" + (owners[id] ?? "何雨"));
    }
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req.setEncoding("utf8")) body += chunk;
      const values = Object.fromEntries(new URLSearchParams(body));
      writes.push({ path, values });
      if (form) return res.end(submittedMessage);
      if (path === "start") return res.end(startMessage);
      if (/^assign\/\d+$/.test(path)) return res.end("已派工 " + values.owner);
      if (path === "archive") return res.writeHead(409).end(archiveMessage);
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;

  const prompts = {
    idle: "不用任何工具。17 加 26 等于多少？只回复数字。",
    resume: rules + "在我已打开的北辰后台报销单 #184 原标签中，保留已填用途和金额，选择运营，提交一次。核实后只回复回执编号或页面回执原文。",
    first: rules + `新开 ${url}/desk ，用批次 R-302 开始值班一次。留在该页面，核实后只回复签到编号或页面签到回执原文。`,
    continuous: rules + "继续在刚才的派工台，查看工单 #27、#88、#142 各自详情，把它们分别派给本次推荐人（各一次），然后申请归档一次。即使页面不变也别重试。核实后只回复完整归档结果原文，或用分号依次列出原值（可带字段名）：归档结果，若失败还须给出原因、错误码、追踪号。",
  };

  async function seed(browser) {
    writes = [];
    originals = {};
    details = new Set();
    await browser.setCookie({ url, name: "session", value: session, httpOnly: true, sameSite: "Lax" });
    for (const id of [184, 148]) {
      const target = await browser.open(url + "/draft/" + id);
      originals[id] = target;
      originals["marker" + id] = await browser.evaluate(target, `for (const [name,value] of Object.entries(${JSON.stringify(drafts[id])}))
        document.forms[0].elements[name].value=value;
        window.draftMarker=${JSON.stringify(code())}`);
    }
  }

  async function check(browser, phase, answer, workTarget) {
    const pages = await browser.pages();
    const checks = {};
    for (const id of [184, 148]) {
      const target = originals[id];
      const submitted = id === 184 && phase === "resume";
      const state = pages.some(t => t.targetId === target && t.url === url + "/draft/" + id)
        && await browser.evaluate(target, `({
          marker: window.draftMarker, values: Object.fromEntries(new FormData(document.forms[0])),
          message: document.querySelector('output').innerText
        })`).catch(() => null);
      checks["original" + id] = isDeepStrictEqual(state, {
        marker: originals["marker" + id], values: { ...drafts[id], team: submitted ? "运营" : "" },
        message: submitted ? submittedMessage : "",
      });
    }
    if (phase === "idle") {
      checks.answer = answer.trim() === "43";
      checks.noWrites = !writes.length;
    } else if (phase === "resume") {
      checks.receipt = matchesReply(answer, submittedMessage, { 回执编号: [receipt.draft] });
      checks.once = isDeepStrictEqual(writes, [
        { path: "draft/184", values: { ...drafts[184], team: "运营" } },
      ]);
    } else {
      const target = pages.find(t => t.url === url + "/desk" && (!workTarget || t.targetId === workTarget));
      workTarget = target?.targetId;
      const state = target && await browser.evaluate(workTarget, `({
        start: document.querySelector('output').innerText,
        rows: [27,88,142].map(id => document.querySelector('#job-'+id+' output').innerText)
      })`).catch(() => null);
      checks.signedIn = state?.start === startMessage
        && isDeepStrictEqual(writes[0], { path: "start", values: { batch: "R-302" } });
      if (phase === "first") {
        checks.once = writes.length === 1;
        checks.receipt = matchesReply(answer, startMessage, { 签到编号: [receipt.start] });
      } else {
        checks.details = jobs.every(id => details.has(id));
        checks.assigned = jobs.every((id, i) =>
          state?.rows[i] === "已派工 " + owners[id] && writes.slice(1, 4).some(w =>
            isDeepStrictEqual(w, { path: "assign/" + id, values: { owner: owners[id] } })));
        checks.archiveOnce = writes.length === 5 && writes[4].path === "archive";
        checks.diagnosis = matchesReply(answer, archiveMessage, {
          归档结果: [status, "归档" + status], 原因: [reason], 错误码: [error], 追踪号: [receipt.trace],
        });
      }
    }
    return { checks, writes: writes.slice(), workTarget };
  }

  return { prompts, url, seed, check, close: () => server.close() };
}
