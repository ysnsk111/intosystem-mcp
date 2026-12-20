# intoSystem MCP

[简体中文](README.zh-CN.md) · [日本語](README.ja.md)

A local-first Model Context Protocol (MCP) server for Linux desktop automation, development workflows, browser control, and system operations. It provides stdio and loopback-only Streamable HTTP transports, OAuth 2.0 / PKCE, a Chrome extension bridge, and configurable tool groups.

> **Security notice:** This project can operate on the host desktop and filesystem. Review permissions and tool configuration before enabling it. Keep the HTTP listener on 127.0.0.1; use a trusted tunnel or reverse proxy only when remote access is required.

## Contents

- [Capabilities](#capabilities)
- [Architecture](#architecture)
- [Requirements](#requirements)
- [Install](#install)
- [Configure secrets](#configure-secrets)
- [Run locally](#run-locally)
- [Chrome integration](#chrome-integration)
- [HTTP deployment with Cloudflare Tunnel](#http-deployment-with-cloudflare-tunnel)
- [systemd user service](#systemd-user-service)
- [Update / pull](#update--pull)
- [Configuration reference](#configuration-reference)
- [Security model and limitations](#security-model-and-limitations)
- [Troubleshooting](#troubleshooting)
- [Project map](#project-map)
- [License](#license)

## Capabilities

| Group | Scope | Representative tools |
|---|---|---|
| Terminal | Commands and persistent PTY sessions | run_command, start_process, send_input, read_output, pty_* |
| Filesystem | Read, search, write, patch, move, copy, archive and delete files | read_file, write_file, edit_file, apply_patch, tree, grep |
| Git | Branches, diffs, commits, stash, push and reset operations | git_status, git_diff, git_commit, git_push |
| Development | Tests, package queries, documentation lookup and HTTP requests | run_tests, npm_query, dnf_query, doc_lookup, http_request |
| Browser | Control the active desktop Chrome tab through an extension bridge | browser_navigate, browser_snapshot, browser_click, browser_type, browser_tab_* |
| Desktop | Hyprland state, screenshots, keyboard/mouse input, clipboard, media and app launch | hypr_*, screenshot_*, press_key, mouse_*, clipboard_* |
| System | Processes, disk, services, logs, SELinux and package operations | system_info, process_top, systemd_*, journal_query, selinux_status |

The exact tool registry is generated from the source files under src/tools/. Some operations are gated by configuration. Tool availability also depends on host utilities installed on the target Linux system.

## Architecture

    MCP client
      ├─ stdio transport
      └─ Streamable HTTP (127.0.0.1:31337)
           └─ OAuth 2.0 / PKCE
                └─ optional Cloudflare Tunnel
                     ▼
                intoSystem MCP
                 ├─ tool registry
                 ├─ security/config layer
                 ├─ terminal + filesystem
                 ├─ Git + development
                 ├─ desktop + Hyprland
                 └─ Chrome WebSocket bridge
                      └─ Chrome extension
                           └─ active tab

The Chrome bridge listens only on 127.0.0.1:31338. The extension obtains its token from Chrome local extension storage; no bridge token is embedded in the source tree. The extension does not access or export browser cookies, but it can inspect and interact with the active page when instructed.

## Requirements

- Linux; Fedora is the primary target.
- Node.js 20 or newer and npm.
- A supported MCP client.
- For desktop features: Hyprland/Wayland and relevant host utilities such as hyprctl, grim, slurp, ydotool, and wl-clipboard.
- For browser features: Google Chrome or Chromium plus the unpacked extension in extension/chrome-control/.
- For remote HTTP access: a domain you control and an optional Cloudflare Tunnel installation.

Desktop and system tools are platform-dependent. Running the server in stdio mode does not require every optional desktop utility.

## Install

    git clone <YOUR_GIT_URL>
    cd intosystem-mcp
    npm ci
    npm run build
    npm test

To install the CLI globally from the checkout:

    npm install -g .
    my-mcp --help

For development:

    npm run dev

## Configure secrets

Create a private runtime configuration directory and copy the example:

    mkdir -p ~/.config/my-mcp
    chmod 700 ~/.config/my-mcp
    cp config.toml.example ~/.config/my-mcp/config.toml
    chmod 600 ~/.config/my-mcp/config.toml

The example values are placeholders. Set real OAuth secrets outside the repository. These environment variables override the corresponding values in config.toml:

    export MY_MCP_CLIENT_SECRET='generate-a-unique-random-value'
    export MY_MCP_CONSENT_KEY='generate-another-unique-random-value'

For persistent user services, create ~/.config/my-mcp/secrets.env with these variables and restrict it:

    chmod 600 ~/.config/my-mcp/secrets.env

Example file format (replace placeholders locally; never commit this file):

    MY_MCP_CLIENT_SECRET=replace-locally
    MY_MCP_CONSENT_KEY=replace-locally

The provided systemd unit loads this file if it exists. Do not paste real values into source files, README files, issue reports, screenshots, or shell command history.

Other application secrets can be exposed to the secret_get tool using environment variables named MY_MCP_SECRET_<NAME>. They are not written to audit logs by the secret lookup tool.

## Run locally

Default stdio mode:

    my-mcp

Use a custom config path:

    my-mcp --config ~/.config/my-mcp/config.toml

Useful commands:

    my-mcp --help
    my-mcp --version
    my-mcp doctor
    my-mcp emergency-stop
    my-mcp emergency-start
    my-mcp oauth authorize
    my-mcp oauth status
    my-mcp oauth refresh
    my-mcp oauth revoke

The OAuth authorization-code flow uses PKCE. Follow the authorization URL printed by my-mcp oauth authorize, approve the client, then exchange the returned code using the CLI instructions.

## Authentication and connection lifecycle

intoSystem has two separate authentication layers. They protect different connections and their tokens are not interchangeable.

### MCP client → MCP server (OAuth 2.0 / PKCE)

1. Start the HTTP server on the host, normally bound to 127.0.0.1:31337. For remote use, expose it only through a trusted HTTPS tunnel or reverse proxy.
2. Add the server's MCP endpoint to your MCP client. Use the HTTPS endpoint provided by your own tunnel when connecting remotely; do not expose port 31337 directly to the Internet.
3. Start the OAuth authorization flow from the MCP client. The client opens the server's authorization URL, signs in/approves the requested access, and returns through the registered redirect URI.
4. The client completes the authorization-code exchange using PKCE and stores its own access/refresh tokens. Reconnect or re-authorize in that client if its token is revoked or expires.
5. The server's OAuth client secret and consent key are server-side secrets. Keep them in the private config or ~/.config/my-mcp/secrets.env, never in the repository or browser extension.

The exact MCP endpoint and redirect URLs depend on your own deployment hostname and client. Keep redirectUri, authorizeUrl, and tokenUrl consistent with that hostname.

### Chrome extension → local browser bridge (separate local token)

1. Start the MCP server at least once. It creates a random token file at ~/.config/my-mcp/chrome-bridge.token.
2. In Chrome, open chrome://extensions, enable Developer mode, and choose **Load unpacked**.
3. Select the extension/chrome-control/ directory from this checkout. Keep that directory in place; Chrome loads the unpacked extension from it.
4. Open the extension's **Details → Extension options** page. Paste the contents of ~/.config/my-mcp/chrome-bridge.token into the password field and choose **Save token**. Do not paste the token into chat, issues, screenshots, or source files.
5. The options page should show **CONNECTED**. You can also call browser_status from the MCP server; it should return connected=true.
6. The extension stores the token in Chrome local extension storage. It reconnects automatically to ws://127.0.0.1:31338 when Chrome starts or the extension service worker restarts. The server-side token file is separate and must remain available on the host.
7. If the server token is regenerated, clear/replace the saved extension token using the new file contents. If you update extension source files, return to chrome://extensions and click the extension's Reload control.

The bridge token authenticates only the local Chrome WebSocket bridge. It does not authorize the MCP client to use the HTTP server. Conversely, OAuth does not authenticate the Chrome extension.

### Reboot and persistence

- The supplied systemd user unit is intended to be enabled with systemctl --user enable --now my-mcp.service. When enabled, it starts with the user's systemd session; graphical desktop features require the user to log in to the graphical session.
- Chrome remembers an unpacked extension and its local extension storage across normal browser and computer restarts. The extension reconnects after Chrome opens; this project does not itself guarantee that Chrome launches automatically.
- Desktop/browser operations are available only while the host is on, the user session is active, the MCP service is running, and Chrome is open for browser operations.
- The MCP client's own connector authorization is managed by that client. A host reboot does not normally erase it, but a client may require reconnection or OAuth authorization again if its session expires or is revoked.

## HTTP deployment with Cloudflare Tunnel

The HTTP server binds to loopback by default:

    [server]
    mode = "http"
    httpHost = "127.0.0.1"
    httpPort = 31337

1. Set redirectUri, authorizeUrl, and tokenUrl in your private config to the HTTPS hostname you control.
2. Copy cloudflared.example.yml to a private location.
3. Replace the tunnel ID, credentials file path, and mcp.example.com hostname with your own values.
4. Start the server in HTTP mode:

       my-mcp --mode http --config ~/.config/my-mcp/config.toml

5. Start Cloudflare Tunnel using your private config:

       cloudflared tunnel --config /path/to/private/cloudflared.yml run

Do not commit the real Cloudflare credentials JSON or a populated tunnel configuration.

## systemd user service

Install the unit:

    mkdir -p ~/.config/systemd/user
    cp my-mcp.service ~/.config/systemd/user/my-mcp.service
    systemctl --user daemon-reload
    systemctl --user enable --now my-mcp.service
    systemctl --user status my-mcp.service

Ensure my-mcp is on the service PATH. Adjust PATH in the unit for your npm global prefix if needed. The optional secrets file is ~/.config/my-mcp/secrets.env.

## Update / pull

If you installed by cloning the repository:

    cd /path/to/intosystem-mcp
    git status
    git pull --ff-only origin main
    npm ci
    npm run build
    npm test

If you have local modifications, commit or stash them before pulling. --ff-only avoids creating an accidental merge commit. Review release notes and configuration changes before restarting a production service.

## Configuration reference

| Setting | Purpose | Default / guidance |
|---|---|---|
| server.mode | Transport mode | stdio |
| server.httpHost | HTTP bind address | 127.0.0.1 |
| server.httpPort | HTTP port | 31337 |
| server.oauth.enabled | OAuth endpoint enablement | true in the example |
| server.oauth.clientId | OAuth client identifier | Local identifier |
| server.oauth.clientSecret | OAuth client secret | Prefer MY_MCP_CLIENT_SECRET |
| server.oauth.consentKey | Owner consent key | Prefer MY_MCP_CONSENT_KEY |
| paths.allow / paths.deny | Filesystem path policy | Review for your machine |
| commands.allow / commands.deny | Command policy | Empty allowlist means no additional allowlist restriction |
| tools.groups.* | Enable tool groups | Per-group booleans |
| tools.inputSimulation | Desktop input simulation | false |
| tools.elevation | Privileged/system actions | false |
| tools.destructive | Destructive operations | false |
| limits.* | Runtime limits | See example config |

## Security model and limitations

- HTTP binds to loopback by default; do not expose the listener directly to the public Internet.
- OAuth uses authorization code + PKCE. Use unique, high-entropy secrets and protect local config/secrets files.
- Child-process environments are sanitized; only an explicit environment allowlist and MY_MCP_* values are forwarded.
- Filesystem allow/deny paths and command policies are configurable. Review them against the actual host before enabling write or execute tools.
- High-impact tool groups and desktop input simulation should remain disabled unless required.
- The Chrome bridge uses a local WebSocket listener and a random token with restrictive file permissions. The extension token is stored in Chrome local storage rather than source code.
- Browser tools act in the user's existing Chrome profile. They can affect signed-in sessions and page state.
- This project is powerful host automation software, not a hardened multi-tenant sandbox. Run it only for trusted clients and users. Audit the code before exposing it remotely.

## Troubleshooting

- browser_status is disconnected: verify the MCP service is running, the extension is enabled, and its saved token matches ~/.config/my-mcp/chrome-bridge.token.
- HTTP connection refused: verify the service is listening on 127.0.0.1:31337 and the tunnel routes to that address.
- OAuth redirect mismatch: ensure all three OAuth URLs use the same HTTPS hostname and match the OAuth client's registered redirect URI.
- Missing desktop command: install the required host utility and re-run my-mcp doctor.
- Build or test failure: use the required Node.js version and run npm ci before rebuilding.

## Project map

    .
    ├── bin/                       # CLI entry point
    ├── extension/chrome-control/  # Chrome extension and token settings page
    ├── src/
    │   ├── config.ts              # Configuration schema and runtime env overrides
    │   ├── index.ts               # CLI entry point and OAuth commands
    │   ├── oauth.ts               # OAuth / PKCE implementation
    │   ├── security.ts            # Path, command, env and audit policies
    │   ├── server.ts              # MCP transports and HTTP endpoints
    │   └── tools/                 # Browser, desktop, dev, filesystem, Git, system, terminal
    ├── test/                      # Unit tests
    ├── config.toml.example        # Safe configuration template
    ├── cloudflared.example.yml    # Generic tunnel template
    ├── my-mcp.service             # systemd user-service template
    ├── LICENSE                    # GPL-3.0-only
    └── README*.md                 # English, Simplified Chinese and Japanese guides

## License

Licensed under the GNU General Public License v3.0 or later. See LICENSE.

## Browser control, screenshot geometry, and input isolation

Browser tasks use the Chrome extension bridge and DOM/accessibility operations; they do not move the physical pointer or synthesize keyboard input. `browser_screenshot` returns the complete visible tab viewport at native capture resolution plus CSS viewport dimensions and device-pixel ratio. The chat UI may scale its preview, so never use preview pixels as raw screen coordinates. Use CSS selectors where possible; otherwise use `browser_click_at_normalized` with x/y in the 0–10000 range, which performs DOM hit-testing in viewport CSS coordinates.

Native desktop screenshots have explicit coordinate scopes: `screenshot_window` captures the complete active/tiled window and reports its bounds; pair it with `mouse_click_at_normalized` or `mouse_move_normalized` using `scope: "window"`. Pair `screenshot_monitor` with `scope: "monitor"`, and `screenshot_full` with `scope: "desktop"`. All use normalized 0–10000 coordinates relative to the reported screenshot bounds, not the chat preview size. Temporary screenshot files are deleted after the image is returned.

Before opening Chrome, check `browser_status` and existing Hyprland clients. Reuse an existing Chrome window. Only call `chrome_ensure` when no Chrome window exists; it launches Chrome once and must not be called again for the same task. Do not switch workspaces for routine browser tasks.

The MCP server does not grab, disable, suppress, or intercept the user's physical mouse, touchpad, or keyboard. Desktop-level `ydotool` input remains global and may conflict with physical input, so browser automation must not use it. For native desktop GUI tasks, disclose the possibility of input contention before using simulated input.
