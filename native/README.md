# pi-browse Native Messaging

Chrome MV3：根据 `chrome/manifest.json` 的固定公钥计算扩展 ID：
`aoebkilgolidopblipfbddagbhnbnjlc`。连接层需要 `nativeMessaging` 和 `alarms` 权限。

- 模块型 service worker 顶层调用一次 `import { connect } from "./connect.js"; connect(handle);`。
  `async handle(payload)` 返回 JSON 值，失败 throw Error。请求可并发，独立返回。
- Pi 侧 `import { request } from "./native/client.mjs"; await request(payload, signal);`。
  signal 为可选 AbortSignal，默认超时 60 秒。超时、取消、断连不重发，也不保证动作未执行。
  请求连同协议字段最多 1 MiB，响应最多 16 MiB。

[安装与卸载](../README.md#一次性安装)。多个 Chrome 个人资料同时连接时拒绝分发，不猜测目标。

用户级部署固定在 `~/.local/share/pi-browse/`，Chrome 扩展也复制到其 `chrome/` 子目录；从不同项目运行安装器会更新同一份副本。首次调用未连接时会自动注册 Native Messaging 并给出剩余 Chrome 手动步骤。私有 socket 目录默认 `~/.local/share/pi-browse`（0700），同一系统用户的进程均可操作浏览器。
隔离联调请在安装和 Pi 进程中指定同一 `PI_BROWSE_DIR` 绝对路径，安装时另设
`PI_BROWSE_USER_DATA_DIR` 为临时 Chrome `--user-data-dir`（不是 Default 子目录）。
`node --test native/*.test.mjs` 使用临时目录，不访问日常 Chrome。
