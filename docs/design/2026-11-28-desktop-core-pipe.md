# 桌面 ↔ 内嵌 Core 管道直连（2026-11-28）

> **归档状态（2026-12-01）：** 内嵌 Core 管道已随「桌面直跑 / 独立 Core」拆分移除；桌面本地任务改由 Electron 主进程直接执行，本文仅保留设计历史。

## 目标

桌面与**由桌面拉起的内嵌本机 Core**之间不再使用 HTTP/WS、监听端口或 API Token。
远程 Core、显式独立本机 Core、局域网共享与移动端连接保持原有 HTTP/WS/TCP 不变。

## 传输矩阵

| 目标 | 传输 | 鉴权 |
|---|---|---|
| 内嵌本机 Core（桌面拉起） | stdin/stdout 上的 NUL 分隔 JSON-RPC 帧 | 进程边界；内部 owner 凭据不离开进程 |
| 独立本机 Core | HTTP + WS | owner 文件/Token |
| 远程 Core | HTTP + WS | Bearer / TLS pin |
| 配对设备 / 移动端 / 局域网共享 | HTTPS + WSS（CoreConnectionHost） | binding 凭据 |
| 桌面 pocket 服务 | TCP | 既有配对凭据 |

内嵌管道模式下 Core **不再监听 owner HTTP 端口**；只剩共享开启时的 LAN TLS 监听。

## 帧与协议

- 每帧 UTF-8 JSON + 单个 NUL 结尾；实现位于 `packages/shared/src/core-pipe-protocol.ts`。
- 请求：`{ jsonrpc:'2.0', id, method:'core.request', params:{ method, path, body? } }`
- 命令：`{ jsonrpc:'2.0', id, method:'core.command', params:{ command } }`（复用 WS 命令形状与 `_cmdId`）
- 通知：`core.hello` / `core.event` / `core.pong` / `core.host_request`
- 单帧上限 100 MiB；发送队列 256 MiB，溢出即关闭管道并依赖快照恢复。
- 请求体仍受各路由原有上限约束（附件 14 MB + 4 KB、默认 4 MB、Planning 1 MB）。

## Core 侧实现

`apps/core/src/index.ts` 在 `PROFER_CORE_DESKTOP_PIPE=1` 时：
1. 把 console 日志重定向到 stderr，stdout 专用于协议帧；
2. `createCoreServer` 只创建不 `listen`，复用其 request 监听与 WS 网关；
3. `desktop-pipe.ts` 把帧转成虚拟 req/res 调用同一处理器，命令与事件接入同一网关 socket；
4. stdin EOF / 帧错误 / 背压溢出触发统一关闭；关闭完成显式 `process.exit`，避免“已停服但进程不退”。

## Electron 侧实现

`CoreClient` 通过既有 `fetchImpl` / `webSocketFactory` 注入点接入 `core-pipe-transport.ts`：
- 请求映射为 `core.request`，响应构造为 `Response`；
- 命令帧与 WS 命令完全同形，事件/宿主请求原样投递；
- 健康检查 2s 硬顶，其余请求 30s；取消与超时都会清理等待项；
- `core-lifecycle.ts` 默认在 macOS/Linux 用管道，Windows 在打包冒烟通过前保持 HTTP。

## 回退与验证

- 回退：`PROFER_CORE_LOCAL_TRANSPORT=http`。
- 验证：`bun run typecheck`、`bun test --isolate`；开发版冷启动、会话、预设、历史分组、Core 终止自动重启；
- 共享关闭时对 Core 进程执行 `lsof -a -p <pid> -iTCP -sTCP:LISTEN` 应为空；开启共享时只应有 CoreConnectionHost 端口。
