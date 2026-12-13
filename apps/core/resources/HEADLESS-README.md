# Profer Core Headless（Beta）

整个运行目录必须一起保留，不能只复制 `profer-core`。本包无需安装 Bun、Node、Electron 或图形桌面。

## 本机启动

先准备专用数据目录和工作区目录，再通过受控环境注入以下配置：

- `PROFER_CONFIG_DIR`：Core 数据目录，勿指向日常桌面配置。
- `PROFER_CORE_WORKSPACE_ROOT`：本 Core 的工作区根目录。
- `PROFER_CORE_LISTEN`：建议保持 `127.0.0.1:7788`。
- `PROFER_CORE_API_KEY`：自行生成的高强度连接密钥；它不是模型 API Key。
- `PROFER_CORE_PDF_TEXT_EXECUTABLE`（可选）：管理员安装的 poppler `pdftotext` 绝对路径；未设置时 Chat 附件使用 Core 内置 PDF.js 提取文本，配置无效会自动回退内置解析器。

执行 `./profer-core`；前台收到 SIGINT/SIGTERM 后关闭。不要把连接密钥写进命令参数或公开日志。

模型配置与连接鉴权相互独立。自带 API Key 可按 Core 支持的 `PROFER_CORE_CHANNELS_JSON` 或 Provider 环境配置注入，不把正式凭据写入此发行包。独立 Core 模式支持由 Core 持有商业账号和官方渠道，具体入口见下文；普通前台模式仍按自配渠道运行。

## 连接与运行

- `/health` 用于存活检查；`/identity` 及业务 HTTP/WS 接口要求连接鉴权。
- 通过桌面版「设置 → 连接与设备 → 设备与连接 → 内核连接」连接。默认回环监听不会直接开放到公网；远程访问使用 SSH 隧道或明确配置的 HTTPS 网关。
- 本包不含 Web 管理界面，不注册服务、不设置开机自启、不调整防火墙。
- `profer-core.service.example` 只是 systemd 用户服务模板，必须改成实际路径并自行配置受限权限的环境文件后使用，不能原样直接启用。
- 配置文件包含凭据时应设为仅所属用户可读写；不要把其他机器的加密桌面凭据直接复制过来。

## 桌面与 Core 的分工

桌面版自己直接运行本机任务并持有本机数据，不再拉起或管理随包 Core；本机数据目录只允许一个 writer，桌面启动时持有同根执行锁。

独立 Core 是单独部署的执行端，桌面可在「内核连接」中使用地址 + Token 或配对邀请，也可以在「执行环境」中使用 SSH。桌面退出、断网或关闭窗口都不会停止独立 Core；要停止它，使用它自己的进程管理器或 `profer core stop`。

旧版的桌面管道与 `PROFER_LOCAL_CORE_MODE` 切换入口已移除：独立 Core 不再接受 `PROFER_CORE_DESKTOP_PIPE` / `PROFER_CORE_DESKTOP_PARENT_PIPE`，带这些变量的旧启动方式会直接失败，而不是静默降级为开放监听的独立服务。升级前请备份数据；桌面直跑会沿用原内置 Core 写下的会话与工作区历史，但任意旧版本二进制不保证能读取新版写入的数据。

## 升级与回退

停止本 Core，完整备份数据目录，再替换运行目录；数据与二进制分开保存。回退时同时恢复对应版本的数据备份，不假定旧版能读取新版写入的数据。不要覆盖已有试用或正式服务。

`core-runtime.json` 记录本包 Core 版本、平台和架构。SDK/native/WASM 随包携带；声明支持范围以成品验证清单为准。

### 在本机以独立服务运行 Core

使用独立 Core 时请给它单独的数据目录，不要指向日常桌面的配置目录——桌面已直接持有该目录，同根同时启动两个 writer 会被执行锁拒绝。

```bash
profer-core --desktop-independent --config-dir "$PROFER_CORE_CONFIG_DIR"
```

独立模式默认由系统分配回环端口；也可显式传 `--listen 127.0.0.1:17791`。只有 owner 端口可动态变化，已启用的配对共享入口仍使用原端口。手工运行时用 Ctrl-C 停止；受进程管理器托管时，用该管理器停止对应服务（发送 SIGTERM）。不要根据描述符中的 PID 手工结束进程。

Core 在监听就绪后发布仅当前用户可读的 `.core-owner.json`（含本机 owner 凭据，请勿复制或共享）；Windows 独立入口当前仍未开放。随后在桌面「内核连接」中添加该地址与 Token（或使用配对邀请/SSH 环境）即可使用。以 owner 连接该 Core 后，同一页可以开启共享、生成邀请并撤销设备授权；本机直跑不提供共享。

- 关闭窗口或客户端断开：只断开桌面连接，不停止独立 Core。
- 退出桌面不会停止独立 Core；需要常驻时交给 systemd 等进程管理器托管。
- 使用同一数据根执行 `profer core status --config-dir "$PROFER_CORE_CONFIG_DIR"` 只检查、不启动；`profer core stop --config-dir "$PROFER_CORE_CONFIG_DIR"` 请求停服并等待写锁释放；`profer core start --config-dir "$PROFER_CORE_CONFIG_DIR"` 启动或复用原根的独立 Core。重启保留原 Core 身份、共享端口、配对与历史。
- 桌面随包 `resources/bin` 下的 Core 副本只用于桌面自身运行所需的运行时资产，CLI 不会隐式启动该副本；请单独安装独立 Core，或用 `PROFER_CORE_BIN` 指定其绝对路径。

### 独立 Core 的商业账号

商业桌面连接独立 Core 后，仍从原登录入口登录；账号、续期与官方模型目录由该 Core 管理。Core 重启后恢复账号，桌面不复制旧登录令牌或单轮模型 Key。退出账号只清除官方渠道，保留 Core 自配渠道和会话历史。

账号管理只开放给本机 owner，配对设备不能登录、注销或读取账号凭据。远端设备可在既有授权范围内使用该 Core 的模型。开源桌面的账号入口保持不可用；连接 Core 不会改变发行版身份。
