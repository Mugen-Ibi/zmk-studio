# 配列テンプレートとCodex MCP

この機能を含むソースからビルドしたStudioを使用します。公開済みのv0.3.3には含まれません。

## テンプレート

1. キーボードを接続し、Studioのロックを解除します。
2. 左側の **Export template** で、現在の作業中の全レイヤーを `zmk-keymap.json` に保存します。未保存の変更も含まれます。
3. **Import template** でJSONを選び、**Review changes** で差分を確認します。この時点ではキーボードを変更しません。
4. **Apply template** で反映します。一括で **Undo / Redo** でき、キーボードに永続保存するには通常の **Save** を使います。

形式は `format: "zmk-studio-template"`、`version: 1` のJSONです。物理キーの位置・大きさ・回転、レイヤー名、各キーのBehaviorとパラメータ、そのBehaviorのメタデータを収録します。ファームウェア、マクロやBehaviorの実装、Bluetoothペアリング情報などは含みません。

インポートは同じ物理キー配置・同じレイヤー数に対応します。先にStudioでレイアウトとレイヤー数を合わせてください。レイヤーは並び順で対応付け、内部IDが異なる場合もレイヤー参照を変換します。Behaviorは表示名とメタデータが一意に一致するものへ変換します。見つからないBehavior、曖昧な対応、無効なパラメータは拒否します。異なるファームウェア間の互換性を保証する形式ではありません。

ファイルは1 MiB以下、最大32レイヤー、各1024キーです。新しいバージョンの形式は推測して読み込みません。プレビュー後に編集した場合は、再インポートして最新の差分を確認します。途中の失敗では変更を元に戻して読み取り確認します。切断などで復旧を確認できなかった場合は履歴をクリアし、その旨を表示します。再接続して状態を確認してください。

## このCodexアプリから使う

Windows版Studio内の接続を共有するローカルMCPです。CodexはstdioでNodeサーバーを起動し、NodeサーバーはStudio内の認証付きloopbackブリッジへ接続します。USB/BLEをCodexから重複して開きません。外部のHTTP公開URLやOpenAI APIキーは不要です。

Node.js 22.12以上を用意し、このリポジトリで `npm ci` を実行します。MCPサーバーはこのチェックアウトの `mcp/server.mjs` と `node_modules` を使うため、登録後に移動・削除しないでください。現在のWindowsインストーラー自体にはNode実行環境とMCPサーバーの依存パッケージを同梱していません。

PowerShellで一度登録します（パスはチェックアウト先に合わせて変更）：

```powershell
codex mcp add zmk-studio -- node D:\Work\Projects\zmk-studio\mcp\server.mjs
```

登録後はCodexアプリを再起動するか、新しいチャットでMCP接続を読み込み直します。Studioでキーボードを接続・ロック解除し、下部の **Enable Codex MCP** を押します。有効化は起動ごとに必要です。**Disable Codex MCP** で接続を停止できます。停止時は処理中の要求をキャンセルしますが、完了済みの変更や保存は取り消しません。

既定の接続情報ファイルは `%APPDATA%\io.github.mugen-ibi.zmk-studio\mcp-bridge.json` です。Studioに表示されたパスが異なる場合は次のように設定します。

```powershell
codex mcp add zmk-studio --env 'ZMK_STUDIO_BRIDGE_FILE=C:\path\shown-by-studio\mcp-bridge.json' -- node D:\Work\Projects\zmk-studio\mcp\server.mjs
```

ファイルには起動時に生成される認証トークンが含まれるため、共有・Git登録しないでください。トークンの貼り付けは不要です。接続は `127.0.0.1` の一時ポートに限定し、要求は1 MiBまでです。同じWindowsユーザー権限でこのファイルを読めるプロセスは操作できます。インターネット上のChatGPTへ直接公開する用途には対応していません。

## 利用できるツール

| ツール | 用途 |
| --- | --- |
| `get_state` | 接続状態、revision、未保存変更の有無、全レイヤー、物理配置、Behaviorメタデータを取得 |
| `export_template` | テンプレートJSONオブジェクトを取得 |
| `preview_template` | 書き込まずに互換性と差分を確認 |
| `apply_template` | previewのrevisionを指定して適用。未保存、Undo可能 |
| `set_bindings` | get_stateのrevisionを指定してキーをまとめて変更。未保存、Undo可能 |
| `save_changes` | 最新revisionに一致する作業中の配列をキーボードに永続保存 |
| `undo` / `redo` | Studioと共有する編集履歴を操作。手動編集も対象 |

`layerId` はレイヤーの内部ID、`keyPosition` は各レイヤー内の0始まりのキー位置です。表示用の差分は1始まりです。ID・パラメータは必ず現在の `get_state` の情報を使用します。revisionは接続セッションと配列・メタデータを含むため、別の接続や古いプレビューによる上書きを拒否します。手動操作とMCP操作は同じキューで順番に実行されます。

Codexへの依頼例：

> ZMK Studioの現在の配列とBehaviorメタデータを読み取ってください。Baseレイヤーのキー位置0をBに変更し、変更後の配列を確認してください。今回は保存しないでください。

> 現在の配列をテンプレートとしてこの作業フォルダーに書き出してください。

> このテンプレートをプレビューし、互換性がある場合は適用して保存してください。

テンプレートツールはJSONを返し、ファイルシステムへ直接アクセスしません。ファイルの読み書きにはCodex側のファイル操作を使います。エラーやタイムアウト後は `get_state` で状態を再確認し、古い要求をそのまま再送しないでください。

## 検証

`npm test` は実際のMCP SDKのstdioクライアント／サーバープロセス、StudioのReact画面、フレーム化されたProtobufの模擬デバイスを通して全8ツールを検証します。ネイティブ部分を置き換えたこのテストとは別に、`cargo test --manifest-path src-tauri/Cargo.toml --locked` でRustの実loopbackソケットの認証、入力上限、応答、切断時キャンセルを検証します。実機での新機能の動作確認は別途必要です。
