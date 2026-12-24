# ORBIT SkyWay WebRTC viewer (2026-12-25)

NTT SkyWay SFU/TURN (Free: SFU/TURN 各500GB/月、カード不要) 経由の
PS5ブラウザリレー viewer。シンガポールRender中継を国内SFUへ置き換える本命経路。

## 構成
- `server.mjs` — Node標準ライブラリのみ。SkyWay Auth Token (JWT HS256, version 3)
  をサーバー側で発行。シークレットは環境変数のみ、ブラウザへ出さない。
  - `GET /` viewer / `GET /publisher` テストpublisher
  - `GET /skyway/token?role=viewer|publisher` 短命(1h)トークン＋日付入りroom名
  - `GET /skyway/health` 設定有無のみ返す
- `viewer.html` — SkyWay JS SDK 2.5.2 (CDN) でSFU roomへjoin、映像/音声subscribe、
  入力はDataStream (ordered:false, maxRetransmits:0) で
  既存sender互換JSON `{"events":[{type:"button"|"left_stick"|...}]}` を送信。
  タッチボタン/スティック、キーボード、物理ゲームパッド対応。
  blur/非表示/pagehideでneutral送信（ゴースト防止）。
- `publisher.html` — PS5 publisher完成前の実測用。テスト映像(時刻入り1280x720/60)か
  画面共有をSFUへpublishし、viewer入力をログ表示。国内着地・遅延を先に測る。
- room名は `orbit-ps5-YYYYMMDD` (JST)。Room有効期限7日対策で毎日新規。

## デプロイ (Render Free)
1. SkyWay Consoleでアプリケーション作成 → アプリケーションID / シークレットキー取得
2. このフォルダをGitHub repoへ追加し、Render Web Service (Root Directory=skyway,
   Build=`true`, Start=`node server.mjs`) を作成。または既存orbit-relayへ統合。
3. Render環境変数に `SKYWAY_APP_ID` / `SKYWAY_SECRET_KEY` を設定（チャット・repo禁止）
4. `https://<service>/skyway/health` で `configured:true` を確認
5. PCで `/publisher` → テスト映像配信、スマホで `/` を開き映像・入力・遅延を確認

## PS5 publisherブリッジ (bridge.mjs, 2026-12-25実装)
- PS5 senderの接続先をこのサービスへ切り替えるだけでよい:
  `relay_host=orbit-skyway.onrender.com` (port 443, ws, 同じagent token)。
  ingestは既存と同一 `/relay/ingest/ws` + X-Agent-Token (SHA-256照合)。
- 映像: H.264 Annex B AUをwerift H264PacketizerでRTP化しパススルーpublish
  (再エンコードなし)。SPS/PPSキャッシュでIDR補完、PLI/FIR受信で
  senderへrequest_keyframe、keyframe待ち中は非keyframe破棄。
- 音声: IMA-ADPCM 20msブロック→PCM→Opus 128kbps (opusscript) publish。
- 入力: viewer DataStream {events:[...]} をsenderへ転送。owner=物理優先、
  ブラウザ初回入力でclaim、3秒idleで解放、viewer離脱でneutral。
- viewerのroomはブリッジ参加中roomに追従 (日付跨ぎ対策)。
- **注意**: ブリッジ設置場所がRender Singaporeのため、PS5→Singapore ingest
  の往復は残る (映像はSingapore→SkyWay SFU国内→viewer)。国内ブリッジ
  ホストまたはPS5 ELF内publisherが本命の次段。SFUのジッタ/ペーシングで
  紙芝居化が改善するかは実機未検証。
- Render Build Commandは `npm ci` 必須 (旧 `true` では依存が入らない)。
- 実機遅延・国内着地・H.264プロファイル適合は未検証。まずpublisher.htmlで実測する。
- SFU通信量は入出力合計。720p/15Mbps視聴1人で約13.5GB/h → Free 500GBで月約37時間。

## テスト
`npm test` — トークン署名/scope/secret非露出、health/token/viewer/publisher配信を確認。
