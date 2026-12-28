# Profer CLI 发行包

`apps/cli`（`profer` 命令，版本见 `apps/cli/package.json`）可以独立发行为按平台划分的归档，不依赖桌面安装包，也不需要用户预装 Bun。

## 产物

每个目标一个归档，顶层目录与归档同名：

- `profer-cli-<version>-<target>.tar.gz`（macOS / Linux）
- `profer-cli-<version>-<target>.zip`（Windows）

归档内含 `build-programmatic` 独立运行时（`profer` / `profer.exe`、`programmatic.js`、`programmatic-runtime.json`、`node_modules`）、`install.sh` 或 `install.ps1`，以及安装说明 `README.md`。用户解压后执行安装脚本即可，安装脚本会拒绝覆盖其他程序占用的同名 `profer` 命令。

| target | 平台 |
| --- | --- |
| `darwin-arm64` / `darwin-x64` | macOS |
| `linux-x64` / `linux-arm64` / `linux-x64-musl` | Linux glibc / musl |
| `win32-x64` | Windows x64 |

## 本机打包

```bash
bun apps/cli/scripts/package-release.ts --out /tmp/profer-cli-release/darwin-arm64 --edition oss
```

- `--out` 必须是仓库外的空目录或不存在路径。
- 省略 `--target` 时使用当前平台；原生目标默认会把归档解压到临时目录，在隔离 HOME 里执行安装脚本并核对 `profer --version`。`--no-verify` 可跳过。
- 跨平台目标用 `--target <platform>-<arch>[-musl]`，只构建与检查归档文件清单，不做本机安装验证（安装验证只能在本机运行对应平台产物）。

## 汇总校验与清单

```bash
bun apps/cli/scripts/assemble-release.ts --dir <含全部归档的目录> --edition oss --commit <sha>
```

脚本会递归找到各平台归档并归拢到输出根目录（默认同 `--dir`），生成：

- `profer-cli-<version>-SHA256SUMS.txt`：`sha256sum -c` 兼容格式
- `profer-cli-<version>-manifest.json`：版本、edition、commit、目标、文件大小与 SHA256

## GitHub Release

工作流 `.github/workflows/cli-matrix.yml`（`workflow_dispatch`）：

1. 默认只构建 6 个平台的归档并上传 Actions Artifact，不发布。
2. 发布前先在 GitHub Releases 建好 `cli-v<version>`（`version` 与 `apps/cli/package.json` 一致；`ref` 填该 tag 时工作流也会校验版本一致）。
3. 以 `publish=true` 运行：`publish` job 下载全部平台归档，生成 `SHA256SUMS.txt` 与 `manifest.json`，再用 `gh release upload` 一并上传到已存在的 Release。
4. 工作流不创建 Release，也不上传官网或国内更新源。
