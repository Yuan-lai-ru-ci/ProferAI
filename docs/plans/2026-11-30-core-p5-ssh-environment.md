# Core P5 实施记录：SSH 执行环境

**日期：** 2026-11-30
**对应方案：** [2026-11-30-core-responsibility-and-connection.md](./2026-11-30-core-responsibility-and-connection.md) 的 P5（W6）。
**状态：** SSH 传输、远端部署/启动/转发与 target 绑定已实现并通过定向测试；真实 sshd 与 Windows/WSL 待现场验收。

## 1. 设计

- **纯出站**：桌面使用系统 OpenSSH（`BatchMode=yes`，禁止交互式密码提示）连接远端；不要求远端预装任何东西。
- **部署**：按 `core.js` 内容哈希建立远端目录 `~/.profer/remote/<hash16>`；依据 `test -f/-x` 标记决定是否上传 `core.js`、`profer-core`（`ssh host 'cat > path'` 流式上传）并 `chmod 755`。平台/架构与随包产物不一致时明确拒绝（跨平台部署不在 v1 范围）。
- **远端 Core**：以 `PROFER_CORE_PROFILE=independent`（P3 的常驻 profile）、`PROFER_CONFIG_DIR=~/.profer`、`PROFER_CORE_RUNTIME_DIR=<dir>` `nohup` 启动，日志写 `<dir>/core.log`；已有 owner 描述符且进程存活时直接复用，不重复启动。
- **连接**：读取远端 `core-connection.json`（{port, token, coreId, pid}），本地保留随机端口并建立 `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`（`ExitOnForwardFailure=yes`、`ServerAliveInterval=15`），等待本地端口可连接后返回 `http://127.0.0.1:<local>` 端点。
- **target 绑定**：端点通过 `attachSshTarget` 绑定到既有 Core target；同一环境以 `ssh:<environmentId>` 标签复用/原地更新线路，避免每次打开新增一条；打开即切换 target 与线路。
- **生命周期**：SSH 环境 `detached`——退出桌面只释放本地转发，远端 Core 继续运行；再次打开复用远端 Core 并重建转发。删除环境/应用退出时释放转发（`stopSshEnvironment` / `stopAllSshEnvironments`）；转发提前退出会作为错误暴露。

## 2. 接入

- `execution-environment-service.openEnvironment`：`kind=ssh` 时执行上面的部署/启动/转发/绑定流程；失败清理转发并抛错。设置页 SSH 环境的「打开」已启用。
- 默认产物解析：打包 `resources/bin`（`profer-core` + `core.js`），开发回退 `apps/core/dist`（需先执行 `bun run --filter=@profer/core-daemon build`）。

## 3. 明确限制（v1）

- 仅密钥/agent 登录（BatchMode），不做应用内密码交互。
- 仅支持与桌面同平台/同架构的远端（随包产物一致）；跨平台部署后续按目标平台产物分发。
- 远端配置目录固定 `~/.profer`；暂不提供远端 Core 的显式停止 UI（detached 语义下由用户/CLI 管理）。
- Windows 远端（OpenSSH/WSL）未适配。

## 4. 验证

- 定向测试 9 项通过：
  - 传输：部署缺失产物→上传/chmod→启动→owner 轮询→转发；产物已存在且进程存活→复用不重启；进程死亡→重启；平台不一致拒绝且不部署；转发失败杀进程抛错；非法主机名不执行任何命令。
  - 绑定：新 Core 新增 target；既有 Core 原地更新 ssh 线路并切换；无 ssh 线路时追加并切换。
- `@profer/electron`、`@profer/shared` typecheck 通过。
- Electron 全量：7363 项中 9 fail / 1 error，失败集合与基线一致（无 P5 新增）；真实 sshd 与 Windows/WSL 待现场验收。