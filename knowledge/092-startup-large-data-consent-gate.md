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

## 設計（2 段階ブートストラップ）

1. **超軽量エントリポイント (`apps/web/src/entry.ts`) とゼロ外部依存ゲート (`apps/web/src/core/dataConsentGate.ts`)**:
   - `index.html` のエントリスクリプトを `/src/entry.ts` へ変更し、Three.js・Rapier・React・Zod・大規模 i18n 辞書を一切 static import しない軽量バンドルに分離した。
   - ユーザー同意前（確認ダイアログ表示中・キャンセル待機中）は `import("./main")` を実行しないため、3D エンジン・WASM・GLB・テクスチャ・PLATEAU・GSI タイルへの通信は **0 バイト** に抑えられる。
2. **起動前確認ダイアログ (`#data-consent-overlay`)**:
   - 初回起動時は `?area=enoshima&autostart=1` のような共有 URL でも必ず確認ダイアログを表示し、初回読み込み目安（約 30〜70 MB）・走行中リアルタイム配信目安（数十〜数百 MB）・Wi-Fi 推奨を日本語 / English / 中文の 3 言語で明示する。
   - 「次回からこの確認を省略する（このブラウザに保存）」チェックボックスをユーザーが明示的に ON にして同意した場合のみ `localStorage`（`antigravity_deep_drive_data_consent_v1`）へ保存する。`?confirmData=1` で強制再表示も可能。
   - 「キャンセル（通信しない）」選択時は 1 バイトも追加通信せずに待機画面を表示し、「確認画面に戻る」からいつでも再開できる。
   - 同意後に初めて `const { bootstrapApp } = await import("./main")` を動的ロードし、確認ダイアログで選択した言語を `initialLocaleOverride` として本体へ引き継ぐ。

## 検証結果（Trust Signals）

- **単体テスト**: `apps/web/src/tests/dataConsentGate.test.ts` で言語解決・同意状態判定・キャンセル/復帰/記憶付き同意フロー・`entry.ts` / `dataConsentGate.ts` のゼロ重量依存インポートを機械的に保証。
- **本番ビルド HTML 確認**: `dist/index.html` に `vendor-rapier` / `vendor-three` / `main` の `<link rel="modulepreload">` が出力されないことを確認。
- **実機ネットワーク検証（Playwright MCP）**: 確認ダイアログ表示中のネットワークリクエストが HTML + CSS + 軽量 `entry` JS のみ（GLB・JSON・WASM・PLATEAU・GSI すべて 0 件）であり、同意ボタン押下後に初めて 3D ロードと江の島ドライブが正常起動することを実測確認。
