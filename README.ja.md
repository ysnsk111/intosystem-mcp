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

## 認証と接続のライフサイクル

intoSystem には独立した2つの認証レイヤーがあります。保護する接続が異なり、トークンを相互に流用することはできません。

### MCP クライアント → MCP サーバー（OAuth 2.0 / PKCE）

1. ホスト上で HTTP サーバーを起動します。既定では 127.0.0.1:31337 のみで待ち受けます。リモート接続では信頼できる HTTPS Tunnel またはリバースプロキシを使用し、31337 をインターネットへ直接公開しないでください。
2. MCP クライアントにサーバーの MCP endpoint を登録します。リモート利用時は、自分の Tunnel の HTTPS アドレスを指定します。具体的なパスはデプロイ設定によって異なります。
3. MCP クライアントから OAuth 認可を開始します。認可ページでログイン/アクセスを承認し、登録済み redirect URI に戻ります。
4. クライアントは PKCE を使って authorization-code を交換し、自身の access/refresh token を保存します。失効または取り消された場合は、そのクライアントで再接続または再認可してください。
5. OAuth client secret と consent key はサーバー側の秘密情報です。プライベート設定または ~/.config/my-mcp/secrets.env に保存し、リポジトリや Chrome 拡張に入れないでください。

redirectUri、authorizeUrl、tokenUrl は自分の HTTPS ホスト名と一致させてください。MCP クライアントの OAuth と Chrome Bridge Token は別物です。

### Chrome 拡張 → ローカルブラウザブリッジ（独立したローカルトークン）

1. MCP サーバーを少なくとも一度起動します。サーバーは ~/.config/my-mcp/chrome-bridge.token にランダムトークンを生成します。
2. Chrome で chrome://extensions を開き、デベロッパーモードを有効にして「パッケージ化されていない拡張機能を読み込む」を選びます。
3. この checkout の extension/chrome-control/ ディレクトリを選択します。Chrome はこの場所から拡張を読み込むため、ディレクトリを移動または削除しないでください。
4. 拡張機能の「詳細 → 拡張機能のオプション」を開き、トークンファイルの内容をパスワード欄に貼り付けて保存します。トークンをチャット、Issue、スクリーンショット、ソースコードに含めないでください。
5. オプションページに **CONNECTED** と表示されることを確認します。または MCP の browser_status を呼び出し、connected=true を確認します。
6. トークンは Chrome のローカル拡張ストレージに保存されます。Chrome 起動時や拡張 Service Worker 再起動時に ws://127.0.0.1:31338 へ自動再接続します。サーバー側のトークンファイルはホスト上に保持してください。
7. サーバー側トークンを再生成した場合は、拡張オプションで古い値を消去し、新しい値を保存します。拡張ソースを更新した場合は chrome://extensions で Reload を実行してください。

Bridge Token はローカル Chrome WebSocket ブリッジだけを認証します。MCP クライアントの HTTP 接続を認証するものではありません。OAuth も Chrome 拡張の認証を代替しません。

### 再起動後の永続性

- 付属の systemd ユーザーサービスは systemctl --user enable --now my-mcp.service で有効化できます。有効な場合、ユーザーの systemd セッション開始時に起動します。デスクトップ機能にはグラフィカルセッションへのログインが必要です。
- Chrome は読み込み済みの unpacked extension とローカル拡張ストレージを通常の再起動後も保持します。PC または Chrome の再起動でトークンは通常消えず、Chrome を再度開くと拡張が自動再接続します。ただし、このプロジェクト自体は Chrome の自動起動を保証しません。
- ブラウザ操作には、ホストの起動、ユーザーセッションへのログイン、MCP サーバーの稼働、Chrome の起動が必要です。デスクトップ操作にもグラフィカルセッションが必要です。
- MCP クライアント側の接続認可はクライアントが管理します。PC の再起動で通常は消えませんが、セッションの期限切れや認可取り消し時には再接続または OAuth 認可が必要になる場合があります。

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

ネイティブデスクトップのスクリーンショットでは座標範囲を明示します。`screenshot_window` はタイル/分割表示を含むアクティブウィンドウ全体とその境界を返します。この画像に対する `mouse_click_at_normalized` / `mouse_move_normalized` では `scope: "window"` を指定してください。`screenshot_monitor` は `scope: "monitor"`、`screenshot_full` は `scope: "desktop"` と組み合わせます。座標は各画像の境界内で 0〜10000 に正規化され、チャットプレビューの縮尺には依存しません。一時スクリーンショットファイルは画像返却後に削除されます。

Chrome 起動前に `browser_status` と Hyprland の既存ウィンドウを確認してください。Chrome ウィンドウがあれば再利用し、存在しない場合のみ `chrome_ensure` を一度呼び出します。同じタスクで Chrome を二重起動せず、通常の Web タスクのためにワークスペースを切り替えません。

MCP はユーザーの物理マウス、タッチパッド、キーボードを grab、無効化、遮断、傍受せず、evdev grab も導入しません。デスクトップ用 `ydotool` はグローバル入力でありユーザー操作と競合する可能性があるため、Web 自動化では禁止します。ネイティブ GUI でシミュレート入力が必要な場合は、事前に入力競合の可能性を説明してください。
