# Windows 快速更新实现计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Windows x64 自动更新在下载后后台准备完整安装树，用户确认重启时快速切换目录，并在新版启动失败时恢复旧版；验证目标为确认更新到新版可操作 P95 ≤ 5 秒。

**Architecture:** electron-updater 继续负责元数据、差分下载和默认安装回退。对受支持的 per-user x64 安装，验证下载的 NSIS PE 标记和完整 payload hash 后，以无界面的 stage 模式将新版提取到安装目录旁的随机事务目录；独立、预先启动并已 armed 的 helper 等主进程及子进程退出后原子重命名目录、启动新版并等待应用就绪回执，超时/启动失败恢复旧目录。所有不满足前提或准备失败的情况保留现有 NSIS 安装路径。

**Tech Stack:** Electron 43, electron-updater 6.8.9, electron-builder/NSIS 25.1.8, TypeScript, C# .NET Framework/Windows process and filesystem APIs, Bun tests.

---

## 实施阶段

1. 添加 updater stage helper 的纯 Node 模块与测试：严格 PE resource marker、下载 SHA-512、manifest version/edition/file list/大小、安装位置和磁盘余量校验；拒绝 symlink、额外文件、缺失必需文件及不受支持的安装路径；后台 stage 失败只回到旧安装方式。
2. 修改 NSIS include：在 `customInit` 对带 stage 参数的调用先做严格参数、路径、PE marker 校验并分流，normal install path 不受影响；优先复用安装器内唯一的 app payload，stage-only 成功后设置明确退出码并阻止普通 install section。先用 NSIS 25.1.8 实际模板构建 fixture 验证早期 hook/section 时序、payload 只嵌入一次及卸载器生成，再实现。stage-only 只生成新版目录和独立构建期预期 manifest，不调用旧版卸载、注册表、快捷方式或运行 app 流程。normal install/uninstall 行为保持现有合同。
3. 实现 standalone C# helper、Windows 项目与 fixture：helper 和持久化事务/恢复入口位于待切换安装目录之外，按 edition/安装路径分隔；切换前持久化事务阶段，确认 Electron 两段退出清理和持久化都完成后再等旧 app PID/产品进程树退出；同卷 rename install→backup、staged-next→install；从新 install 启动 `Profer.exe --updated`，回执绑定事务 ID、版本、edition、PID 和主窗口 renderer 已可操作信号。只有回执匹配才清理备份。启动失败/超时先移走失败新版，再恢复备份并启动旧版；两次 rename 中断由独立恢复入口根据持久化状态恢复；恢复不完整时保留全部恢复材料并报告错误，不盲目删除。Helper 不自删，由后续成功启动处理过期事务。
4. 将 helper 构建/嵌入资源集成到 Electron packaging，Core/NSIS 两 edition 一致；更新状态机在 `update-downloaded` 后后台 stage，状态新增 preparing/ready 可读状态及 renderer 本地化；`quitAndInstall()` 只在 helper armed 时启动快速切换并等待现有 app.quit 两段远程清理和持久化 flush 全部 completed，再写事务切换授权；清理超时/失败取消快速切换且保留旧安装。helper 未 armed 或首次 rename 前的失败继续 electron-updater assisted NSIS；切换一旦首次 rename 后，不再允许普通安装流程竞争。启动时按事务 ID/版本/edition/PID/renderer readiness 写 ready marker，并提供无旧进程时的失败新版恢复逻辑。
5. 补充 BDD 测试：stage mode 只执行解包、参数/marker/hash/manifest 合同、后台准备失败 fallback、轮次过期与取消、helper ready 失败/子进程未退出/rename 每个边界故障/启动失败 rollback/连续重启清理、两种 edition packaging guards、renderer preparing 状态。修订 release notes 和维护文档（不改 AGENTS/CLAUDE，除非另获授权）。
6. macOS 独立 worktree 执行相关 updater/packaging tests、typecheck、diff check、OSS/commercial 相关构建静态检查；Windows WSL x64 编译生产 helper 与 fixtures，Windows 原生构建 unsigned/signed（依证书能力），在隔离用户和安装路径验证首次安装、stage、旧→新、同版本覆盖、rollback、断电恢复入口、startup 和 edition。分阶段记录下载、准备、退出清理、rename 和新版 renderer 可操作时间；连续至少 20 轮计算 P95，未达到 5 秒不得宣称验收通过。helper 是异步后台组件，退出→可操作目标与异常启动 rollback 超时分开设定，不以 5 秒强制截断正常启动。
7. 更新分支与当下 `origin/main` 核对并 rebase/解决冲突；复核完整 diff 和主仓用户改动隔离；完成本地可行验证后将已验证提交合并到 main。发布 Windows Release 需要其独立构建签名与发布门禁，不随代码合并自动发布。

## 主要边界

- 当前仅包含预安装校验、辅助程序源码和打包模板补丁。正式接入前仍沿用原更新流程。
- 两次目录重命名不是一个原子事务；首次 rename 前必须持久化恢复状态并设置独立于安装目录的恢复入口。Helper armed 不等于允许切换，必须另外收到退出清理/持久化完成授权。
- 任何不满足 stage 约束、helper 启动失败或事务已过期，必须能落回原 electron-updater 安装入口。
- Mac/WSL 结果不能冒充真实 Windows 安装器 P95 验收。

## 验收命令

在 Electron 包目录：

```bash
bun test --isolate ./scripts/packaging-guards.test.ts ./src/main/lib/updater
bun run typecheck
git diff --check
```

Windows 需使用原生 Windows x64 分别构建 OSS 和 commercial NSIS 包并执行专用隔离环境安装矩阵；逐轮记录时长与 rollback 结果。Windows native E2E 与 P95 需人工/设备证据。
