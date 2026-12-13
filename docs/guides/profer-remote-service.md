# 用 Pocket 连接 Profer 桌面

手机查看或继续电脑上的任务，使用桌面的「移动端连接」。如果要从桌面把任务交给另一台机器执行，请改看[独立 Core 指南](../../apps/core/resources/HEADLESS-README.md)。

## 客户端接入

1. 在电脑上打开 **设置 → 连接与设备 → 设备与连接 → 移动端连接**，打开「启用移动端连接」。等待服务就绪。该开关会保存，下次启动桌面时自动恢复。
2. 让手机和电脑接入同一可信局域网。在「设备配对」中，用 [Profer Pocket](https://github.com/Yuan-lai-ru-ci/Profer-pocket) 扫描一次性二维码。过期后点击「刷新配对码」。当前 Android 客户端使用原生工程，旧 Capacitor 工程仅供参考。
3. 在手机上选择会话并查看消息。需要手动连接时，展开「手动连接地址与凭据」，采用页面显示的地址和端口，不要从日志寻找凭据。
4. 不再使用某台设备时，在配对设备列表撤销它。关闭「启用移动端连接」会断开当前连接。

**不要转发配对码、凭据或包含它们的截图。** 这是远程操作入口，不是只读投屏。服务默认不开启；启用后默认监听 `0.0.0.0`，只需本机访问时可将 `PROFER_REMOTE_HOST` 设为 `127.0.0.1`。

## 构建与启动

- **端口不一致**：正式版默认 `7788`，开发版默认 `7789`。设置页保存的端口优先于 `PROFER_REMOTE_PORT`。端口被占用时可能顺延，以实际监听地址为准。
- **无法配对**：先看桌面服务状态；端口异常时按提示重试或更换端口。二维码失效要重新生成。桌面不托管旧平板 Web UI，用浏览器打开站点根路径不是配对步骤。
- **临时启动**：可为本次桌面进程设置 `PROFER_REMOTE=1`，不修改设置页的持久开关。需要固定连接凭据的受管环境可用 `PROFER_REMOTE_TOKEN`，不要写入项目或日志。
- **从源码构建**：在 `apps/electron/` 下运行 `bun run build:main` 构建主进程，或 `bun run build` 执行完整构建。

## 与桌面版的关系

[桌面服务](../../apps/electron/src/main/lib/remote-service.ts)使用 HTTP 与 WebSocket，通过 `agentEventBus` 广播 Agent 事件。配对与设备身份见 [remote-identity.ts](../../apps/electron/src/main/lib/remote-identity.ts)，界面见 [PocketModeSettings](../../apps/electron/src/renderer/components/settings/PocketModeSettings.tsx)。[旧平板设计](../archive/2026-08-07-tablet-settings-design.md)仅供追溯。

## 每日 Token 热力图查询

Pocket 欢迎页通过以下 WS 命令读取普通工作区的每日 Token 聚合：

```json
{"type":"get_workspace_heatmap_daily","workspaceId":"<workspace-id>"}
```

成功响应的 `data` 为按日期升序排列的数组：

```json
[{"date":"2026-08-21","tokens":3400}]
```

不存在的工作区或 team 工作区返回空数组；缺少、空字符串或非字符串 `workspaceId` 返回命令错误。筛选口径见[共享查询](../../apps/electron/src/main/lib/workspace-heatmap-query.ts)。
