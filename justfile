# 利用可能なレシピ一覧を表示する
default:
    @just --list

# 依存関係をインストールしGitフックをセットアップする
install-deps:
    pnpm install
    lefthook install

# 開発サーバーを起動する
start-dev:
    pnpm --filter web dev

# 本番ビルド成果物をプレビューする
preview-app:
    pnpm --filter web preview

# 全パッケージをビルドする
build-app:
    pnpm -r build

# 全パッケージの型検査を実行する
check-types:
    pnpm -r typecheck

# 全パッケージのリントを実行する
lint-code:
    pnpm -r lint
    ruff check blender/scripts/ apps/web/scripts/generate_og_image.py
    ruff format --check blender/scripts/ apps/web/scripts/generate_og_image.py

# 全パッケージのコードを自動整形する
format-code:
    pnpm -r format
    ruff format blender/scripts/ apps/web/scripts/generate_og_image.py

# 全パッケージのテストを実行する
run-tests:
    pnpm -r test

# GitHub Pages向けにベースパスを設定してビルドする
build-pages:
    BASE_URL=/antigravity-deep-drive/ pnpm --filter web build

# GitHub Actionsワークフローの構文とSHA pinを検証する
check-actions:
    actionlint
    pinact run --check

# GitHub ActionsワークフローのアクションをコミットSHAでpinする
pin-actions:
    pinact run
    pinact run --verify

# knowledge/配下のOKFドキュメントとタグ・リンク整合性を検証する
check-knowledge:
    node scripts/lint-knowledge.mjs

# 型検査・リント・テスト・ビルドを一括実行して品質を検証する
verify-all:
    just check-actions
    just check-knowledge
    just check-types
    just lint-code
    just run-tests
    just build-app

# 3DモデルアセットをBlenderでプロシージャル生成してGLB形式でエクスポートする
model-assets:
    uv run --script blender/scripts/generate_vehicle_model.py
    uv run --script blender/scripts/generate_npc_vehicles.py
    uv run --script blender/scripts/generate_rail_vehicles.py
    uv run --script blender/scripts/generate_tokyo_station.py
    uv run --script blender/scripts/generate_shibuya_stream.py
    uv run --script blender/scripts/generate_street_tree.py
    uv run --script blender/scripts/generate_guardrail.py

# 全車両モデル（自車・NPC 4車種・都市鉄道 3車種）をBlenderで生成してGLB出力する
generate-vehicles:
    uv run --script blender/scripts/generate_vehicle_model.py
    uv run --script blender/scripts/generate_npc_vehicles.py
    uv run --script blender/scripts/generate_rail_vehicles.py

# 行幸通りイチョウ街路樹3DモデルをBlenderでプロシージャル生成してGLB形式でエクスポートする
generate-tree:
    uv run --script blender/scripts/generate_street_tree.py

# 3DテクスチャPBRマテリアルをBlenderで生成する
generate-textures:
    uv run --script blender/scripts/generate_3d_pbr_textures.py

# Project PLATEAU 全5追加地区（東京駅・新宿・お台場・スカイツリー・三軒茶屋）400m分割GLBをBlenderで生成する
generate-plateau-all:
    uv run --script blender/scripts/generate_plateau_districts.py

# 東京の多樹種街路樹（ケヤキ・サクラ）および日本都市プロップ群をBlenderで生成する
generate-urban-assets:
    uv run --script blender/scripts/generate_urban_assets.py

# PLATEAU 2025・GSI DEM1A/空中写真・東京都街路樹・OSMオープンデータを一括取得する
fetch-urban-data:
    uv run --script scripts/fetch_urban_open_data.py

# Blender公式MCPサーバーをバックグラウンドソケット待受モードで起動する
start-blender-mcp:
    /Applications/Blender.app/Contents/MacOS/Blender --background --online-mode --command blender_mcp --port 9876

# ビルド成果物とキャッシュを削除する
clean-cache:
    rm -rf apps/web/dist .turbo .cache

# 東京都PLATEAUおよび国土地理院のオープンデータを取得して都市データバンドルを生成する
fetch-open-data:
    pnpm --filter web run fetch-open-data

# 1Passwordまたは標準入力からGoogle Maps APIキーをmacOS Keychainへ保存する
save-maps-key op_item="" op_vault="" op_account="":
    bash scripts/fetch-streetview-refs.sh save-key "{{ op_item }}" "{{ op_vault }}" "{{ op_account }}"

# macOS KeychainのGoogle Maps APIキーを使って主要6地点の実写Street View画像を取得する
fetch-streetview out_dir=".cache/streetview":
    bash scripts/fetch-streetview-refs.sh fetch "{{ out_dir }}"

# GitHub Pagesデプロイワークフローを起動する
deploy-pages:
    gh workflow run deploy.yml
