# 发布说明与版本历史

**准备发版**时编辑 `vX.Y.Z.md`。**查已发布内容**看 [GitHub Releases](https://github.com/Yuan-lai-ru-ci/ProferAI/releases) 中对应平台的资产。目录里的文件可能是草稿，不能用文件数量或最高文件名判断线上版本。

## 准备单个版本

1. 文件名与计划发布的 Git 标签一致，例如 `v0.16.0` 对应 `release-notes/v0.16.0.md`。
2. 首行建议写 `# Profer vX.Y.Z`，按需说明新功能、修复、数据保护、升级提示及适用平台。
3. [Windows 发布脚本](../scripts/push-release.cjs) 和 [macOS 发布脚本](../scripts/push-mac-release.cjs) **创建** Release 时读取该文件；缺失则回退为 `--generate-notes`。补写文件不会自动更新已经发布的正文。

## 生成商业版「版本历史」

`releases.json` 由 [生成脚本](../scripts/build-releases-json.cjs) 从 GitHub Releases 读取，排除草稿，保留预发布标记，按发布时间倒序排列。不要手改生成结果。

在仓库根目录运行以下命令，只写本地 `release-notes/releases.json`，不上传：

```bash
node scripts/build-releases-json.cjs
```

**`bun run release:releases-json` 会上传到更新服务器。** [根目录脚本](../package.json) 已带 `--upload`，仅在确认要刷新线上版本历史时使用，不用于本地预览。
