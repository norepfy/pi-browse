# pi-browse

[English](README.md)

让 Pi 直接用你已登录的 Chrome。它可以接着填你打开的表单，也可以在后台开新标签查资料。退出 Pi 不会关掉网页。

直接告诉 Pi 你想做什么，比如：

- 「帮我总结 Chrome 里打开的那篇关于 SQLite 的文章。」
- 「找到报销单 #184，把部门改成运营，其他字段别动，先不提交。」
- 「刚才点了提交没反应。帮我查一下页面提示和网络请求，别再点一次。」

## 一次性安装

需要 Linux、macOS 或 Windows、Node.js 22.19+、Chrome 120+ 和 Pi。

> **安装前请注意**：启用后，同一系统用户下的其他进程也能读写这个 Chrome 个人资料中的普通网页，无需逐次授权。网页内容和表单值可能发给模型提供商并保存在会话里。只在可信环境中使用。

**1. 在终端安装 Pi 扩展。**

```sh
pi install git:github.com/norepfy/pi-browse
```

**2. 在 Pi 中执行 `/reload`，再执行 `/pi-browse-setup`。**

命令会准备安装文件并显示 Chrome 扩展目录。如果提示「Chrome 已连接」，就不需要继续了。

**3. 在 Chrome 里打开 `chrome://extensions`。**

打开右上角的「开发者模式」，点击「加载已解压的扩展程序」，选择上一步给出的目录（Linux/macOS 默认是 `~/.local/share/pi-browse/chrome/`，Windows 默认是 `%LOCALAPPDATA%\pi-browse\chrome\`，不是项目目录）。

**4. 回到 Pi，查看底部状态栏。** 连接时显示「💡 Chrome」，断开时显示「🔌 Chrome」，重连后自动更新。若一直未连接，运行 `/pi-browse-setup` 查看原因。

## 使用提示

- 保持开发者模式开启，只在一个 Chrome 个人资料中启用 Pi Browse。截图或排查问题时，Chrome 可能显示调试横幅。
- 上传文件前，先把文件放进 `~/.local/share/pi-browse/uploads/`（Windows 为 `%LOCALAPPDATA%\pi-browse\uploads\`），再告诉 Pi 文件名。只支持不超过 700 KiB 的普通文件，不支持链接。
- 提交后没看到回执，先核对页面，别重复提交。遇到验证码或限流时，停下来手动处理。

## 更新与卸载

用 `pi list` 找到 pi-browse 的安装目录。下面的 `node` 命令都在这个目录里执行。

**更新**：运行 `pi update git:github.com/norepfy/pi-browse`，然后在 Pi 中执行 `/reload` 或重启 Pi。交互会话首次连接 Chrome 时会自动同步已安装的扩展；版本一致不重载，浏览器正忙则稍后重试。旧项目不会自动降级新版。

若提示更新未确认，用 `node native/install.mjs --status` 检查版本。确认权限和浏览器任务状态后，可手动执行 `node native/install.mjs` 和 `node native/install.mjs --reload`。

**卸载**：先在 `chrome://extensions` 移除 Pi Browse，再运行：

```sh
node native/install.mjs --uninstall
pi remove git:github.com/norepfy/pi-browse
```

卸载会保留 `uploads/` 里的文件。

## 自定义 Chrome 数据目录

Windows 的 Chrome 注册项由同一系统用户的所有个人资料共享。新安装只支持默认目录；如需隔离，请使用独立的 Windows 用户。安装器不会覆盖指向其他位置的注册项。

Linux/macOS 如需使用非默认 Chrome 数据目录，请在安装和运行 Pi 时设置相同的 `PI_BROWSE_USER_DATA_DIR`，指向 Chrome 的 `--user-data-dir`，不是其中的 `Default`。如需更改默认的 `~/.local/share/pi-browse`，另设 `PI_BROWSE_DIR` 为绝对路径，必须同时指定 `PI_BROWSE_USER_DATA_DIR`。
