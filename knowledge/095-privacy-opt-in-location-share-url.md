---
title: 緯度経度プライバシー保護（走行中 URL 自動同期廃止と明示的共有URL生成）
status: active
tags:
  - architecture
  - ui
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity
---

# 緯度経度プライバシー保護（走行中 URL 自動同期廃止と明示的共有URL生成）

## 背景と課題

本アプリは実機 GPS（`navigator.geolocation`）を使用していないが、ユーザーが仮想空間内で自宅や職場などの座標周辺へ移動した際、以下の経路から精密な緯度経度（`lat` / `lon`）が意図せず露出する恐れがあった。

1. **走行中の `history.replaceState` 自動書き込み**: `syncBrowserUrlWithGps()` が 400ms / 0.5m / 3° ごとに `?area=...&lat=...&lon=...&heading=...` をアドレスバーおよびブラウザ履歴へ常時書き込んでおり、画面共有・スクリーンショット・閲覧履歴から移動軌跡が露出し得た。
2. **コピー時の URL 書き換え・ログ記録**: `handleCopyGps()` がコピー操作時に `replaceState` を実行し、さらに構造化ログ `coord.copied` へ精密な `lat` / `lon` を出力していた。

## 設計・実装内容

1. **走行中 URL 自動同期の完全廃止（`apps/web/src/main.ts`）**:
   - `syncBrowserUrlWithGps` および関連の差分状態変数（`lastUrlSyncTimeMs` 等）を削除し、`updateGpsDisplays()` は画面上のテレメトリ更新のみを行うように変更した（`teleportVehicleToLocal()` からも不要な `forceUrlSync` を除去）。
   - 既存のディープリンク読み込み（`?area=...&lat=...&lon=...&heading=...`）および `popstate` 遷移は引き続き維持。
2. **明示的共有時のみ座標付きURLを生成（`buildShareableLocationUrl`）**:
   - `buildUrlWithGpsCoordinates()` が既存の `x` / `z` に加えて `drive` / `viewpoint` クエリも除去するよう整理し、完全な絶対 URL を返す `buildShareableLocationUrl()` を新設した。
   - `handleCopyGps()` はアドレスバー・ブラウザ履歴を変更せず、クリック時のみ `shareUrl` をクリップボードへコピーする。
   - 構造化ログはイベント名を `share_url.copied` に改め、精密な `lat` / `lon` を出力せず `{ area, headingDeg, road }` のみを記録する。
3. **共有 URL 開封直後のアドレスバー座標除去（`stripLocationCoordsFromUrl`）**:
   - `?lat=...&lon=...` 付きの共有 URL で開いた際も、初期座標復元（および `popstate` テレポート）の直後に `history.replaceState` で `lat` / `lon` / `lng` / `x` / `z` / `heading` を除去し、アドレスバーに緯度経度を残さない。
4. **3言語 UI ラベル同期・ヘッダー／モバイル共有ボタン追加（`i18n.ts` / `index.html` / `GpsStatusBar.tsx`）**:
   - デスクトップヘッダー（`#share-location-btn`）およびモバイルクイックバー（`#quick-share-btn`）に「🔗 共有 / 🔗 Share / 🔗 分享」ボタンを追加し、既存の `#gps-copy-btn`（「共有URLコピー / Copy Share URL / 复制分享链接」）および React HUD の `onCopyGps` と共通の共有確認フローへ接続した（完了表示・tooltip も 3 言語 i18n 化、`GpsStatusBar.tsx` は `Share URL` へ統一）。
5. **共有URLコピー前のプライバシー警告確認モーダル（`#share-location-modal`）**:
   - 共有ボタンを押しても即座にコピーせず、まず 3 言語対応の確認モーダルを開き、共有URLに含まれる緯度・経度（約1m精度）と向きへの注意文、および実際にコピーされるURLのプレビュー（`#share-modal-preview-url`）を表示する。
   - **毎回確認する設計**: 起動時の通信量同意とは異なり、位置共有は都度プライバシー境界を越える操作のため「次回から省略」チェックボックスは設けない。
   - **誤確定防止と入力ブロック**: 運転中の `Space`（ハンドブレーキ） / `Enter` 誤押下で即コピー確定されないよう、初期フォーカスはキャンセルボタン（`#share-modal-cancel-btn`）へ置く。モーダル表示中は `InputManager.isModalDialogOpen()` が `#share-location-modal:not(.is-hidden)` を検知して運転・歩行・ショートカット入力をブロックし、`Escape` または背景クリックでコピーせず閉じられる。
   - 明示的に `#share-modal-confirm-btn`（「注意を理解してURLをコピー」）を押した場合のみ `navigator.clipboard.writeText()` と `share_url.copied` ログ記録を実行する（`lat` / `lon` は引き続きログへ出さず、アドレスバーも書き換えない）。

## 検証結果（Trust Signals）

- **単体テスト**:
  - `vehicle.test.ts`: `buildUrlWithGpsCoordinates` の `drive` / `viewpoint` 除去、`buildShareableLocationUrl` の絶対 URL 生成＋`parseUrlLocationQuery` 往復復元、`stripLocationCoordsFromUrl` の `lat`/`lon`/`lng`/`x`/`z`/`heading` 除去、`main.ts` ソース内に `syncBrowserUrlWithGps` が残存しないこと、`openShareLocationModal` / `confirmCopyShareLocationUrl` 経由でコピーされること、`inputManager.ts` が `#share-location-modal:not(.is-hidden)` をブロック対象に含むことを検証。
  - `i18n.test.ts`: 3 言語すべてで `gpsCopyShareUrlBtn` / `gpsCopyShareUrlTitle` / `gpsCopyShareUrlDone` / `shareLocationBtn` / `shareLocationCopiedBtn` および `shareModal*` 7 キーが非空であり、`index.html` に `id="gps-copy-btn"`・`id="share-location-btn"`・`id="quick-share-btn"`・`id="share-location-modal"`・`id="share-modal-preview-url"`・`id="share-modal-confirm-btn"`・`id="share-modal-cancel-btn"` が存在することを検証。
- **Why not 画面表示の非表示化や `#hash` 移行を今回同時に行わなかったか**: ユーザー方針として「走行中の URL 自動同期 (?lat=&lon=) を停止し、明示的な共有操作時のみ座標付き URL をコピー・生成する」を選択したため、変更範囲を最小限に抑え、既存 URL 読み込み互換と画面 UI の使い勝手を維持した。
