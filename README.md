# gemini-task-bridge

OpenCode から Gemini の Tasks を使うための中継です。ブラウザ操作はしません。

```
OpenCode ──OpenAI互換API──▶ ブリッジ(127.0.0.1:8790)
                                 ▲
Tasks in Gemini ──カスタムアプリ(MCP)──▶ OAuthプロキシ＋Tailscale Funnel ──▶ ブリッジ(127.0.0.1:8030/mcp)
```

Tasks を手で開始し、`next_job` で仕事を受け取り、`submit_result` で返答を返します。OpenCode が出したツール呼び出し（bash など）は、OpenCode が自分の権限設定のもとで手元の PC で実行します。

## 会話とTasksの対応

OpenCode のセッション（会話）と Tasks は常に1対1です。1つの会話はずっと同じ Tasks に結びつけ、送るのは毎回差分だけです。

- **巻き戻し・編集・手動の圧縮**: 同じ Tasks に会話全体を送り直します（`mode: full`）。
- **新しい会話が来たとき**: OpenCode から新しいセッションのリクエストが来た時点で、ブリッジが worker_id（UUID）を発行し、その ID を埋め込んだ開始プロンプトをブリッジのコンソールに出してクリップボードにも入れます。新しい Tasks を開いて貼れば、待っていたリクエストがその Tasks に届きます。空いている Tasks を使い回すことはしません。
- **貼る前に OpenCode が諦めたとき**: その ID は捨て、やり直しのリクエストには新しい ID と開始プロンプトを出します。
- **worker_id**: ブリッジが発行した UUID だけを受け付けます。それ以外の ID で `next_job` を呼ぶとエラーになるので、サブエージェントや書き間違いが別の worker になることはありません。発行した ID は `~/.config/gemini-task-bridge/workers.json`（`BRIDGE_STATE_DIR` で変更可）に残るので、ブリッジを再起動しても開いている Tasks はそのまま使えます。
- **Tasks が止まったとき**: 会話の割り当ては残ります。同じ Tasks で再開すれば、差分のまま続きます。
- **割り当てを外したいとき**: `curl -X POST '127.0.0.1:8790/admin/release?worker=<worker_id>'`（worker_id は `/admin/state` で見られます）。その会話の次のリクエストは、新しい ID の Tasks に全文で送ります。

## モデル名

- **task**（`gemini-bridge/task`）: 普通に使う。
- **swarm**（`gemini-bridge/swarm`）: 送り先は task と同じ Tasks で、差分送信も同じ。ジョブに `use_swarm: true` が付き、その回は Tasks 自身の swarm を使うよう開始プロンプトで頼みます（Tasks の swarm はプロンプトで頼むと使われる、とaremaに確認済み）。ブリッジ側で Tasks を増やすことはしません。
- **title**（`gemini-bridge/title`）: OpenCode のセッション名づけ用。Gemini を呼ばず、最後のユーザー発言の先頭50字を返します。`small_model` に指定してください（指定しないと、名づけだけで Tasks を1本使ってしまいます）。

## 起動

```
npm install
npm run up         # ブリッジ＋OAuthプロキシ＋Funnel をまとめて起動（下の「Gemini 側」）
npm start          # ブリッジだけ。OpenAI互換 127.0.0.1:8790、MCP 127.0.0.1:8030/mcp
npm test           # 単体テスト
npm run fake       # 偽Gemini（Tasks の代わりに手元で動作確認。発行された ID を自分で拾う）
```

状態は `curl 127.0.0.1:8790/admin/state` で見られます。

### 環境変数

| 変数 | 既定 | 意味 |
|---|---|---|
| BRIDGE_API_PORT | 8790 | OpenAI互換APIのポート |
| BRIDGE_MCP_PORT | 8030 | MCPのポート |
| BRIDGE_MAX_WAIT_S | 50 | `next_job` が仕事を待つ最大秒数 |
| BRIDGE_JOB_TIMEOUT_S | 900 | 1件の返答を待つ上限 |
| BRIDGE_WORKER_STALE_S | 180 | これだけ来ない Tasks は `/admin/state` で stale と表示 |
| BRIDGE_IDLE_STOP_S | 1800 | 仕事がない Tasks に stop を返すまで |
| BRIDGE_CHUNK_CHARS | 32768 | これを超える仕事は分割して渡す |
| BRIDGE_STATE_DIR | ~/.config/gemini-task-bridge | 発行した worker_id の保存先 |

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
  "model": "gemini-bridge/task",
  "small_model": "gemini-bridge/title"
}
```

`compaction.auto: false` で自動圧縮を止めます（手動の圧縮は使えます。圧縮すると会話が変わるので、次は全体の送り直しになります）。

クラウドなどで models.opencode.ai に届かない環境では、`OPENCODE_DISABLE_MODELS_FETCH=true` を付けないと OpenCode が止まります（普通のPCでは不要）。

## Gemini 側（カスタムアプリ）

`npm run up` 1回で、次の3つをまとめて起動します。

1. ブリッジ本体（OpenAI互換 8790、MCP 8030）
2. OAuthプロキシの2つ目（127.0.0.1:8021 → 8030/mcp）。kuraneko1/gemini-desktop-commander-mcp の `proxy/server.py`（MIT）を `vendor/mcp-auth-proxy/` に同梱しています。設定は既存の Desktop Commander 用とは別の `~/.config/gemini-task-bridge-proxy` に置きます。
3. Tailscale Funnel の `https://<マシン名>.<tailnet名>.ts.net:8443`（443 は Desktop Commander が使っているので触りません）

```
npm install
npm run up
```

最後に貼るURLと owner_code が表示されます。

```
 Gemini の 設定 → パーソナル インテリジェンス → アプリ連携 → カスタムアプリ
 に、このURLを貼ってください:

   https://<マシン名>.<tailnet名>.ts.net:8443/mcp

 承認画面で入れる owner_code:
   （自動生成された文字列）
```

カスタムアプリへの追加だけは Gemini の画面での操作なので、表示されたURLを貼り、承認画面で owner_code を入れてください。プロキシの設定ディレクトリを消さない限り、2回目以降の `npm run up` でもURLと owner_code は変わらないので、Gemini 側の登録はやり直さなくて済みます。

- Ctrl+C でブリッジとプロキシを止め、8443 の Funnel も閉じます。Funnel を開いたままにしたいときは `BRIDGE_KEEP_FUNNEL=1`。閉じるだけなら `npm run down`。
- 8443 がすでに別のものに向いていると、起動前に止まります。`BRIDGE_FUNNEL_PORT=10000` で変えられます（Funnel が使えるのは 443・8443・10000 だけ）。
- Gemini が 8443 のような443以外のポートのURLを受け付けるかは未確認です。受け付けなかったら教えてください。
- Python 3.9 以上と Tailscale（ログイン済み、MagicDNS と HTTPS 証明書が有効）が要ります。Funnel を初めて使うときは、有効化のリンクが表示されるので開いてから `npm run up` をやり直してください。
- インストール済みの別の `server.py` を使いたいときは `BRIDGE_PROXY_SCRIPT` にパスを入れてください。

| 変数 | 既定 | 意味 |
|---|---|---|
| BRIDGE_FUNNEL_PORT | 8443 | Funnel で公開するポート |
| BRIDGE_PROXY_PORT | 8021 | OAuthプロキシのローカルポート |
| BRIDGE_PROXY_CONF | ~/.config/gemini-task-bridge-proxy | プロキシの設定ディレクトリ（owner_code など） |
| BRIDGE_KEEP_FUNNEL | （なし） | 1 にすると終了時に Funnel を閉じない |
| TAILSCALE | tailscale | tailscale コマンドのパス |

## Tasks の開始プロンプト

手で書く必要はありません。OpenCode で新しいセッションを始めるたびに、ブリッジのコンソールにこう出て、プロンプトはクリップボードにも入ります。

```
================ 新しい Tasks に貼る開始プロンプト ================
OpenCode で新しい会話が始まりました。新しい Tasks を開いてこれを貼ってください。
You are a worker for my local coding agent (OpenCode), connected through the custom app "task-bridge".
Your worker_id is 3f2c…（UUID）.
…
====================================================================
```

Tasks を開いて貼るまで、OpenCode 側のリクエストはそのまま待ちます（上限は `BRIDGE_JOB_TIMEOUT_S`）。同じセッションの2回目以降はその Tasks に差分で届くので、プロンプトは出ません。セッション名の生成（`title` モデル）はブリッジが自分で返すので、これも Tasks を使いません。

プロンプトの文面は `src/prompt.js` にあります。OpenCode の応答の中には出しません（会話の履歴に混ざると差分がずれるため）。

## PCで測ってほしいこと

1. **呼び出しの待ち上限**: `BRIDGE_MAX_WAIT_S` を 30 → 60 → 110 と変えて起動し、Tasks で `next_job` が仕事なしで返るまで待たせる。エラーにならず `idle` が返った最大値を教えてください。
2. **1回で渡せる量**: `BRIDGE_CHUNK_CHARS` を 32768 → 65536 → 131072 と変え、OpenCode で大きめのファイルを読ませる。Tasks が分割せずに受け取れた最大値を教えてください。
3. **Tasks がどこまで続くか**: `npm run fake` は使わず、Tasks 1本で OpenCode に普通に作業させ、ループが止まるまでの時間かジョブ数を教えてください。止まったときの Tasks の表示もあれば。
4. **確認の頻度**: `next_job` と `submit_result` のたびに Gemini が実行の確認を求めるかどうか。
5. **swarm**: モデルを `gemini-bridge/swarm` にして大きめの作業を頼み、次の3つを見てください。
   - Tasks が swarm を使ったか（作業パネルにサブエージェントが出るか）。
   - サブエージェントが task-bridge のツールを呼んだか。ブリッジのログにはツール呼び出しごとに `tool_call` の行（ツール名、worker_id、job_id）が出るので、発行されていない worker_id での `next_job`（`unknown_worker` エラーになる） や、同じ job_id への2回目の `submit_result` があればサブエージェントが呼んだと分かります。
   - swarm の途中経過がどこに残るか（Tasks のスレッド、作業パネル、Gemini のアクティビティなど）。

## ライセンス

`vendor/mcp-auth-proxy/` は kuraneko1/gemini-desktop-commander-mcp（commit 5209451, 2026-12-10）の `proxy/server.py` で、MIT License（同じフォルダの LICENSE）です。


MIT
