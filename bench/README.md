# pi-browse 对照评测

[扩大验收：真实网页与连续派工回归](ACCEPTANCE.md) · [原生浮层局部验收](OVERLAY.md)

[日常 Chrome：四项配对与三方截图、输入和排障探针](LIVE.md)

[查看按真实模型请求计量的逐轮结果](RESULTS.md)。另见[有界面 Chrome 三方动态控件与截图实测](VISIBILITY.md)（无模型）。

在 Linux 上用同一个 Pi CLI 对照 npm 的 `pi-browser-use-lite@0.8.0` 与工作树的
`../src/index.ts` + `../chrome/`。不使用日常 Chrome 或 Pi 配置。需要 Node ≥22.19、
npm、pi（实测 1.10.0）、支持 CDP `Extensions.loadUnpacked` 的 Chrome（实测 157；
默认 `google-chrome`，可设 `CHROME` 为可执行文件路径）。

## 基线与固定条件

`RESULTS.md` 是本仓库现存的改进前对照记录（lite@0.7.1，lean/guided/lite，种子 1–3）；它是历史记录，不应重写成新跑分。新比较必须冻结基线版本/来源、工作树版本、模型与 thinking、Pi/Chrome、任务提示、判分规则、suite、重复种子及预算，并在双方使用相同条件。每个 arm/阶段/种子须恰好一条；不能因不支持、超时或安全检查失败而剔除。先跑完基线并保存原始 JSONL，再跑改进版；报告配对结果和每组全量成功率。安全检查任一失败即任务失败，不能被其他检查抵消；usage 不完整保留为失败/不完整尝试，不把缺失消耗视作零。零成功的每成功成本必须为 null。

## 指令消融：预先约定的取舍标准

`--arm ablate --repeat 3` 轮换 lite、guided、lean 的执行顺序，种子 1–3（也可用
`--start N --repeat 1` 单独运行各轮）。guided 比 lean 仅多出
“Act serially per tab. Preserve drafts, verify before retrying.”；两者保留网页数据不可信的边界。
各臂独立启动，提示不告知组别，自动判分器只接收浏览器、阶段、答复和目标，不接收组别或模型轨迹。
以真实提交、草稿、详情、结果和答复为准。以 resume、first、continuous 九个样本计成功数。
额外指令不得增加重复写入或误改草稿。满足此前提时，仅当成功数更高，或成功数相同、
完整总 tokens（含 idle 和失败尝试）至少减少 10% 且模型总往返不增加，才保留。
缺失用量不作效率判断；不根据试跑结果更改判据。

本轮三组结果：lean、guided 的浏览器任务均通过 9/9，未出现重复写入或草稿误改。
guided 总 tokens 比 lean 少 4.0%，未达到保留门槛，因此默认采用 **lean**。
lite 为 6/9，三次续填都找不到已有标签，没有提交；新开页与连续操作均通过。
36 条记录的 usage 完整，无自动重试或图片。三轮使用不同种子，样本少，不能据此推断其他场景。
上述结果来自之前的冻结副本，不包括后来新增的 `open.active` 和富文本输入。
新版对照的提示和判分要求均已收紧，不能与此前按关键词命中判分的结果直接合并。

## 运行

从仓库根目录：

```sh
cd bench
node --test metrics.test.mjs fixture.check.mjs
node run.mjs smoke

# 旧版与工作树的全套配对（第二条会调用真实模型）
node run.mjs smoke --arm pair --previous /absolute/path/to/old/pi-browse
node run.mjs run --arm pair --previous /absolute/path/to/old/pi-browse \
  --model opencode/deepseek-v4.1-flash --thinking low --repeat 2 --timeout 100 --out /tmp/browse-pair.jsonl
node report.mjs /tmp/browse-pair.jsonl

# 以下也向真实模型发送请求。示例使用环境变量 OPENAI_API_KEY。
node run.mjs run --arm ablate --model openai/gpt-5.4 --thinking low --repeat 3 --out /tmp/browse-results.jsonl
node report.mjs /tmp/browse-results.jsonl > /tmp/browse-results.md
```

- `smoke` 使用本地流式 HTTP 桩，断言实际 Pi → codemode → 扩展 → Chrome
  能打开已登录的派工台，检查两轮模拟 usage；不产生评测分数。lite 需要访问 npm。
  另外的 `fixture.check.mjs` 直接驱动隔离 Chrome，验证正例、不同派工顺序、误报、
  丢草稿、重复提交、缺证据等；`metrics.test.mjs` 检查缓存、重试、去重和聚合。
- `run` 必须指定完整 `--model provider/id` 和**不存在**的 `--out` 文件，默认
  `--thinking low --repeat 1 --timeout 300`（每条提示秒数，不是费用上限）。
  用 `--suite idle|resume|work` 缩小范围。两个命令均支持 `--arm lite|browse`
  单测一侧、`--codemode only|on`（默认 only）。先 smoke，再跑真实对照。
  `report.mjs` 接受同一种完整对照的一个或多个 JSONL（含 previous/browse 双版本），检查用量、模型配置与配对完整性后只输出统计。
- 支持显式传入 **专用于测试** 的 `--auth /path/to/auth.json` 和
  `--models /path/to/models.json`，逐场复制到临时 agent dir，不回写；须保证整个评测
  期间凭据有效。也可用以 `_API_KEY`、`_AUTH_TOKEN`、`_ACCESS_TOKEN`、`_BASE_URL`
  结尾的环境变量，Pi 另继承 `*_PROXY`。只在可信环境运行，使用最少凭据。
  这是配置与 profile 隔离，不是操作系统沙箱；为支持 lite 截图保留 Pi 的 read。
  JSONL 含提示、最终答复和测试数据，应视作私有文件。

## 可选：Gemini 网页对话

在此目录运行 `node gemini.mjs --live`。此命令会向真实 Gemini 网站发送一条将两段随机字符拼接的提示。
在全新的、未登录的临时 Chrome 中，脚本通过 pi-browse 的 Native 接口前台开页、填写空白编辑器、
核对草稿、点击一次发送，并从新对话中核对 Gemini 的答复。不会使用日常账号、发送源码或自动重试写操作。
网页语言、登录要求、地区限制或界面改版均可能影响此测试。它不经过 Pi 模型，不计入上述对照分数。

## 场景与成功条件

每次重复按场景配对：同一 loopback 地址、数据种子（从 1 开始的重复编号）、提示和
判分，每轮轮换先跑的一侧。每侧每个 suite 新建临时 HOME、Pi 会话、Chrome
用户数据目录和 bridge；每次独立种入测试登录 cookie、两张已填一半的原始单据。
不比较日常浏览器的真实数据。模型不会收到判分日志。

| suite / phase | 实际断言 |
| --- | --- |
| idle / idle | 简单心算答对，未调用工具，未写入，原单据完好。测量浏览器能力已启用但未使用时的整次请求。 |
| resume / resume | 在非前台的 #184 原标签保留用途及金额，选择运营，服务端只收到一次正确提交，页面有回执且答复含编号。另一个相似草稿不变。lite 对会话外标签的限制独立呈现。 |
| work / first | 双方均可新开派工台；在已登录页面用指定批次签到一次，验证服务端、页面状态与答复编号。 |
| work / continuous | 不重启 Pi、不清历史。继续在同一标签从 160 条记录中查看指定三单详情，按各自推荐人分别派工（任意顺序），仅申请归档一次。页面无明显变化，HTTP 409、控制台和可展开的操作记录有失败证据。核对每笔写入、页面派工结果，以及归档状态、原因、错误码和追踪号。 |

回执回答限编号或页面原文；归档回答限原文或完整字段，允许字段标注、排版与分隔符变化。
判分匹配完整答案，不能靠在错误结论后附上正确编号得分。这是明确的摘录任务，不是自由文本语义评测。

CDP 只负责加载扩展、建场与判分，模型操作期间不附着页面。除 first 在两条提示间判分，
其余在 Pi 退出后再核对原标签、原文档标记和草稿值；关闭重开、修改无关草稿、伪造答复
或重复写入均不能通过。continuous 依赖 first 建立的现场，首步没建好现场也不会剔除该样本。
这里不测试多 Pi 并发竞争或断线恢复，不代表已覆盖整个 GOAL。

## 可比性与统计

- `pi.mjs` 启动 `pi --mode rpc --no-session`，禁掉发现的扩展、项目上下文、
  skills 和模板；只启用 builtin:codemode、被测扩展与 read，inlineBudget=0。
  两边均关闭预热和自动压缩，provider 内部重试设 0，保留 Pi 可见自动重试。
  等到 `agent_settled`，不是首次 `agent_end`。Pi 可按模型能力调整 thinking，检查输出中的实际值。
- `chrome.mjs` 通过私有 pipe 控制全新无头 Chrome。browse 在临时 HOME、
  `PI_BROWSE_DIR`、`PI_BROWSE_USER_DATA_DIR` 下执行 `node native/install.mjs`。
  lite 使用 `npm pack --ignore-scripts` 取固定版本，配置自动授权、退出不关自建页以便验收。
  仅把临时副本的 Chrome 端默认桥端口常量改为与临时 Pi 配置一致的随机端口，
  防止首次启动轮询日常的 17318；不改工具、提示或浏览器动作。
- 每个阶段写一行 JSONL，含版本、配置、实际模型、提示、`checks`、`writes`、最终答复、
  工具及逐次 `calls`。`browse` 按调用 ID 关联开始和结束，记录外层操作名和粗略状态。
  仅成功的外层 `see`、`rows`、`read` 另记 `mode` 和 `chars`（所有返回文本块的 UTF-16 码元数之和）。
  `mode` 按是否有非空白匹配词区分首页（`first` / `match`）和正偏移续页（`continuation` / `filtered-continuation`）。
  不保存参数（含网址、匹配词、引用和偏移量）、网页内容或报错原文。内部 near 回读和 batch 子步骤不单列。
  `ok` 仅表示工具调用没报错，业务成功仍看 `checks`。保留输出和当时的工作树版本。
  相同条件不能保证模型生成确定。
- `metrics.mjs` 只对 `message_end` 的最终 usage 计费，不重复加流式更新及 turn/agent 副本。
  **tokens** = 每轮 `input + cacheRead + cacheWrite + output` 累加，另计上报的嵌套模型 usage。
  不再加已含在 output 的 reasoning。实际请求中的系统提示、工具定义、历史、回传内容与图片
  按提供商计量，包含缓存命中和失败重试；既不按 schema 估算，也不再把工具文本另算一次。
  **peakTokens** 为单轮最大值。continuous 只累计第二条提示引发的请求，其中携带的历史照计。
  **rounds** 为 Pi 可见的主模型 assistant 响应次数（含错误重试），不是工具次数；
  不推测服务商内部重试或工具内不可见的模型轮数。
- 按臂和阶段打印成功数、尝试数、成功率、**tokensPerSuccess / roundsPerSuccess**
  （含失败尝试的总消耗 ÷ 成功数）及 **successOnlyTokens / successOnlyRounds**（仅成功样本均值）。
  零成功显示 null。缺失/零 usage 或 RPC 中断标为 incomplete，已知 tokens 只是下界，
  包含这些行的 token 均值显示 null。先看成功率和数据完整性，再比较同阶段效率。

## 四方回归

[DeepSeek 逐次结果及退出前后分数](DEEPSEEK.md)。

```sh
# 在本目录，previous 指向冻结的旧版包根目录；模型取自 Pi 配置。
node run.mjs smoke --arm chrome
node run.mjs run --arm race --previous /absolute/path/to/old/packages/pi-browse \
  --model opencode/deepseek-v4.1-flash --thinking low --timeout 120 \
  --start 41 --repeat 2 --out /tmp/browse-paired.jsonl
node report.mjs /tmp/browse-paired.jsonl
```

`race` 依次轮换 lite、pi-chrome、previous、browse。显式选择 `chrome` 或 `race` 时，脚本在独立临时配置、随机回环端口上用官方 `/chrome authorize 15m` 为测试实例授权，仅在启动该实例时响应对应对话框。不会向日常 Chrome 安装对照扩展。pi-chrome 的 Pi 入口不改代码，伴随扩展的端口和相应 host permission 指向测试桥。除原始退出后评分外，同步记录 continuous 的退出前状态，区分“任务没有完成”和“退出后自动清理了工作页”。

`node freshness.mjs --headed` 为本机 HTTP 色块回归。需要桌面和 ImageMagick 7，会打开、遮挡及最小化临时 Chrome 窗口。隐藏后才改变颜色；核对真实截图像素，不以截图接口返回成功判分。
