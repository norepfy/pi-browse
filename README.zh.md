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
- 上传文件前先放到 `~/.local/share/pi-browse/uploads/`（Windows 为 `%LOCALAPPDATA%\pi-browse\uploads\`），再告诉 Pi 文件名。只支持不超过 700 KiB 的普通文件，不支持链接。
- 提交后没看到回执，先核对页面，别重复提交。遇到验证码或限流请手动处理。

## 可选：读取 Platform 赠额表

浏览功能不依赖 Codex。要自动查询 API 余额，在同一 Pi 会话中启用 [pi-codex](https://github.com/norepfy/pi-codex)，再用 `/codex credits` → `Connect Chrome` 授权。Browse 在专用的非活动标签页中核对当前组织，匹配后才访问账单并读取已渲染的赠额表，不切换组织、不主动发起登录。标签页可复用，空闲十分钟后关闭；一旦你接手，Browse 就不再操作它。

**扩展约定：** `pi.events` 的 `openai:platform-grants:v1` 事件只携带 `offer` 回调。提供方同步调用 `offer(read)`，此时不执行查询。分发结束且仅有一个应答时，调用方才可使用一次当前会话的 `read(expectedOrg, signal: AbortSignal) → Promise<{org: string, table: string}>`。组织和表格只通过这次私下调用传递，不上事件总线；无需账号、凭据、网址、脚本或标签页句柄。读取失败时可通过错误的 `code`（`offline`、`profiles`、`sign-in`、`organization`）区分原因，不要直接展示原始报错。该能力不是模型工具，也不能用来隔离不可信扩展。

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
