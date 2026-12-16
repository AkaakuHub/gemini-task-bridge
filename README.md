# gemini-task-bridge

OpenCode から Gemini の Tasks をモデルとして使うローカルブリッジ。公式のカスタムアプリ（MCP）と OAuth だけで動く。

```mermaid
flowchart LR
  OC[OpenCode] -- OpenAI互換API --> API["127.0.0.1:8790"]
  T[Tasks in Gemini] -- "カスタムアプリ(MCP)" --> P[OAuthプロキシ＋Tailscale Funnel]
  P --> MCP["127.0.0.1:8030/mcp"]
  subgraph B[ブリッジ]
    API
    MCP
  end
```

## 必要なもの

- Node.js 20.6 以上、pnpm
- Python 3.9 以上（OAuth プロキシ）
- Tailscale（ログイン済み、MagicDNS と HTTPS 証明書が有効）

## セットアップ

```bash
pnpm install
cp opencode.example.json opencode.json   # または ~/.config/opencode/opencode.json
```

ポートを変更する場合は、リポジトリ直下の`.config/ports.json`に変更する項目だけを書きます。環境変数が優先されます。停止するまでは設定を変更しないでください。

```json
{ "funnelPort": 10000, "proxyPort": 8021, "apiPort": 8790, "mcpPort": 8030 }
```

## 起動

```bash
pnpm run up    # ブリッジ＋OAuthプロキシ＋Funnel。Ctrl+C で全部止める
pnpm run down  # Funnel のポートだけ閉じる
pnpm start     # ブリッジ単体
```

1. `pnpm run up` が出すURLを Gemini の **設定 → パーソナル インテリジェンス → アプリ連携 → カスタムアプリ** に登録し、起動時に案内されたファイルの`owner_code`を承認画面で入力します。
2. OpenCode の最初の返答に出る開始プロンプトを、Gemini の新しい Tasks に貼る（会話 1 つにつき Tasks 1 つ）
3. モデルは `gemini-bridge/task`・`gemini-bridge/swarm`。`gemini-bridge/title` はローカルで答える

## 管理 API

`http://127.0.0.1:8790` で受ける。

- `GET /admin/state`: worker と会話の割り当て
- `GET /admin/events`: 状態の変化を SSE で流す（TUI プラグインが使う）
- `GET /admin/prompt?worker=<worker_id>`: 開始プロンプト。`worker` を省くと、新しい Tasks を待っている worker か最近動いた worker
- `POST /admin/release?worker=<worker_id>`: worker の会話の割り当てを外す（ジョブの処理中は外さない）

## 注意

- 非公式ツール。Gemini の Tasks をこの使い方で動かすことを Google が認めているかは分からない。各自のアカウントで自己責任で使う
- `pnpm run up` で MCP が Tailscale Funnel からインターネットに公開される。守りは OAuth プロキシと `owner_code` だけなので、`owner_code` は人に見せない・共有しない

`pnpm run up`で新しく発行するアクセストークンの有効期限は1時間、更新トークンは30日です。`MCP_ACCESS_TTL`と`MCP_REFRESH_TTL`で秒数を指定します。

## 開発

```bash
pnpm check      # 型検査・lint・整形・proto lint・テストをまとめて
pnpm test
pnpm fake       # 偽の Tasks（手元で動作確認）
pnpm generate   # proto/ から src/gen/ を生成
pnpm format
```

## TUI プラグイン（任意）

`opencode-plugin/` を `~/.config/opencode/plugins/gemini-task-bridge-tui/` に置き、`~/.config/opencode/cli.json` に足す。接続先は `GEMINI_BRIDGE_URL`（既定 `http://127.0.0.1:8790`）。

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["file:///path/to/.config/opencode/plugins/gemini-task-bridge-tui/src/tui.tsx"]
}
```

## 環境変数

| 変数                       | 既定                                 | 意味                                                          |
| -------------------------- | ------------------------------------ | ------------------------------------------------------------- |
| `BRIDGE_API_PORT`          | `8790`                               | OpenAI 互換 API のポート                                      |
| `BRIDGE_MCP_PORT`          | `8030`                               | MCP のポート                                                  |
| `BRIDGE_DEVICE_NAME`       | ホスト名                             | MCP ツール名の末尾（`next_job_<device>`）。`""` で付けない    |
| `BRIDGE_REUSE_IDLE`        | `0`                                  | `1`で待機中のTasksを別の会話に再利用                          |
| `BRIDGE_REUSE_QUIET_S`     | `900`                                | この秒数動いていない会話の Tasks だけ再利用する               |
| `BRIDGE_MENTION`           | なし                                 | 開始プロンプトの先頭に付けるメンション                        |
| `BRIDGE_MAX_WAIT_S`        | `240`                                | `next_job` が待つ上限秒数                                     |
| `BRIDGE_JOB_TIMEOUT_S`     | `900`                                | 1 件の返答を待つ上限秒数                                      |
| `BRIDGE_WORKER_STALE_S`    | `180`                                | この秒数ポーリングが無い Tasks を止まったとみなす             |
| `BRIDGE_IDLE_STOP_S`       | `0`（返さない）                      | 仕事が無い Tasks に `stop` を返すまでの秒数                   |
| `BRIDGE_TOOL_WAIT_STOP_S`  | `0`（返さない）                      | OpenCode のツール実行がこの秒数続いたら `stop` を返す         |
| `BRIDGE_CHUNK_CHARS`       | `32768`                              | これより大きいジョブは分割する                                |
| `BRIDGE_TRIM_TOOL_CHARS`   | `6000`                               | full 再送で、これより長い古いツール出力を縮める（`0` で無効） |
| `BRIDGE_HIDE_TOOLS`        | なし                                 | Gemini に見せないツール名（カンマ区切り）                     |
| `BRIDGE_PROMPT_EXTRA_FILE` | なし                                 | 開始プロンプトの末尾に足す文章のファイル                      |
| `BRIDGE_STATE_DIR`         | `~/.config/gemini-task-bridge`       | `workers.json` の置き場所                                     |
| `BRIDGE_FUNNEL_PORT`       | `8443`                               | Funnel のポート（443・8443・10000）                           |
| `BRIDGE_PROXY_PORT`        | `8021`                               | OAuth プロキシのポート                                        |
| `BRIDGE_PROXY_CONF`        | `~/.config/gemini-task-bridge-proxy` | プロキシの設定（`owner_code` など）                           |
| `BRIDGE_PROXY_SCRIPT`      | 同梱                                 | 別の `server.py` を使うときのパス                             |
| `BRIDGE_KEEP_FUNNEL`       | なし                                 | `1` で終了時に Funnel を閉じない                              |
| `TAILSCALE`                | `tailscale`                          | `tailscale` コマンドのパス                                    |

## ライセンス

MIT（[LICENSE](LICENSE)）。`vendor/mcp-auth-proxy/` は kuraneko1/gemini-desktop-commander-mcp（commit `5209451`）の `proxy/server.py`（MIT、同ディレクトリに `LICENSE`）。
