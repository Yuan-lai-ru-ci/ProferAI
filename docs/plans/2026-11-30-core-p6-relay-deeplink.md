# Core P6 实施记录：盲中继与配对深链

**日期：** 2026-11-30
**对应方案：** [2026-11-30-core-responsibility-and-connection.md](./2026-11-30-core-responsibility-and-connection.md) 的 P6（W7；W8 设备与推送按方案标注后置）。
**状态：** 中继参考服务、Core 出站中继代理、邀请中继线路与配对深链已实现并通过定向测试；生产级中继部署与 Windows 深链待现场验收。

## 1. 盲转发中继（参考实现：`tools/relay/relay-server.ts`）

```
Core（出站连接池）──register(token)──▶ 中继 dataPort
远端客户端 ──TCP──▶ 中继 publicPort(token 预分配) ──配对──▶ 池中 Core 连接 ──▶ Core 共享 TLS 端口
```

- token → publicPort 由部署方配置；未注册 token 的公网端口无空闲连接时直接断开。
- 中继只转发字节：Core 的 TLS 与 SPKI pin 端到端保留，中继无明文、不存 transcript。
- 协议：数据连接首行 `{"type":"register","token":"…"}\n`，随后进入空闲池；公网连接到达时与池中连接双向 pipe。
- 参考实现不含鉴权限流、TLS 接入与高可用，这些由实际中继服务承载。

## 2. Core 出站中继代理（`apps/core/src/relay-agent.ts`）

- 环境变量：`PROFER_CORE_RELAY_HOST` / `PORT` / `TOKEN` / `PUBLIC_URL`（缺一或非法整体忽略并告警）。
- 维持连接池（默认 4）到中继 dataPort；每条连接注册后与本机共享 TLS 端口 `127.0.0.1:<port>` 对接；连接被消费/断开后 500ms 退避自动补充；`stop()` 全部释放。
- Core 启动时（共享已开启且端口已发布）自动启动代理；共享未开启则告警提示“开启共享后需重启 Core”。
- 环境变量经 `pickLocalCoreEnvironment` 透传给桌面拉起的 Core 与独立 Core。

## 3. 邀请中的中继线路（`core/src/connection-service.ts` + `connection-host.ts`）

- `invite(..., extraEndpoints)`：附加地址必须是 HTTPS origin（无凭据/路径/query），≤16 条，与 LAN 地址合并去重。
- Core 的连接邀请路由在设置了 `PROFER_CORE_RELAY_PUBLIC_URL` 时自动附加中继入口；客户端仍按 Core 证书/SPKI pin 与一次性邀请 token 校验。

## 4. 配对深链（`apps/electron/src/main/lib/core-deep-link.ts`）

- `profer://core-pair#<base64url(JSON)>`：解码 → 直接走既有 `pairAndSelectCoreInvitation`（pin/一次性 token/期限校验不变）。
- 安装：打包版注册 `profer` 协议；macOS `open-url`、Windows/Linux `second-instance` 与首次启动 argv 都会分发；非法链接只记录原因，不触发配对。

## 5. 验证

- 定向测试：
  - 中继服务 3 项：双向盲转发、无空闲连接拒绝、未知 token 断开；
  - Core 中继代理 2 项：池维持/经受中继双向转发/消费后补充、stop 后不再补充；
  - 邀请附加线路 1 项：HTTPS origin 合并去重与非法地址拒绝；
  - 环境透传 1 项：RELAY_* 透传且不泄漏其他变量；
  - 配对深链 3 项：argv 提取、解码/过期/非法、handler 调用配对与忽略非配对链接。
- 类型检查：`@profer/core-daemon`、`@profer/electron`、`@profer/session-store`、`@profer/shared` 全部通过。
- 全量回归：
  - `apps/core`：**736 通过 / 1 skip / 0 fail**（分页契约修正后首次全绿）；
  - `packages/session-store`：258 通过 / 3 skip / 0 fail；
  - `apps/electron`：7366 项中 9 fail / 1 error，失败集合与基线逐项一致（无 P6 新增）；
  - `tools/relay`：3 项通过（不属任何包的全量套件，单独运行）。

## 6. 明确限制与后置项

- 参考中继不实现生产所需的鉴权重放、限流、TLS 前置与 HA；`PROFER_CORE_RELAY_*` 需由部署方注入。
- 中继代理要求**启动时共享已开启**；运行中切换共享需重启 Core。
- Windows 深链依赖打包注册与 second-instance（开发模式未注册协议）；真实三层网络验收待现场。
- W8（设备公钥与决策推送）按方案标注“后置、可裁剪”，本切片未实现。