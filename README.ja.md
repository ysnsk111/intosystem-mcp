# intoSystem MCP

[English](README.md) · [简体中文](README.zh-CN.md)

Linux デスクトップ自動化、開発ワークフロー、ブラウザー制御、システム操作向けのローカル優先 MCP サーバーです。stdio とループバック限定の Streamable HTTP、OAuth 2.0 / PKCE、Chrome 拡張ブリッジ、設定可能なツールグループを提供します。

> **セキュリティ上の注意:** このプロジェクトはホストのデスクトップとファイルシステムを操作できます。有効化する前に権限とツール設定を確認してください。HTTP リスナーは 127.0.0.1 に限定し、リモートアクセスが必要な場合のみ信頼できるトンネルまたはリバースプロキシを使用してください。

## 目次

- [機能](#機能)
- [アーキテクチャ](#アーキテクチャ)
- [必要条件](#必要条件)
- [インストール](#インストール)
- [シークレットと環境変数](#シークレットと環境変数)
- [ローカル実行](#ローカル実行)
- [Chrome 連携](#chrome-連携)
- [Cloudflare Tunnel のデプロイ](#cloudflare-tunnel-のデプロイ)
- [systemd ユーザーサービス](#systemd-ユーザーサービス)
- [更新と pull](#更新と-pull)
- [設定リファレンス](#設定リファレンス)
- [セキュリティモデルと制限](#セキュリティモデルと制限)
- [トラブルシューティング](#トラブルシューティング)
- [プロジェクト構成](#プロジェクト構成)
- [ライセンス](#ライセンス)

## 機能

| グループ | 範囲 | 主なツール |
|---|---|---|
| Terminal | コマンド実行、永続 PTY セッション | run_command、start_process、send_input、read_output、pty_* |
| Filesystem | ファイルの読み書き、検索、パッチ、移動、コピー、アーカイブ、削除 | read_file、write_file、edit_file、apply_patch、tree、grep |
| Git | ブランチ、差分、コミット、stash、push、reset | git_status、git_diff、git_commit、git_push |
| Development | テスト、パッケージ照会、ドキュメント検索、HTTP リクエスト | run_tests、npm_query、dnf_query、doc_lookup、http_request |
| Browser | 拡張機能を介したデスクトップ Chrome のアクティブタブ制御 | browser_navigate、browser_snapshot、browser_click、browser_type、browser_tab_* |
| Desktop | Hyprland 状態、スクリーンショット、入力、クリップボード、メディア、アプリ起動 | hypr_*、screenshot_*、press_key、mouse_*、clipboard_* |
| System | プロセス、ディスク、サービス、ログ、SELinux、パッケージ操作 | system_info、process_top、systemd_*、journal_query、selinux_status |

ツール登録は src/tools/ のソースから行われます。一部の操作は設定によって制限され、デスクトップ機能にはホスト側の追加ユーティリティが必要です。

## アーキテクチャ

    MCP クライアント
      ├─ stdio
      └─ Streamable HTTP（127.0.0.1:31337）
           └─ OAuth 2.0 / PKCE
                └─ オプションの Cloudflare Tunnel
                     ▼
                intoSystem MCP
                 ├─ ツールレジストリ
                 ├─ セキュリティ / 設定
                 ├─ Terminal / Filesystem
                 ├─ Git / Development
                 ├─ Desktop / Hyprland
                 └─ Chrome WebSocket Bridge
                      └─ Chrome 拡張
                           └─ アクティブタブ

Chrome ブリッジは 127.0.0.1:31338 のみで待ち受けます。拡張機能は Chrome のローカル拡張ストレージからトークンを読み込み、ソースコードにはトークンを埋め込みません。Cookie の読み取りやエクスポートは行いませんが、指示された場合は現在のページを読み取り操作できます。

## 必要条件

- Linux（主な対象は Fedora）。
- Node.js 20 以降と npm。
- MCP 対応クライアント。
- デスクトップ機能には Hyprland / Wayland と hyprctl、grim、slurp、ydotool、wl-clipboard などが必要です。
- ブラウザー機能には Google Chrome または Chromium、および extension/chrome-control/ の拡張機能が必要です。
- リモート HTTP 接続には自分で管理するドメインと、必要に応じて Cloudflare Tunnel が必要です。

stdio モードでは、すべてのデスクトップ用ツールをインストールする必要はありません。

## インストール

    git clone <YOUR_GIT_URL>
    cd intosystem-mcp
    npm ci
    npm run build
    npm test

CLI をグローバルインストールする場合：

    npm install -g .
    my-mcp --help

開発モード：

    npm run dev

## シークレットと環境変数

設定ディレクトリを作成し、テンプレートをコピーします。

    mkdir -p ~/.config/my-mcp
    chmod 700 ~/.config/my-mcp
    cp config.toml.example ~/.config/my-mcp/config.toml
    chmod 600 ~/.config/my-mcp/config.toml

テンプレートの値はプレースホルダーです。実際の OAuth シークレットはリポジトリ外で設定してください。次の環境変数は config.toml の値を上書きします。

    export MY_MCP_CLIENT_SECRET='ローカルで生成した一意の値'
    export MY_MCP_CONSENT_KEY='別のランダムな値'

ユーザーサービスで永続化する場合は ~/.config/my-mcp/secrets.env に保存し、権限を制限します。

    chmod 600 ~/.config/my-mcp/secrets.env

ファイル形式の例（ローカルで置き換え、コミットしないでください）：

    MY_MCP_CLIENT_SECRET=replace-locally
    MY_MCP_CONSENT_KEY=replace-locally

付属の systemd unit はファイルが存在すれば読み込みます。実際の値をソース、README、Issue、スクリーンショット、シェル履歴に貼り付けないでください。

その他のアプリケーション用シークレットは MY_MCP_SECRET_<NAME> 環境変数で secret_get ツールに渡せます。取得した値は監査ログに記録されません。

## ローカル実行

    my-mcp
    my-mcp --config ~/.config/my-mcp/config.toml

主なコマンド：

    my-mcp --help
    my-mcp --version
    my-mcp doctor
    my-mcp emergency-stop
    my-mcp emergency-start
    my-mcp oauth authorize
    my-mcp oauth status
    my-mcp oauth refresh
    my-mcp oauth revoke

OAuth は認可コード + PKCE を使用します。my-mcp oauth authorize の出力に従ってブラウザーで認可し、CLI の手順に従ってコードを交換してください。

## Chrome 連携

1. MCP サーバーを一度起動し、~/.config/my-mcp/chrome-bridge.token を生成します。
2. Chrome で chrome://extensions を開きます。
3. デベロッパーモードを有効にし、パッケージ化されていない拡張機能を読み込みます。
4. リポジトリ内の extension/chrome-control/ を選択します。
5. 拡張機能の詳細 → 拡張機能のオプションを開きます。
6. ~/.config/my-mcp/chrome-bridge.token の内容を入力して保存します。
7. browser_status が接続済みになることを確認します。

サーバー側のトークンファイルは制限された権限で作成され、拡張機能側のトークンは Chrome のローカル拡張ストレージに保存されます。トークンを再生成した場合は拡張機能の設定も更新してください。

拡張機能はページテキスト/HTMLの読み取り、クリック、フォーム入力、タブ移動、表示中タブのキャプチャを行えます。現在の Chrome セッションを操作するため、重要な操作の前にアクティブタブを確認してください。

## Cloudflare Tunnel のデプロイ

    [server]
    mode = "http"
    httpHost = "127.0.0.1"
    httpPort = 31337

1. 自分で管理する HTTPS ホスト名に合わせて redirectUri、authorizeUrl、tokenUrl を設定します。
2. cloudflared.example.yml をプライベートな場所へコピーします。
3. Tunnel ID、認証情報ファイルのパス、mcp.example.com を自分の値に置き換えます。
4. HTTP サーバーを起動します。

       my-mcp --mode http --config ~/.config/my-mcp/config.toml

5. プライベート設定を使用して Tunnel を起動します。

       cloudflared tunnel --config /path/to/private/cloudflared.yml run

実際の Cloudflare 認証情報 JSON やアカウント固有の設定をコミットしないでください。

## systemd ユーザーサービス

    mkdir -p ~/.config/systemd/user
    cp my-mcp.service ~/.config/systemd/user/my-mcp.service
    systemctl --user daemon-reload
    systemctl --user enable --now my-mcp.service
    systemctl --user status my-mcp.service

my-mcp がサービスの PATH にあることを確認してください。npm のグローバルパスが異なる場合は unit を調整します。任意のシークレットファイルは ~/.config/my-mcp/secrets.env です。

## 更新と pull

    cd /path/to/intosystem-mcp
    git status
    git pull --ff-only origin main
    npm ci
    npm run build
    npm test

ローカル変更がある場合は pull の前に commit または stash してください。--ff-only は意図しないマージコミットを防ぎます。サービスを再起動する前に変更内容と設定への影響を確認してください。

## 設定リファレンス

| 設定 | 用途 | デフォルト / 推奨 |
|---|---|---|
| server.mode | トランスポート | stdio |
| server.httpHost | HTTP バインド | 127.0.0.1 |
| server.httpPort | HTTP ポート | 31337 |
| server.oauth.enabled | OAuth の有効化 | サンプルは true |
| server.oauth.clientId | OAuth クライアント ID | ローカル ID |
| server.oauth.clientSecret | OAuth クライアントシークレット | MY_MCP_CLIENT_SECRET を推奨 |
| server.oauth.consentKey | 所有者の同意キー | MY_MCP_CONSENT_KEY を推奨 |
| paths.allow / paths.deny | ファイルシステムポリシー | ホストに合わせて確認 |
| commands.allow / commands.deny | コマンドポリシー | 設定例を確認 |
| tools.groups.* | ツールグループ | グループごとの真偽値 |
| tools.inputSimulation | デスクトップ入力 | false |
| tools.elevation | 特権操作 | false |
| tools.destructive | 破壊的操作 | false |
| limits.* | 実行制限 | 設定例を参照 |

## セキュリティモデルと制限

- HTTP はデフォルトでループバックのみで待ち受けます。直接インターネットに公開しないでください。
- OAuth は認可コード + PKCE を使用します。一意で十分にランダムなシークレットを使用し、設定ファイルを保護してください。
- 子プロセスの環境変数はフィルタリングされます。明示的な許可リストと MY_MCP_* のみが転送されます。
- ファイルシステムとコマンドのポリシーは設定可能です。書き込みや実行を有効にする前にホスト環境に合わせて確認してください。
- 不要な場合は高影響のツールグループと入力シミュレーションを無効にしてください。
- Chrome ブリッジはローカル WebSocket とランダムトークンを使用し、拡張機能側のトークンはソースではなく Chrome のローカルストレージに保存されます。
- ブラウザーツールは既存の Chrome セッションで動作します。ログイン状態やページに影響を与える可能性があります。
- このプロジェクトは強力なホスト自動化ソフトウェアであり、強化済みのマルチテナントサンドボックスではありません。信頼できるクライアントのみで使用し、リモート公開前にコードを監査してください。

## トラブルシューティング

- browser_status が未接続：MCP サービス、拡張機能の有効状態、保存トークンと ~/.config/my-mcp/chrome-bridge.token の一致を確認します。
- HTTP 接続拒否：127.0.0.1:31337 の待ち受けと Tunnel の転送先を確認します。
- OAuth redirect mismatch：3つの OAuth URL が同じ HTTPS ホスト名を使用し、登録済みコールバックと一致することを確認します。
- デスクトップコマンドがない：必要なホストツールをインストールし、my-mcp doctor を再実行します。
- ビルドまたはテスト失敗：Node.js のバージョンを確認し、npm ci 後に再ビルドします。

## プロジェクト構成

    .
    ├── bin/                       # CLI エントリーポイント
    ├── extension/chrome-control/  # Chrome 拡張とトークン設定ページ
    ├── src/
    │   ├── config.ts              # 設定スキーマと環境変数の上書き
    │   ├── index.ts               # CLI と OAuth コマンド
    │   ├── oauth.ts               # OAuth / PKCE
    │   ├── security.ts            # パス、コマンド、環境、監査ポリシー
    │   ├── server.ts              # MCP トランスポートと HTTP エンドポイント
    │   └── tools/                 # ブラウザー、デスクトップ、開発、ファイル、Git、システム、ターミナル
    ├── test/                      # 単体テスト
    ├── config.toml.example        # 安全な設定テンプレート
    ├── cloudflared.example.yml    # 汎用 Tunnel テンプレート
    ├── my-mcp.service             # systemd ユーザーサービス
    ├── LICENSE                    # GPL-3.0-only
    └── README*.md                 # 英語、中国語、日本語のガイド

## ライセンス

本プロジェクトは GNU GPL v3.0でライセンスされています。詳細は LICENSE を参照してください。

## ブラウザー制御、スクリーンショット座標、入力分離

Web タスクでは Chrome 拡張ブリッジと DOM/アクセシビリティ API を使用し、物理マウスやキーボードを操作しません。`browser_screenshot` は現在のタブの可視ビューポート全体を元の解像度で返し、CSS ビューポート寸法と devicePixelRatio も提供します。チャット UI ではプレビュー画像が縮小される場合があるため、プレビューのピクセルを画面座標として使用しないでください。CSS セレクターを優先し、座標が必要な場合は `browser_click_at_normalized`（0〜10000）を使用します。ページ DOM が CSS ビューポート内で対象要素を判定します。

Chrome 起動前に `browser_status` と Hyprland の既存ウィンドウを確認してください。Chrome ウィンドウがあれば再利用し、存在しない場合のみ `chrome_ensure` を一度呼び出します。同じタスクで Chrome を二重起動せず、通常の Web タスクのためにワークスペースを切り替えません。

MCP はユーザーの物理マウス、タッチパッド、キーボードを grab、無効化、遮断、傍受せず、evdev grab も導入しません。デスクトップ用 `ydotool` はグローバル入力でありユーザー操作と競合する可能性があるため、Web 自動化では禁止します。ネイティブ GUI でシミュレート入力が必要な場合は、事前に入力競合の可能性を説明してください。
