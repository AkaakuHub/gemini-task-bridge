# gemini-task-bridge

OpenCode から Gemini の Tasks をモデルとして使うためのローカルブリッジです。ブラウザ自動操作や非公開 API は使わず、公式のカスタムアプリ（MCP）＋ OAuth 承認だけで動作します。

```
OpenCode ──OpenAI互換API──▶ ブリッジ(127.0.0.1:8790)
                                 ▲
Tasks in Gemini ──カスタムアプリ(MCP)──▶ OAuthプロキシ＋Tailscale Funnel ──▶ ブリッジ(127.0.0.1:8030/mcp)
```

Gemini 側の Tasks が `next_job`（またはデバイス名付き `next_job_<device>`）でジョブを受け取り、`submit_result` で返答やツール呼び出しを返します。ツール呼び出し（bash やファイル編集など）は OpenCode が手元の PC で自身の権限設定に従って実行します。

## 主な機能

- **OpenAI 互換 API (`127.0.0.1:8790/v1`)**: `task` / `swarm` / `title` の 3 モデルを提供。`title` はローカルで即答するため Tasks を消費しません。
- **差分送信 (`mode: delta`)**: 同じ OpenCode 会話は同じ Tasks に割り当て、毎回差分だけを送ります（巻き戻し・編集・手動圧縮時は `mode: full` で再送）。
- **会話の判定**: OpenCode が付ける `x-opencode-session-id` ヘッダで会話を見分けます。ヘッダの無いクライアントでは、従来どおり履歴のハッシュで判定します。ジョブには会話ごとの `conversation_id` が付きます。
- **サブエージェントは親と同じ Tasks の中で処理**: OpenCode のサブエージェント（1.x の `task` ツール、V2 の `subagent` ツール）の子セッションは、`x-opencode-parent-session-id` ヘッダで親の会話に結び付け、新しい Tasks や UUID は作りません。親と同じ Tasks に `subagent`（`parent_conversation_id`）の印を付けて毎回 `mode: full` で送り、Tasks はそれを自分のサブエージェントに渡して返答を作ります。子が動いている間、その Tasks は別の会話に再利用されません。OpenCode 1.19.6 と V2 2.5.1 の両方で、偽の Tasks を使った通し確認をしています。
- **アイドル Tasks の自動再利用 (`BRIDGE_REUSE_IDLE`)**: 既定で有効。すでに待機中の生きた Tasks があれば、新しい会話でも新規 UUID を発行せず `mode: full` で再利用します。
- **複数台対応（デバイス名付き MCP ツール名）**: 既定でホスト名から `next_job_<device>` / `get_job_chunk_<device>` / `submit_result_<device>` を自動生成し、複数台の PC を同じ Gemini アカウントに繋いでもツール名が競合しません（`BRIDGE_DEVICE_NAME` で上書き、空文字でサフィックス無効化）。
- **OpenCode 画面内の UUID・状態表示**:
  - 新規 Tasks 待機時に、開始プロンプト全文を OpenCode の返答の先頭に `--- gemini-task-bridge: start prompt ---` から `--- gemini-task-bridge: end ---` までのブロックで表示します（プラグイン不要）。このブロックは次のリクエストでブリッジが取り除くので、Gemini には送られず、差分送信も崩れません。`reasoning_content` は OpenCode の TUI で既定では表示されない（`thinking_mode` の既定が hide）ため使っていません。
  - 同梱の OpenCode V2 TUI プラグイン（`opencode-plugin/`）を入れると、フッター常時ステータス表示・トースト通知・クリップボード自動コピー・`/bridge` / `/bridge-release` コマンドが使えます
- **WSL クリップボード対応**: WSL 環境を自動検出し、`powershell.exe`（UTF-8 `Set-Clipboard`）経由で文字化けなく Windows クリップボードへコピーします。
- **Swarm 階層型＋敵対的レビュープロトコル**: `gemini-bridge/swarm` 利用時、軽い参照ターンは低レイテンシで即応答し、設計・実装・最終確認ターンでは実装担当と敵対的レビュアーの並列サブエージェントを起動するよう開始プロンプトに組み込んでいます。

## 起動

```bash
npm install
npm run up         # ブリッジ＋OAuthプロキシ＋Tailscale Funnel をまとめて起動
npm start          # ブリッジ単体（OpenAI互換 127.0.0.1:8790、MCP 127.0.0.1:8030/mcp）
npm test           # 単体テスト
npm run fake       # 偽Gemini（Tasks の代わりに手元で動作確認）
```

管理エンドポイント:
- `GET http://127.0.0.1:8790/admin/state` — 現在のワーカー・レーン状態
- `GET http://127.0.0.1:8790/admin/events` — SSE リアルタイムイベント配信（TUI プラグイン用）
- `GET http://127.0.0.1:8790/admin/prompt?worker=<worker_id>` — 開始プロンプト取得
- `POST http://127.0.0.1:8790/admin/release?worker=<worker_id>` — ワーカーの会話割り当てを解除

### 環境変数

| 変数 | 既定 | 意味 |
|---|---|---|
| `BRIDGE_API_PORT` | `8790` | OpenAI 互換 API のポート |
| `BRIDGE_MCP_PORT` | `8030` | MCP のポート |
| `BRIDGE_DEVICE_NAME` | `os.hostname()`（正規化済み） | MCP ツール名のサフィックス（例: `next_job_takebook`）。`""` を明示するとサフィックスなし |
| `BRIDGE_REUSE_IDLE` | `1`（有効） | `0` にすると新しい会話ごとに必ず新規 Tasks を発行 |
| `BRIDGE_MENTION` | （なし） | 開始プロンプト先頭に付与するメンション（例: `@Task Bridge(takebook)`） |
| `BRIDGE_MAX_WAIT_S` | `50` | `next_job` のロングポーリング上限秒数 |
| `BRIDGE_JOB_TIMEOUT_S` | `900` | 1 件の返答を待つ上限秒数 |
| `BRIDGE_WORKER_STALE_S` | `180` | この秒数ポーリングがないワーカーを stale 扱い |
| `BRIDGE_IDLE_STOP_S` | `1800` | 仕事がないワーカーに `stop` を返すまでの秒数 |
| `BRIDGE_CHUNK_CHARS` | `32768` | この文字数を超えるジョブはチャンク分割 |
| `BRIDGE_STATE_DIR` | `~/.config/gemini-task-bridge` | 発行済み `worker_id`（`workers.json`）の保存先 |

> **ノート PC / macOS でのヒント**: ネットワーク切替で `os.hostname()` が変わると Gemini 側の MCP ツールキャッシュとずれるため、固定名にしたい場合は `BRIDGE_DEVICE_NAME=my_mac` のように明示指定してください。ツール名を変えたあとは Gemini のカスタムアプリ設定から再同期してください。

## OpenCode の設定

プロジェクトの `opencode.json`（または `~/.config/opencode/opencode.json`）:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "compaction": { "auto": false },
  "provider": {
    "gemini-bridge": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Gemini Tasks bridge",
      "options": { "baseURL": "http://127.0.0.1:8790/v1", "apiKey": "local" },
      "models": {
        "task":  { "name": "Gemini Tasks (task)",  "limit": { "context": 1000000, "output": 65536 } },
        "swarm": { "name": "Gemini Tasks (swarm)", "limit": { "context": 1000000, "output": 65536 } },
        "title": { "name": "Local title (no Gemini)", "limit": { "context": 200000, "output": 100 } }
      }
    }
  },
  "model": "gemini-bridge/swarm",
  "small_model": "gemini-bridge/title"
}
```

### OpenCode V2 TUI プラグイン（任意）

`opencode-plugin/` を `~/.config/opencode/plugins/gemini-task-bridge-tui/` に配置し、`~/.config/opencode/cli.json` の `plugins` に追加すると、OpenCode のフッター状態表示・トースト通知・`/bridge`・`/bridge-release` が有効になります。

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": [
    "file:///path/to/.config/opencode/plugins/gemini-task-bridge-tui/src/tui.tsx"
  ]
}
```

接続先 URL を変えたい場合は環境変数 `GEMINI_BRIDGE_URL` で上書きできます（既定 `http://127.0.0.1:8790`）。

## Gemini 側（カスタムアプリ）

`npm run up` 1 回で以下をまとめて起動します:

1. ブリッジ本体（OpenAI 互換 `8790`、MCP `8030`）
2. OAuth プロキシ（`127.0.0.1:8021` → `8030/mcp`）。`vendor/mcp-auth-proxy/` に kuraneko1/gemini-desktop-commander-mcp の `proxy/server.py`（MIT）を同梱しています。設定は `~/.config/gemini-task-bridge-proxy` に保存されます。
3. Tailscale Funnel の `https://<マシン名>.<tailnet名>.ts.net:8443`

表示された URL と `owner_code` を Gemini の **設定 → パーソナル インテリジェンス → アプリ連携 → カスタムアプリ** に登録してください。プロキシ設定ディレクトリを残す限り、2 回目以降の `npm run up` で再登録は不要です。

- Ctrl+C でブリッジとプロキシを止め、Funnel ポートも閉じます（閉じたくないときは `BRIDGE_KEEP_FUNNEL=1`、閉じるだけなら `npm run down`）。
- 8443 が使用中の場合は `BRIDGE_FUNNEL_PORT=10000` で変更できます（Tailscale Funnel は 443・8443・10000 に対応）。
- Python 3.9 以上と、ログイン済みで MagicDNS・HTTPS 証明書が有効な Tailscale が必要です。

| 変数 | 既定 | 意味 |
|---|---|---|
| `BRIDGE_FUNNEL_PORT` | `8443` | Funnel で公開するポート |
| `BRIDGE_PROXY_PORT` | `8021` | OAuth プロキシのローカルポート |
| `BRIDGE_PROXY_CONF` | `~/.config/gemini-task-bridge-proxy` | プロキシの設定ディレクトリ（`owner_code` など） |
| `BRIDGE_KEEP_FUNNEL` | （なし） | `1` にすると終了時に Funnel を閉じない |
| `BRIDGE_PROXY_SCRIPT` | （同梱） | 外部の `server.py` を使う場合のパス |
| `TAILSCALE` | `tailscale` | `tailscale` コマンドのパス |

## ライセンス

MIT（[LICENSE](LICENSE)）

`vendor/mcp-auth-proxy/` は kuraneko1/gemini-desktop-commander-mcp（commit `5209451`, 2026-12-10）の `proxy/server.py`（MIT License、同ディレクトリに `LICENSE` 同梱）を使用しています。
