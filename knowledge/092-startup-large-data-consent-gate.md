---
title: 起動前 大容量データ通信確認ダイアログと超軽量エントリ分離（Zero-Preload Data Consent Gate）
status: active
tags:
  - architecture
  - ui
  - streaming
  - testing
trust_signals:
  verified_date: 2026-12-19
  author: antigravity
---

# 起動前 大容量データ通信確認ダイアログと超軽量エントリ分離

## 背景と要件

本アプリは 3D エンジン・Rapier 物理 WASM・Blender 製 GLB 3D モデル群（`apps/web/public/models/` 約 54 MB）・高解像度テクスチャ群（`apps/web/public/textures/` 約 11 MB）・オープンデータ JSON に加え、走行中に外部 CDN から Project PLATEAU 3D Tiles・道路 MVT・国土地理院 航空写真タイル（数十〜数百 MB）をリアルタイム配信する。

従来の `<script type="module" src="/src/main.ts">` ではページを開いた直後に `vendor-rapier`（4.3 MB）・`vendor-three`（728 KB）およびオープンデータ・3D タイル通信が自動開始されてしまい、従量課金・モバイル回線ユーザーに意図せぬ大容量通信が発生するリスクがあった。

## 設計（2 ページ分離 MPA: 超軽量確認ゲート → 本体ページ）

1. **確認専用ページ (`apps/web/index.html` + `apps/web/src/styles/consent.css` + `apps/web/src/entry.ts`)**:
   - `index.html` は OGP / Twitter Card メタタグと `#data-consent-overlay` のみを持つ超軽量ページとし、`#webgl-canvas`・HUD・タイトル画面・`main.css`・`main.ts`（静的・動的 import とも）を完全に切り離した。
   - ユーザー同意前（確認画面表示中・キャンセル待機中）は本体 HTML・CSS・3D エンジン・WASM・GLB・テクスチャ・PLATEAU・GSI タイルへの通信が **0 バイト** に抑えられる。
2. **シミュレーター本体ページ (`apps/web/drive.html` + `apps/web/src/driveEntry.ts`)**:
   - `#data-consent-overlay` を持たず、先頭で `hasDrivePageConsent()` を検証する。
   - 未同意（または `?confirmData=1`）で直接 `drive.html` へアクセスされた場合は、本体モジュール（`main.ts`）を一切ダウンロードせず即座に確認専用ページ（`./?...`）へリダイレクトする。
   - 同意済み（`localStorage` 記憶済み、または確認ページ直後の 1 回限り `sessionStorage` ハンドオフ消費、またはストレージ遮断時フォールバック `?_consent=1`）の場合のみ、ローディング画面を出して `await import("./main")` で起動する。
3. **ルート・クエリ引き継ぎと共有 URL の正規化**:
   - `buildDrivePageUrl()` は `/`・`/antigravity-deep-drive/`・`/boost`・`/boost/assets`・`/asset-manager` の各パスや `area` / `lat` / `lon` / `heading` / `autostart` 等のクエリ、確認画面で切り替えた言語（`lang`）を `drive.html` へ引き継ぐ（無限リダイレクト防止のため `confirmData` / `dataConfirm` は除去）。
   - `buildShareableLocationUrl()` は末尾 `/drive.html` を `/` へ正規化し、共有リンクの受け手が必ず OGP 付き軽量確認ページに最初に着地するようにする。
4. **「次回から省略」と強制再表示**:
   - 「次回からこの確認を省略する（このブラウザに保存）」を ON にして同意した場合のみ `localStorage`（`antigravity_deep_drive_data_consent_v1`）へ保存し、2 回目以降は `index.html` から即座に `drive.html` へ遷移する。`?confirmData=1` でいつでも確認ページを再表示できる。

## 検証結果（Trust Signals）

- **単体テスト**: `apps/web/src/tests/dataConsentGate.test.ts` で言語解決・同意判定・キャンセル/復帰/記憶付き同意フロー・`index.html`/`entry.ts` と `drive.html`/`driveEntry.ts` の物理分離・`buildDrivePageUrl`/`buildConsentGateUrl`・ハンドオフ 1 回消費を保証。`vehicle.test.ts` で共有 URL の `/drive.html` 除去正規化を保証。
- **本番ビルド HTML 確認**: `dist/index.html` に `vendor-rapier` / `vendor-three` / `main` / `main.css` の参照が出力されないことを確認。
- **実機ネットワーク検証（Playwright MCP / `vite preview`）**: 確認ページ表示中は `#webgl-canvas` 不在・本体通信 0 件、未同意 `drive.html` 直アクセス時の確認ページリダイレクト、同意後の `drive.html` 遷移＆指定座標スポーン＆URL座標除去＆共有 URL ルート正規化を確認。
