# intoSystem MCP

[English](README.md) · [日本語](README.ja.md)

一个面向 Linux 桌面自动化、开发工作流、浏览器控制和系统管理的本地优先 MCP 服务端。支持 stdio 与仅监听回环地址的 Streamable HTTP、OAuth 2.0 / PKCE、Chrome 扩展桥接，以及按配置启用的工具组。

> **安全提示：** 本项目能够操作主机桌面和文件系统。启用前请审阅权限和工具配置。HTTP 服务默认只监听 127.0.0.1；确有远程访问需求时，再通过可信的隧道或反向代理接入。

## 目录索引

- [功能概览](#功能概览)
- [架构](#架构)
- [运行要求](#运行要求)
- [安装](#安装)
- [密钥与环境变量](#密钥与环境变量)
- [本地运行](#本地运行)
- [Chrome 集成](#chrome-集成)
- [Cloudflare Tunnel 部署](#cloudflare-tunnel-部署)
- [systemd 用户服务](#systemd-用户服务)
- [更新与 pull](#更新与-pull)
- [配置说明](#配置说明)
- [安全模型与限制](#安全模型与限制)
- [故障排查](#故障排查)
- [项目结构](#项目结构)
- [许可证](#许可证)

## 功能概览

| 工具组 | 能力范围 | 代表性工具 |
|---|---|---|
| Terminal | 命令执行、持久化 PTY 会话 | run_command、start_process、send_input、read_output、pty_* |
| Filesystem | 文件读取、搜索、写入、补丁、移动、复制、归档与删除 | read_file、write_file、edit_file、apply_patch、tree、grep |
| Git | 分支、差异、提交、stash、push 与 reset | git_status、git_diff、git_commit、git_push |
| Development | 测试、包查询、文档查询与 HTTP 请求 | run_tests、npm_query、dnf_query、doc_lookup、http_request |
| Browser | 通过扩展控制桌面 Chrome 当前标签页 | browser_navigate、browser_snapshot、browser_click、browser_type、browser_tab_* |
| Desktop | Hyprland 状态、截图、键鼠输入、剪贴板、媒体与应用启动 | hypr_*、screenshot_*、press_key、mouse_*、clipboard_* |
| System | 进程、磁盘、服务、日志、SELinux 与软件包操作 | system_info、process_top、systemd_*、journal_query、selinux_status |

完整工具注册表由 src/tools/ 下的源码生成。部分操作受配置开关限制，桌面和系统工具也依赖目标 Linux 主机安装相应命令。

## 架构

    MCP 客户端
      ├─ stdio
      └─ Streamable HTTP（127.0.0.1:31337）
           └─ OAuth 2.0 / PKCE
                └─ 可选 Cloudflare Tunnel
                     ▼
                intoSystem MCP
                 ├─ 工具注册表
                 ├─ 安全与配置层
                 ├─ Terminal / Filesystem
                 ├─ Git / Development
                 ├─ Desktop / Hyprland
                 └─ Chrome WebSocket Bridge
                      └─ Chrome 扩展
                           └─ 当前活动标签页

Chrome 桥接服务只监听 127.0.0.1:31338。扩展从 Chrome 本地扩展存储读取令牌，源码目录不再内嵌桥接令牌。扩展不会读取或导出 Cookie，但在收到指令时可以读取和操作当前网页。

## 运行要求

- Linux，主要面向 Fedora。
- Node.js 20+ 与 npm。
- 支持 MCP 的客户端。
- 桌面功能需要 Hyprland / Wayland 及相应主机工具，如 hyprctl、grim、slurp、ydotool、wl-clipboard 等。
- 浏览器功能需要 Google Chrome 或 Chromium，以及 extension/chrome-control/ 中的未打包扩展。
- 远程 HTTP 接入需要自有域名，以及可选的 Cloudflare Tunnel。

stdio 模式不要求安装全部可选桌面工具。

## 安装

    git clone <YOUR_GIT_URL>
    cd intosystem-mcp
    npm ci
    npm run build
    npm test

从当前目录全局安装 CLI：

    npm install -g .
    my-mcp --help

开发模式：

    npm run dev

## 密钥与环境变量

创建私有配置目录并复制模板：

    mkdir -p ~/.config/my-mcp
    chmod 700 ~/.config/my-mcp
    cp config.toml.example ~/.config/my-mcp/config.toml
    chmod 600 ~/.config/my-mcp/config.toml

模板中的密钥只是占位符。真实 OAuth 密钥应在运行环境中注入，不要写入仓库。以下环境变量会覆盖 config.toml 中对应值：

    export MY_MCP_CLIENT_SECRET='本机生成的唯一随机值'
    export MY_MCP_CONSENT_KEY='另一个独立随机值'

持久化运行时，可在 ~/.config/my-mcp/secrets.env 保存变量，并限制文件权限：

    chmod 600 ~/.config/my-mcp/secrets.env

文件格式示例（仅在本机替换占位值，禁止提交该文件）：

    MY_MCP_CLIENT_SECRET=replace-locally
    MY_MCP_CONSENT_KEY=replace-locally

提供的 systemd unit 会在文件存在时加载它。不要把真实密钥粘贴到源码、README、Issue、截图或 Shell 命令历史中。

其他应用密钥可以通过 MY_MCP_SECRET_<NAME> 环境变量提供给 secret_get 工具；该工具不会把读取到的密钥写入审计日志。

## 本地运行

默认 stdio：

    my-mcp

指定配置文件：

    my-mcp --config ~/.config/my-mcp/config.toml

常用命令：

    my-mcp --help
    my-mcp --version
    my-mcp doctor
    my-mcp emergency-stop
    my-mcp emergency-start
    my-mcp oauth authorize
    my-mcp oauth status
    my-mcp oauth refresh
    my-mcp oauth revoke

OAuth 使用授权码 + PKCE。执行 my-mcp oauth authorize 后，按终端输出打开授权 URL 并完成授权，再按 CLI 提示交换授权码。

## 认证与连接生命周期

intoSystem 有两套彼此独立的认证机制，保护不同连接，Token 不能混用。

### MCP 客户端 → MCP 服务端（OAuth 2.0 / PKCE）

1. 在主机启动 HTTP 服务，默认监听 127.0.0.1:31337。远程连接时，只通过可信 HTTPS Tunnel 或反向代理访问，不要把 31337 端口直接暴露到公网。
2. 在 MCP 客户端中添加服务端 MCP endpoint。远程使用时填写你自己的 Tunnel HTTPS 地址；具体路径取决于部署配置。
3. 从 MCP 客户端发起 OAuth 授权。客户端会打开服务端授权页面，完成登录/批准后返回已登记的 redirect URI。
4. 客户端使用 PKCE 完成 authorization-code 交换，并保存自己的 access/refresh token。如果令牌被撤销或失效，需要在该客户端重新连接或授权。
5. OAuth client secret 和 consent key 属于服务端密钥，应保存在私有 config 或 ~/.config/my-mcp/secrets.env 中，不能提交到仓库，也不能填入 Chrome 扩展。

redirectUri、authorizeUrl、tokenUrl 必须与你自己的部署 HTTPS 域名一致。MCP 客户端的 OAuth 与 Chrome Bridge Token 完全不同。

### Chrome 扩展 → 本机浏览器桥接（独立本地 Token）

1. 至少启动一次 MCP 服务，服务端会生成随机令牌文件：~/.config/my-mcp/chrome-bridge.token。
2. 在 Chrome 打开 chrome://extensions，启用「开发者模式」，点击「加载已解压的扩展程序」。
3. 选择当前 checkout 中的 extension/chrome-control/ 目录。不要移动或删除这个目录，Chrome 会从该目录加载未打包扩展。
4. 打开扩展的「详情 → 扩展程序选项」。将令牌文件内容粘贴到密码输入框，点击「Save token」。不要把 Token 发到聊天、Issue、截图或写入源码。
5. 选项页应显示 **CONNECTED**；也可以调用 MCP 工具 browser_status，确认 connected=true。
6. 扩展将 Token 保存在 Chrome 本地扩展存储中。Chrome 启动或扩展 Service Worker 重启后，会自动连接 ws://127.0.0.1:31338。服务端令牌文件仍须保留在主机上。
7. 如果服务端重新生成 Token，需要在扩展选项页清除旧值并保存新值。更新扩展源码后，打开 chrome://extensions，点击该扩展的「重新加载」按钮，使新版本生效。

Bridge Token 只用于认证本机 Chrome WebSocket 桥接，不授权 MCP 客户端访问 HTTP 服务；反过来，OAuth 也不能代替 Chrome 扩展 Token。

### 重启后的持久性

- 提供的 systemd 用户服务可通过 systemctl --user enable --now my-mcp.service 设置为随用户会话自动启动。桌面功能需要用户登录图形会话。
- Chrome 会记住已加载的未打包扩展及其本地扩展存储。正常重启电脑或 Chrome 不会清除扩展 Token；Chrome 再次打开后扩展会自动重连。但本项目不保证自动启动 Chrome 本身。
- 只有主机开机、用户会话已登录、MCP 服务运行，并且 Chrome 已打开时，浏览器操作才可用。桌面操作还依赖图形会话。
- MCP 客户端自己的连接授权由客户端管理。电脑重启通常不会清除客户端授权，但若客户端会话过期或授权被撤销，仍可能需要重新连接或 OAuth 授权。

## Cloudflare Tunnel 部署

HTTP 服务默认只绑定回环地址：

    [server]
    mode = "http"
    httpHost = "127.0.0.1"
    httpPort = 31337

1. 在私有配置中，将 redirectUri、authorizeUrl 和 tokenUrl 改为你自己控制的 HTTPS 域名。
2. 将 cloudflared.example.yml 复制到私有目录。
3. 替换 Tunnel ID、凭据文件路径和 mcp.example.com 示例域名。
4. 启动 HTTP 服务：

       my-mcp --mode http --config ~/.config/my-mcp/config.toml

5. 使用私有配置启动 Cloudflare Tunnel：

       cloudflared tunnel --config /path/to/private/cloudflared.yml run

真实 Cloudflare 凭据 JSON 和已填入账户信息的 Tunnel 配置不得提交。

## systemd 用户服务

    mkdir -p ~/.config/systemd/user
    cp my-mcp.service ~/.config/systemd/user/my-mcp.service
    systemctl --user daemon-reload
    systemctl --user enable --now my-mcp.service
    systemctl --user status my-mcp.service

确保 my-mcp 位于服务的 PATH 中；如 npm 全局安装路径不同，请调整 unit 文件。可选密钥文件为 ~/.config/my-mcp/secrets.env。

## 更新与 pull

通过 Git clone 安装后：

    cd /path/to/intosystem-mcp
    git status
    git pull --ff-only origin main
    npm ci
    npm run build
    npm test

如果本地有修改，先提交或 stash，再执行 pull。--ff-only 可以避免意外产生合并提交。生产环境重启服务前，应先检查更新说明和配置变化。

## 配置说明

| 配置项 | 用途 | 默认值 / 建议 |
|---|---|---|
| server.mode | 传输模式 | stdio |
| server.httpHost | HTTP 监听地址 | 127.0.0.1 |
| server.httpPort | HTTP 端口 | 31337 |
| server.oauth.enabled | 是否启用 OAuth | 示例为 true |
| server.oauth.clientId | OAuth 客户端标识 | 本地标识 |
| server.oauth.clientSecret | OAuth 客户端密钥 | 优先使用 MY_MCP_CLIENT_SECRET |
| server.oauth.consentKey | 所有者授权密钥 | 优先使用 MY_MCP_CONSENT_KEY |
| paths.allow / paths.deny | 文件系统路径策略 | 按实际主机审阅 |
| commands.allow / commands.deny | 命令执行策略 | 见安全模块默认策略 |
| tools.groups.* | 工具组开关 | 每组独立布尔值 |
| tools.inputSimulation | 桌面输入模拟 | false |
| tools.elevation | 特权/系统操作 | false |
| tools.destructive | 破坏性操作 | false |
| limits.* | 运行限制 | 见示例配置 |

## 安全模型与限制

- HTTP 默认只监听回环地址，不要直接暴露到公网。
- OAuth 使用授权码 + PKCE。使用唯一、高熵密钥，并保护本机配置文件。
- 子进程环境经过筛选；只转发明确允许的环境变量和 MY_MCP_* 变量。
- 文件系统 allow/deny 路径和命令策略可配置；启用写入或执行工具前，必须结合目标主机审阅。
- 非必要时保持高影响工具组和桌面输入模拟关闭。
- Chrome 桥接使用本地 WebSocket 和随机令牌；扩展令牌存储于 Chrome 本地扩展存储，而不是源码。
- 浏览器工具会操作用户当前 Chrome 会话，可能影响已登录状态和页面数据。
- 本项目是强权限主机自动化软件，不是经过加固的多租户沙箱。只应交给可信客户端和用户使用；远程暴露前必须审计源码。

## 故障排查

- browser_status 未连接：检查 MCP 服务、扩展启用状态，以及扩展保存的令牌是否与 ~/.config/my-mcp/chrome-bridge.token 一致。
- HTTP 连接被拒绝：检查服务是否监听 127.0.0.1:31337，以及 Tunnel 是否转发到该地址。
- OAuth redirect mismatch：确认三个 OAuth URL 使用同一个 HTTPS 域名，并与 OAuth 客户端登记的回调地址一致。
- 桌面命令缺失：安装所需主机工具后重新运行 my-mcp doctor。
- 构建或测试失败：确认 Node.js 版本符合要求，执行 npm ci 后重新构建。

## 项目结构

    .
    ├── bin/                       # CLI 入口
    ├── extension/chrome-control/  # Chrome 扩展与令牌设置页
    ├── src/
    │   ├── config.ts              # 配置结构与环境变量覆盖
    │   ├── index.ts               # CLI 入口与 OAuth 命令
    │   ├── oauth.ts               # OAuth / PKCE
    │   ├── security.ts            # 路径、命令、环境变量与审计策略
    │   ├── server.ts              # MCP 传输与 HTTP 端点
    │   └── tools/                 # 浏览器、桌面、开发、文件、Git、系统、终端工具
    ├── test/                      # 单元测试
    ├── config.toml.example        # 安全配置模板
    ├── cloudflared.example.yml    # 通用 Tunnel 模板
    ├── my-mcp.service             # systemd 用户服务模板
    ├── LICENSE                    # GPL-3.0-only
    └── README*.md                 # 英文、简体中文和日文文档

## 许可证

本项目采用 GNU GPL v3.0 或更高版本。详见 LICENSE。

## 浏览器控制、截图几何与输入隔离

网页任务统一使用 Chrome 扩展桥接和 DOM/无障碍接口，不移动物理鼠标，也不模拟键盘输入。`browser_screenshot` 返回当前标签页完整可视视口的原始截图，并附带 CSS 视口尺寸与 devicePixelRatio。聊天界面可能缩放预览图，禁止把预览图像素直接当成屏幕坐标。优先使用 CSS selector；需要坐标时使用 `browser_click_at_normalized`（0–10000），由页面 DOM 在 CSS 视口内进行命中测试。

原生桌面截图现在明确区分坐标范围：`screenshot_window` 会截取完整的当前活动窗口（包括平铺/分屏窗口）并返回窗口边界；对该截图执行 `mouse_click_at_normalized` 或 `mouse_move_normalized` 时必须指定 `scope: "window"`。`screenshot_monitor` 对应 `scope: "monitor"`，`screenshot_full` 对应 `scope: "desktop"`。坐标统一为相应截图边界内的 0–10000 归一化坐标，不依赖聊天预览图的缩放比例。截图临时文件在返回图像后立即删除。

启动 Chrome 前先检查 `browser_status` 和现有 Hyprland 窗口。存在 Chrome 窗口时必须复用；只有完全没有 Chrome 窗口时才调用一次 `chrome_ensure`。同一任务中不得重复启动 Chrome，也不为普通网页任务切换工作区。

MCP 不会抓取、禁用、屏蔽或拦截用户的实体鼠标、触摸板或键盘，也不会安装 evdev grab。桌面级 `ydotool` 输入仍然是全局输入，可能与用户操作冲突，因此网页自动化禁止使用它。原生桌面 GUI 任务确实需要模拟输入时，必须事先告知用户可能发生输入竞争。
