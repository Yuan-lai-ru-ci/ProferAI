# Core P1 实施记录：合并窗口写与镜像物化

**日期：** 2026-11-30
**对应方案：** [2026-11-30-core-responsibility-and-connection.md](./2026-11-30-core-responsibility-and-connection.md) 的 P1（W1 部分 + W2）。
**状态：** 已实现并通过回归；随本提交落库。

## 1. 设计

- `session-store` 新增写入模式 `writeMode: 'immediate' | 'coalesced'`（默认 immediate，桌面只读与既有语义不变）。coalesced 下 `write()` 只更新内存缓存与磁盘签名快照，由 400ms 合并窗口统一落盘；`flushSync()` 可强制物化；定时器 unref，失败保留 dirty 并在下一窗口重试。
- **结构性/事务性写入立即落盘**：创建、删除、迁移、锁定、原生提交（commit/fork 的 WAL 语义依赖“索引写失败当场可见”）由调用方显式 `flushSync()`；普通元数据更新（标题、模型、UI 字段等高频churn）走合并窗口。
- 合并窗口内 `read()` 以内存为准，外部磁盘变化不会丢弃未落盘更新；Pi 状态文件仅在 Pi 字段引用真实变化时重写（标题类更新不再触发 24MB 序列化）。
- `onFlushed` 承担派生物化：项目镜像从 `writeIndex` 移出，随每次落盘执行一次；失败只记录，不回滚权威索引。
- **单写者收敛**：`native-session-store` 不再自建索引实例（消除 11-19 文档记录的 D2“共用索引双写入口”），新增 `upsertNativeSession` 走宿主唯一 store；fork/commit 的索引写入与宿主缓存同源。
- Core 的 `shutdown`/`dispose` 均 flush；P0 指标新增 `sessions.flush`、`sessions.flushMirror` 两个同步段与写字节统计。

## 2. 写放大实测（3700 会话、100 次元数据更新）

| 模式 | 写盘字节 | 文件数 |
|---|---|---|
| immediate（旧行为） | 78.9MB | 202 |
| coalesced（单窗口） | 0.87MB | 4 |

约 **90×** 下降；单窗口落盘约等于 2× 索引全量（写入 + `.bak`）。按本机真实索引 3.5MB 折算，100 次更新的写放大从约 700MB 降到约 7MB/窗口。

## 3. 语义与丢失窗口

- 合并窗口内进程崩溃：最多丢失约 400ms 的元数据更新；消息 JSONL 追加与原生提交（立即落盘）不受影响。
- 原生提交保持同步索引写：`commit`/`createFork` 失败时按既有 WAL 重做路径处理；对应回归（“index 失败后可重复 redo”等）通过。
- 项目镜像的时效从“每次写”变为“每次落盘”，同进程可见性由唯一 store 缓存保证；第二个 Core 应在第一个实例退出（flush）后读取项目资产，与既有约定一致。

## 4. 验证

- `packages/session-store` 全量 **257 通过 / 3 skip**（新增 coalesced 用例 4 项：合并次数、定时落盘、Pi 未变不重写、脏缓存优先）。
- `apps/core` 全量 **719 通过 / 1 skip / 1 fail**；该失败为基线已存在、与本轮无关：分页合同用例期望 `tail=201` 抛错，而实现允许 `tail ≤ 1000`（校验与测试同源于 `0f8b3902`），需产品确认契约后单独修复。
- `@profer/session-store`、`@profer/core-daemon` typecheck 通过。

## 5. 未完成（P1.1 / W1-b）

- 索引仍为“合并窗口快照”，尚未做 append-only 元数据事实日志与完整重建；崩溃窗口 400ms 是当前边界。
- 原生提交是同步索引写；其真实频次需用 `/debug/metrics` 在实机运行中确认。若它仍是高频热点，下一步应按会话增量/事件日志写入。

## 6. 改动文件

- `packages/session-store/src/sync-index-store.ts`、`contracts.ts`、`write-observer.ts`、`index.ts` 及对应测试
- `packages/session-store/src/project-session-index.ts` 及测试（镜像写观测）
- `apps/core/src/runtime.ts`（合并写、镜像物化、flushSync、upsertNativeSession、关闭 flush）
- `apps/core/src/native-session-store.ts`（移除自建索引写者，改走宿主 store）
- `apps/core/src/session-deletion-runtime.test.ts`（按新契约补显式 flush）
- `apps/core/src/perf-metrics.ts`、`debug.ts`、`server.ts`、`index.ts`（P0 指标接入）