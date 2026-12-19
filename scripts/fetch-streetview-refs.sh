#!/bin/bash
set -euo pipefail

KEYCHAIN_SERVICE="antigravity-deep-drive-google-maps-api-key"
KEYCHAIN_ACCOUNT="${USER}"

save_api_key_to_keychain() {
    local op_item="${1:-${GOOGLE_MAPS_OP_ITEM:-}}"
    local op_vault="${2:-${GOOGLE_MAPS_OP_VAULT:-}}"
    local op_account="${3:-${GOOGLE_MAPS_OP_ACCOUNT:-}}"
    local api_key=""

    if [[ -n "$op_item" ]]; then
        local -a op_args=("item" "get" "$op_item" "--reveal" "--format" "json")
        if [[ -n "$op_vault" ]]; then
            op_args+=("--vault" "$op_vault")
        fi
        if [[ -n "$op_account" ]]; then
            op_args+=("--account" "$op_account")
        fi

        echo "1Password から Google Maps API キーを取得し、macOS Keychain へ保存します..." >&2
        api_key="$(
            op "${op_args[@]}" \
                | jq -r '
                    .fields[]
                    | select((.value // "") != "")
                    | select(.type == "CONCEALED" or (.label | test("key|token|credential|secret|password"; "i")))
                    | .value
                ' \
                | head -n 1
        )"
    else
        read -r -s -p "Google Maps API Key: " api_key
        echo "" >&2
    fi

    if [[ -z "$api_key" ]]; then
        echo "エラー: API キーを取得できませんでした。" >&2
        exit 1
    fi

    security add-generic-password \
        -U \
        -s "$KEYCHAIN_SERVICE" \
        -a "$KEYCHAIN_ACCOUNT" \
        -w "$api_key"

    echo "macOS Keychain (${KEYCHAIN_SERVICE}) への保存が完了しました。" >&2
}

load_api_key_from_keychain() {
    local api_key
    if ! api_key="$(security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w 2>/dev/null)" || [[ -z "$api_key" ]]; then
        echo "エラー: Keychain (${KEYCHAIN_SERVICE}) に API キーが保存されていません。" >&2
        echo "先に \`just save-maps-key <item> <vault> <account>\` を実行してください。" >&2
        exit 1
    fi
    printf '%s' "$api_key"
}

fetch_streetview_point() {
    local out_dir="$1"
    local name="$2"
    local lat="$3"
    local lon="$4"
    local heading="$5"
    local api_key="$6"
    local pitch="${7:-0}"
    local fov="${8:-75}"
    local out_path="${out_dir}/${name}.jpg"
    local meta_path="${out_dir}/${name}.meta.json"

    curl -fsS \
        --get \
        --data-urlencode "location=${lat},${lon}" \
        --data-urlencode "source=outdoor" \
        --data-urlencode "key=${api_key}" \
        "https://maps.googleapis.com/maps/api/streetview/metadata" \
        -o "$meta_path"

    curl -fsS \
        --get \
        --data-urlencode "size=1280x720" \
        --data-urlencode "location=${lat},${lon}" \
        --data-urlencode "heading=${heading}" \
        --data-urlencode "pitch=${pitch}" \
        --data-urlencode "fov=${fov}" \
        --data-urlencode "source=outdoor" \
        --data-urlencode "key=${api_key}" \
        "https://maps.googleapis.com/maps/api/streetview" \
        -o "$out_path"

    echo "保存完了: ${out_path}"
}

fetch_enoshima_refs() {
    local out_dir="${1:-.cache/streetview/enoshima}"
    mkdir -p "$out_dir"

    local api_key
    api_key="$(load_api_key_from_keychain)"

    # 1. 日坂上部（クラシックな踏切・海・江ノ島構図）
    fetch_streetview_point "$out_dir" "01_nissaka_upper_classic" "35.30692" "139.50212" "195" "$api_key" "-4" "75"
    # 2. 日坂中腹（踏切アプローチ）
    fetch_streetview_point "$out_dir" "02_nissaka_mid_slope" "35.30678" "139.50210" "185" "$api_key" "-3" "75"
    # 3. 鎌倉高校前1号踏切至近（南向き・相模湾）
    fetch_streetview_point "$out_dir" "03_crossing_closeup_south" "35.30665" "139.50208" "180" "$api_key" "0" "75"
    # 4. 踏切西向き（江ノ島方向）
    fetch_streetview_point "$out_dir" "04_crossing_wsw_enoshima" "35.30662" "139.50206" "245" "$api_key" "0" "75"
    # 5. 踏切東向き（七里ヶ浜方向）
    fetch_streetview_point "$out_dir" "05_crossing_east_shichirigahama" "35.30661" "139.50212" "95" "$api_key" "0" "75"
    # 6. 国道134号から江ノ島方向
    fetch_streetview_point "$out_dir" "06_r134_enoshima_view" "35.30648" "139.50208" "250" "$api_key" "0" "75"
    # 7. 国道134号から踏切・日坂見返し
    fetch_streetview_point "$out_dir" "07_r134_lookback_crossing" "35.30646" "139.50200" "15" "$api_key" "3" "75"
    # 8. 鎌倉高校前駅ホーム側から海・江ノ島
    fetch_streetview_point "$out_dir" "08_station_platform_sea" "35.30672" "139.50055" "225" "$api_key" "0" "75"
    # 9. 江ノ島弁天橋北詰から江ノ島
    fetch_streetview_point "$out_dir" "09_enoshima_benten_bridge" "35.30650" "139.48320" "195" "$api_key" "2" "75"

    echo "全 9 地点の江ノ島・鎌倉高校前 Street View 画像取得が完了しました: ${out_dir}"
}

fetch_enoshima_island_refs() {
    local out_dir="${1:-.cache/streetview/enoshima}"
    mkdir -p "$out_dir"

    local api_key
    api_key="$(load_api_key_from_keychain)"

    # 10. 片瀬江ノ島駅（竜宮造り駅舎）
    fetch_streetview_point "$out_dir" "10_katase_enoshima_station" "35.30910" "139.48320" "335" "$api_key" "2" "75"
    # 11. すばな通り（片瀬海岸商店街）
    fetch_streetview_point "$out_dir" "11_subana_dori" "35.30965" "139.48540" "205" "$api_key" "0" "75"
    # 12. 江の島弁天橋アプローチ
    fetch_streetview_point "$out_dir" "12_benten_bridge_approach" "35.30550" "139.48230" "195" "$api_key" "1" "75"
    # 13. 青銅の鳥居・弁財天仲見世通り
    fetch_streetview_point "$out_dir" "13_bronze_torii_nakamise" "35.30165" "139.48120" "215" "$api_key" "3" "75"
    # 14. 瑞心門・朱色鳥居
    fetch_streetview_point "$out_dir" "14_zuishinmon_vermilion_torii" "35.30055" "139.48015" "225" "$api_key" "8" "75"
    # 15. 江の島シーキャンドル・サムエル・コッキング苑
    fetch_streetview_point "$out_dir" "15_seacandle_garden" "35.29980" "139.47890" "260" "$api_key" "10" "75"
    # 16. 稚児ヶ淵（岩礁海岸）
    fetch_streetview_point "$out_dir" "16_chigogafuchi_cliff" "35.29810" "139.47480" "230" "$api_key" "-2" "75"
    # 17. 湘南港ヨットハーバー遊歩道
    fetch_streetview_point "$out_dir" "17_yacht_harbor_promenade" "35.29970" "139.48480" "140" "$api_key" "0" "75"

    echo "全 8 地点の江ノ島島内・片瀬エリア Street View 画像取得が完了しました: ${out_dir}"
}

fetch_enoshima_p3_refs() {
    local out_dir="${1:-.cache/streetview/enoshima}"
    mkdir -p "$out_dir"

    local api_key
    api_key="$(load_api_key_from_keychain)"

    # 10ext. 片瀬江ノ島駅 竜宮造り外観（屋外広場側から駅舎正面）
    fetch_streetview_point "$out_dir" "10_katase_enoshima_station_ext" "35.30868" "139.48358" "352" "$api_key" "5" "80"
    # 18. 青銅の鳥居・仲見世入口外観（同パノラマは方位オフセットのため heading=25 が鳥居正面）
    fetch_streetview_point "$out_dir" "18_bronze_torii_exterior" "35.30210" "139.48118" "25" "$api_key" "6" "80"
    # 19. 瑞心門・階段見上げ外観
    fetch_streetview_point "$out_dir" "19_zuishinmon_exterior" "35.30042" "139.48005" "215" "$api_key" "10" "75"

    echo "全 3 地点の Phase 3 屋外リファレンス Street View 画像取得が完了しました: ${out_dir}"
}

main() {
    local command="${1:-fetch}"
    shift || true

    if [[ "$command" == "save-key" ]]; then
        save_api_key_to_keychain "${1:-}" "${2:-}" "${3:-}"
        return 0
    fi

    if [[ "$command" == "fetch-enoshima" ]]; then
        fetch_enoshima_refs "${1:-.cache/streetview/enoshima}"
        return 0
    fi

    if [[ "$command" == "fetch-enoshima-island" ]]; then
        fetch_enoshima_island_refs "${1:-.cache/streetview/enoshima}"
        return 0
    fi

    if [[ "$command" == "fetch-enoshima-p3" ]]; then
        fetch_enoshima_p3_refs "${1:-.cache/streetview/enoshima}"
        return 0
    fi

    local out_dir="${1:-.cache/streetview}"
    mkdir -p "$out_dir"

    local api_key
    api_key="$(load_api_key_from_keychain)"

    # 1. 東京駅丸の内・行幸通り（西向き・皇居方向）
    fetch_streetview_point "$out_dir" "01_marunouchi_gyoko" "35.68158" "139.76525" "285" "$api_key"
    # 2. 内堀通り（皇居前・北向き）
    fetch_streetview_point "$out_dir" "02_uchibori_dori" "35.68010" "139.75950" "15" "$api_key"
    # 3. 渋谷スクランブル交差点（ハチ公前→109方向）
    fetch_streetview_point "$out_dir" "03_shibuya_scramble" "35.65948" "139.70055" "285" "$api_key"
    # 4. 渋谷ストリーム前（明治通り・北北西向き）
    fetch_streetview_point "$out_dir" "04_shibuya_stream" "35.65722" "139.70319" "340" "$api_key"
    # 5. 道玄坂（109前→道玄坂上）
    fetch_streetview_point "$out_dir" "05_dogenzaka" "35.65938" "139.69870" "255" "$api_key"
    # 6. 宮益坂下（渋谷駅東口→宮益坂上）
    fetch_streetview_point "$out_dir" "06_miyamasuzaka" "35.66010" "139.70240" "65" "$api_key"

    echo "全 6 地点の Street View 画像取得が完了しました: ${out_dir}"
}

main "$@"
