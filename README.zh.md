<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-browse.svg" width="96" height="96" alt="pi-browse"></a>
</p>

<h1 align="center">pi-browse</h1>

<p align="center">
  <a href="README.md">English</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

让 [Pi](https://pi.dev/) 直接操作你已登录的 Chrome——接着填打开的表单，或在后台开新标签查资料，退出 Pi 不会关掉网页。

直接用自然语言说：

- 「帮我总结 Chrome 里打开的那篇关于 SQLite 的文章。」
- 「找到报销单 #184，把部门改成运营，其他字段别动，先不提交。」
- 「刚才点了提交没反应。帮我查一下页面提示和网络请求，别再点一次。」

## 一次性安装

需要 Linux、macOS 或 Windows、Node.js 22.19+、Chrome 120+ 和 Pi。

> **安装前请注意：** 启用后，同一系统用户下的其他进程也能读写这个 Chrome 个人资料中的普通网页，无需逐次授权。网页内容和表单值可能发给模型提供商并保存在会话里。只在可信环境中使用。

1. 安装 Pi 扩展：

   ```sh
   pi install npm:pi-buff-browse
   ```

   或使用 Git：`pi install git:github.com/norepfy/pi-browse`。请只选一种来源（`pibuff` 使用 Git）；切换前先在原安装范围执行 `pi remove <旧来源>`。

2. 在 Pi 中执行 `/reload`，再执行 `/setup-browse`。命令会准备安装文件并输出 Chrome 扩展目录。如果提示「Chrome 已连接」，就不需要继续了。

3. 打开 `chrome://extensions`，开启右上角**开发者模式**，点击**加载已解压的扩展程序**，选择上一步给出的目录（Linux/macOS 默认 `~/.local/share/pi-browse/chrome/`，Windows 默认 `%LOCALAPPDATA%\pi-browse\chrome\`，不是项目目录）。

4. 查看 Pi 底部状态栏：`💡 Chrome` 表示已连接，`🔌 Chrome` 表示未连接，重连后自动更新。若一直未连接，运行 `/setup-browse` 查看原因。

## 使用提示

- 保持开发者模式开启，只在一个 Chrome 个人资料中启用 Pi Browse。截图或排查时 Chrome 可能显示调试横幅。
- 按当前打开或正在加载的完整网址匹配已有标签页，包括查询参数和网址片段（`#` 后的部分）。重定向后网址可能改变。需要独立副本时，明确说“另开一个新标签页”。
- 工作页不会自动关闭。你可以按标题或网址让 Pi 关闭已有标签页；有多个匹配项时，请指明是哪一个。关闭前 Browse 会再次核对已查看的页面，发现可能的草稿或嵌入页面时会保留该页。
- 如果你接手了 Browse 正在使用的标签页（切换、选中、移动、拆出、固定、分组或分屏），Browse 会立即停止通过原有句柄操作该页并收回后台归属权。如需继续处理，请重新通过 `tabs` 和 `see` 按普通工作页查看。
- 页面休眠或加载失败时，Browse 会提示原因，不会擅自刷新。你可以在 Chrome 里唤醒原页，或让 Pi 另开一页。即使停止加载，只要原页面仍可操作，就能接续草稿。
- 后台请求失败会在 `net` 中显示，但不会锁定标签页。重复操作同一控件前先核实结果；同期请求失败仅作排查线索。页面上出现验证控件时会提示，不阻止无关操作。主文档返回 HTTP 403/429 时仍停止编辑。
- 上传文件前先放到 `~/.local/share/pi-browse/uploads/`（Windows 为 `%LOCALAPPDATA%\pi-browse\uploads\`），再告诉 Pi 文件名。只支持不超过 700 KiB 的普通文件，不支持链接。
- 提交后没看到回执，先核对页面，别重复提交。遇到验证码或限流请手动处理。

## 可选：读取 Platform 赠额表

浏览功能不依赖 Codex。要自动查询 API 余额，在同一 Pi 会话中启用 [pi-codex](https://github.com/norepfy/pi-codex)，再用 `/codex credits` → `Connect Chrome` 授权。Browse 在专用的非活动标签页中核对当前组织，匹配后才访问账单并读取已渲染的赠额表，不切换组织、不主动发起登录。查询时标签栏可能短暂出现一个临时页。无论查询成功或失败，Browse 都会在结束时关闭仍由自己控制的页面。如果临时页切到前台，Browse 会把它留给你。本次查询可另开一个后台页，从核对组织重新开始，不切走你的页面。每次查询最多补开一次。单纯的后台跳转或关闭失败不会触发补开；若无法确认页面归属，当前扩展后台进程会等该页关闭或切到前台后再允许新查询。

**扩展约定：** `pi.events` 的 `openai:platform-grants:v2` 事件只携带 `offer` 回调。提供方同步调用 `offer(read)`，此时不执行查询。分发结束且仅有一个应答时，调用方才可使用一次当前会话的 `read(expectedOrg, signal: AbortSignal) → Promise<{org: string, tables: string[][][]}>`。取消信号只撤销本次请求。最后一个请求取消后，读取方不再发起跳转或补开页面，只清理仍由自己控制的临时页。组织和表格只通过这次私下调用传递，不上事件总线；无需账号、凭据、网址、脚本或标签页句柄。读取失败时可通过错误的 `code`（`offline`、`profiles`、`sign-in`、`organization`）区分原因，不要直接展示原始报错。该能力不是模型工具，也不能用来隔离不可信扩展。

<details>
<summary>更新与卸载</summary>

用 `pi list` 找到 `pi-browse` 安装目录，下面的 `node` 命令都在该目录执行。

**更新：** 运行 `pi update npm:pi-buff-browse`（Git 安装用 `pi update git:github.com/norepfy/pi-browse`），然后在 Pi 中执行 `/reload` 或重启 Pi。交互会话首次连接 Chrome 时会自动同步已安装的扩展（版本一致不重载，浏览器正忙则稍后重试）。旧项目不会自动降级新版。

若提示更新未确认，用 `node native/install.mjs --status` 检查版本。确认权限和浏览器任务状态后，可手动执行 `node native/install.mjs` 和 `node native/install.mjs --reload`。

**卸载：** 先在 `chrome://extensions` 移除 Pi Browse，再运行：

```sh
node native/install.mjs --uninstall
pi remove npm:pi-buff-browse
```

Git 安装请将第二行改为 `pi remove git:github.com/norepfy/pi-browse`。`uploads/` 里的文件会被保留。

</details>

<details>
<summary>自定义 Chrome 数据目录</summary>

- **Windows：** Chrome 原生消息注册项由同一系统用户的所有个人资料共享。新安装只支持默认目录；如需隔离，请使用独立的 Windows 用户。安装器不会覆盖指向其他位置的注册项。
- **Linux/macOS：** 安装和运行 Pi 时设置相同的 `PI_BROWSE_USER_DATA_DIR`（指向 Chrome 的 `--user-data-dir`，不是其中的 `Default`）。如需更改 `~/.local/share/pi-browse`，另设 `PI_BROWSE_DIR` 为绝对路径，必须同时指定 `PI_BROWSE_USER_DATA_DIR`。

</details>
