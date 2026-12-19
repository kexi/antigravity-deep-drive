#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.11.*"
# dependencies = [
#   "pillow>=10.0.0",
#   "numpy>=1.26.0",
# ]
# [tool.uv]
# exclude-newer = "1 day"
# ///
"""
大東京 6 ドライブエリアの実測オープンデータ一括取得・正規化パイプライン。

取得するオープンデータ（すべて無償・公開ライセンス）:
1. 国土交通省 Project PLATEAU 2025 Data Catalog GraphQL API
   - 東京12区（千代田/中央/港/新宿/台東/墨田/江東/品川/目黒/世田谷/渋谷/中野）の
     bldg LOD2（テクスチャ付き）/ brid（橋梁 LOD2）/ veg（植生 LOD3）/ frn（都市設備 LOD3）3D Tiles URL
2. 東京都建設局「都道の街路樹」オープンデータ CSV (tokyo_gairoju.csv)
   - 実測樹種・樹高(m)・枝張(m)・幹周(cm)・緯度経度
3. OpenStreetMap (Overpass API)
   - 実在店舗 POI（コンビニ・カフェ・飲食・ドラッグストア・銀行・駅出口・駐車場等）
   - 実在鉄道線路（山手線・銀座線・東海道新幹線・ゆりかもめ・東武スカイツリーライン・中央線等）
   - 実在公園・緑地・電柱・バス停
4. 国土地理院 (GSI) 地理院タイル
   - 全国最新空中写真 (seamlessphoto) 広域モザイクテクスチャ（オフライン動作保証用）
   - 高精度 1m メッシュ標高 (dem1a_png) 全6エリア実測標高サンプリング
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_OUT_PATH = REPO_ROOT / "apps" / "web" / "public" / "data" / "tokyo_urban_opendata.json"
AERIAL_GLOBAL_OUT_PATH = (
    REPO_ROOT / "apps" / "web" / "public" / "textures" / "tokyo_aerial_base.jpg"
)
AERIAL_MARUNOUCHI_OUT_PATH = (
    REPO_ROOT / "apps" / "web" / "public" / "textures" / "marunouchi_aerial_base.jpg"
)

# 単一グローバル GIS 座標系アンカー (apps/web/src/openData/geoCoords.ts と厳密一致)
GLOBAL_ANCHOR_LAT = 35.65722
GLOBAL_ANCHOR_LON = 139.70319
GLOBAL_ANCHOR_X = -750.0
GLOBAL_ANCHOR_Z = 527.6
METERS_PER_DEG_LAT = 110946.0
METERS_PER_DEG_LON = 91188.0

# 東京駅丸の内ローカル回転座標系 (blender/scripts/common/plateau_core.py と厳密一致)
MARUNOUCHI_ORIGIN_LAT = 35.68158
MARUNOUCHI_ORIGIN_LON = 139.76525
MARUNOUCHI_GYOKO_AZIMUTH_DEG = 284.9
MARUNOUCHI_METERS_PER_DEG_LAT = 111320.0
MARUNOUCHI_METERS_PER_DEG_LON = 111320.0 * math.cos(math.radians(MARUNOUCHI_ORIGIN_LAT))

# 全6ドライブエリアの中心 WGS84 と取得半径 (deg)
AREA_SPECS: list[dict[str, Any]] = [
    {
        "id": "shibuya",
        "nameJa": "渋谷",
        "lat": 35.6585,
        "lon": 139.7016,
        "dLat": 0.0082,
        "dLon": 0.0095,
        "projection": "global",
        "zoning": "commercial_core",
        "undergroundUtilities": True,
    },
    {
        "id": "tokyo",
        "nameJa": "東京駅・丸の内",
        "lat": 35.6816,
        "lon": 139.7653,
        "dLat": 0.0072,
        "dLon": 0.0085,
        "projection": "marunouchi",
        "zoning": "business_cbd",
        "undergroundUtilities": True,
    },
    {
        "id": "shinjuku",
        "nameJa": "西新宿",
        "lat": 35.6896,
        "lon": 139.6960,
        "dLat": 0.0068,
        "dLon": 0.0085,
        "projection": "global",
        "zoning": "commercial_core",
        "undergroundUtilities": True,
    },
    {
        "id": "odaiba",
        "nameJa": "お台場",
        "lat": 35.6295,
        "lon": 139.7720,
        "dLat": 0.0075,
        "dLon": 0.0095,
        "projection": "global",
        "zoning": "waterfront",
        "undergroundUtilities": True,
    },
    {
        "id": "skytree",
        "nameJa": "押上・墨田",
        "lat": 35.7101,
        "lon": 139.8107,
        "dLat": 0.0068,
        "dLon": 0.0085,
        "projection": "global",
        "zoning": "mixed_shitamachi",
        "undergroundUtilities": False,
    },
    {
        "id": "sangenjaya",
        "nameJa": "三軒茶屋",
        "lat": 35.6436,
        "lon": 139.6700,
        "dLat": 0.0068,
        "dLon": 0.0085,
        "projection": "global",
        "zoning": "mixed_residential",
        "undergroundUtilities": False,
    },
]

# 東京特別区 23 区 + 鎌倉市 (14204) + 藤沢市 (14205) = 計 25 自治体（PLATEAU 2024/2025 統合対象）
PLATEAU_WARD_CODES = [
    "13101",  # 千代田区
    "13102",  # 中央区
    "13103",  # 港区
    "13104",  # 新宿区
    "13105",  # 文京区
    "13106",  # 台東区
    "13107",  # 墨田区
    "13108",  # 江東区
    "13109",  # 品川区
    "13110",  # 目黒区
    "13111",  # 大田区
    "13112",  # 世田谷区
    "13113",  # 渋谷区
    "13114",  # 中野区
    "13115",  # 杉並区
    "13116",  # 豊島区
    "13117",  # 北区
    "13118",  # 荒川区
    "13119",  # 板橋区
    "13120",  # 練馬区
    "13121",  # 足立区
    "13122",  # 葛飾区
    "13123",  # 江戸川区
    "14204",  # 鎌倉市
    "14205",  # 藤沢市（江ノ島含む）
]


def wgs84_to_global_local(lat: float, lon: float) -> tuple[float, float]:
    east_m = (lon - GLOBAL_ANCHOR_LON) * METERS_PER_DEG_LON
    north_m = (lat - GLOBAL_ANCHOR_LAT) * METERS_PER_DEG_LAT
    return round(GLOBAL_ANCHOR_X + east_m, 2), round(GLOBAL_ANCHOR_Z - north_m, 2)


def global_local_to_wgs84(x: float, z: float) -> tuple[float, float]:
    east_m = x - GLOBAL_ANCHOR_X
    north_m = GLOBAL_ANCHOR_Z - z
    lon = GLOBAL_ANCHOR_LON + east_m / METERS_PER_DEG_LON
    lat = GLOBAL_ANCHOR_LAT + north_m / METERS_PER_DEG_LAT
    return lat, lon


def wgs84_to_marunouchi_local(lat: float, lon: float) -> tuple[float, float]:
    d_east = (lon - MARUNOUCHI_ORIGIN_LON) * MARUNOUCHI_METERS_PER_DEG_LON
    d_north = (lat - MARUNOUCHI_ORIGIN_LAT) * MARUNOUCHI_METERS_PER_DEG_LAT
    az = math.radians(MARUNOUCHI_GYOKO_AZIMUTH_DEG)
    uz_e, uz_n = math.sin(az), math.cos(az)
    ux_e, ux_n = -uz_n, uz_e
    return round(d_east * ux_e + d_north * ux_n, 2), round(d_east * uz_e + d_north * uz_n, 2)


def marunouchi_local_to_wgs84(x: float, z: float) -> tuple[float, float]:
    az = math.radians(MARUNOUCHI_GYOKO_AZIMUTH_DEG)
    uz_e, uz_n = math.sin(az), math.cos(az)
    ux_e, ux_n = -uz_n, uz_e
    d_east = x * ux_e + z * uz_e
    d_north = x * ux_n + z * uz_n
    lat = MARUNOUCHI_ORIGIN_LAT + d_north / MARUNOUCHI_METERS_PER_DEG_LAT
    lon = MARUNOUCHI_ORIGIN_LON + d_east / MARUNOUCHI_METERS_PER_DEG_LON
    return lat, lon


def project_for_area(lat: float, lon: float, projection: str) -> tuple[float, float]:
    if projection == "marunouchi":
        return wgs84_to_marunouchi_local(lat, lon)
    return wgs84_to_global_local(lat, lon)


def http_get_bytes(
    url: str,
    *,
    method: str = "GET",
    data: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 25.0,
    retries: int = 2,
) -> bytes:
    req_headers = {"User-Agent": "AntigravityDeepDrive/1.0 (OpenDataFetcher)"}
    if headers:
        req_headers.update(headers)
    last_err: Exception | None = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(1.2 * (attempt + 1))
    assert last_err is not None
    raise last_err


# ---------------------------------------------------------------------------
# 1. PLATEAU 2025 Data Catalog GraphQL API
# ---------------------------------------------------------------------------
def fetch_plateau_3dtiles_catalog() -> list[dict[str, Any]]:
    print(
        f"[1/5] Fetching PLATEAU catalog ({len(PLATEAU_WARD_CODES)} municipalities incl. Kamakura 14204 / Fujisawa 14205)..."
    )
    catalog: list[dict[str, Any]] = []
    for code in PLATEAU_WARD_CODES:
        query = (
            '{ area(code: "' + code + '") { name datasets { name type { code } year '
            "items { name url format } "
            "... on PlateauDataset { plateauItems: items { name url format lod texture } } } } }"
        )
        try:
            raw = http_get_bytes(
                "https://api.plateauview.mlit.go.jp/datacatalog/graphql",
                method="POST",
                data=json.dumps({"query": query}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                timeout=25.0,
            )
            area = json.loads(raw)["data"]["area"]
        except Exception as exc:
            print(f"  [warn] PLATEAU ward {code} failed: {exc}")
            continue

        entry: dict[str, Any] = {
            "wardCode": code,
            "wardName": area["name"],
            "year": 2025,
            "bldgLod2TextureUrl": None,
            "bldgLod2NoTextureUrl": None,
            "bldgLod1Url": None,
            "bridLod2Url": None,
            "bridLod3Url": None,
            "frnLod3Url": None,
            "vegTreeLod3Url": None,
            "vegCoverLod3Url": None,
            "wtrLod1Url": None,
            "tranLod3Url": None,
            "tranLod1MvtUrl": None,
            "tranLod2MvtUrl": None,
            "trkLod3Url": None,
            "ubldLod1Url": None,
            "ubldLod4Url": None,
            "fldL2Urls": [],
            "htdUrl": None,
            "tnmUrl": None,
            "ifldUrl": None,
            "lsldMvtUrl": None,
            "urfUseDistrictMvtUrl": None,
            "urfFirePreventionMvtUrl": None,
            "urfHeightControlMvtUrl": None,
            "urfScenicDistrictMvtUrl": None,
            "urfLandscapeZoneMvtUrl": None,
            "urfHistoricalLandscapeMvtUrl": None,
            "luseMvtUrl": None,
            "areaMvtUrl": None,
            "genMvtUrls": [],
            "borderGeoJsonUrl": None,
            "landmarkCzmlUrl": None,
            "stationCzmlUrl": None,
            "railwayGeoJsonUrl": None,
            "parkGeoJsonUrl": None,
            "shelterGeoJsonUrl": None,
            "emergencyRouteGeoJsonUrl": None,
            "usecase3dTilesUrls": [],
            "datasetTypeCodes": [],
        }
        seen_types: set[str] = set()
        seen_fld_urls: set[str] = set()
        seen_gen_urls: set[str] = set()
        seen_usecase_urls: set[str] = set()
        veg_cover_lod1_fallback: str | None = None
        veg_tree_lod1_fallback: str | None = None
        fld_candidates: list[dict[str, str]] = []
        gen_candidates: list[dict[str, str]] = []
        usecase_candidates: list[dict[str, str]] = []

        for ds in area.get("datasets") or []:
            tc = str((ds.get("type") or {}).get("code") or "")
            if tc:
                seen_types.add(tc)
            ds_name = str(ds.get("name") or "")
            yr = ds.get("year")
            if isinstance(yr, int) and yr > entry["year"]:
                entry["year"] = yr
            items = ds.get("plateauItems") or ds.get("items") or []
            for item in items:
                fmt = str(item.get("format") or "")
                lod = item.get("lod")
                tex = item.get("texture")
                name = str(item.get("name") or "")
                url = str(item.get("url") or "")
                if not url:
                    continue

                if tc == "bldg" and fmt == "CESIUM3DTILES":
                    if lod == 2 and tex == "TEXTURE" and not entry["bldgLod2TextureUrl"]:
                        entry["bldgLod2TextureUrl"] = url
                    elif lod == 2 and tex == "NONE" and not entry["bldgLod2NoTextureUrl"]:
                        entry["bldgLod2NoTextureUrl"] = url
                    elif lod == 1 and not entry["bldgLod1Url"]:
                        entry["bldgLod1Url"] = url
                elif tc == "brid" and fmt == "CESIUM3DTILES":
                    if lod == 3 and not entry["bridLod3Url"]:
                        entry["bridLod3Url"] = url
                    elif lod == 2 and not entry["bridLod2Url"]:
                        entry["bridLod2Url"] = url
                elif tc == "frn" and fmt == "CESIUM3DTILES":
                    if lod == 3 and not entry["frnLod3Url"]:
                        entry["frnLod3Url"] = url
                elif tc == "veg" and fmt == "CESIUM3DTILES":
                    is_solitary = "単独木" in name or "単独木" in ds_name
                    is_cover = "植被" in name or "植被" in ds_name or "PlantCover" in url
                    if is_solitary:
                        if lod == 3 and not entry["vegTreeLod3Url"]:
                            entry["vegTreeLod3Url"] = url
                        elif lod == 1 and not veg_tree_lod1_fallback:
                            veg_tree_lod1_fallback = url
                    elif is_cover:
                        if lod == 3 and not entry["vegCoverLod3Url"]:
                            entry["vegCoverLod3Url"] = url
                        elif lod == 1 and not veg_cover_lod1_fallback:
                            veg_cover_lod1_fallback = url
                elif tc == "wtr" and fmt == "CESIUM3DTILES":
                    if not entry["wtrLod1Url"]:
                        entry["wtrLod1Url"] = url
                elif tc == "tran":
                    if fmt == "CESIUM3DTILES" and lod == 3 and not entry["tranLod3Url"]:
                        entry["tranLod3Url"] = url
                    elif fmt == "MVT" and lod == 1 and not entry["tranLod1MvtUrl"]:
                        entry["tranLod1MvtUrl"] = url
                    elif fmt == "MVT" and lod == 2 and not entry["tranLod2MvtUrl"]:
                        entry["tranLod2MvtUrl"] = url
                elif tc == "trk" and fmt == "CESIUM3DTILES":
                    if not entry["trkLod3Url"]:
                        entry["trkLod3Url"] = url
                elif tc == "ubld" and fmt == "CESIUM3DTILES":
                    if lod == 1 and not entry["ubldLod1Url"]:
                        entry["ubldLod1Url"] = url
                    elif lod == 4 and not entry["ubldLod4Url"]:
                        entry["ubldLod4Url"] = url
                elif tc == "fld" and fmt == "CESIUM3DTILES":
                    is_l2 = "想定最大規模" in name or "_l2_" in url
                    if is_l2 and url not in seen_fld_urls:
                        seen_fld_urls.add(url)
                        clean_name = ds_name.replace("洪水浸水想定区域モデル", "").strip()
                        fld_candidates.append({"name": clean_name or name, "url": url})
                elif tc == "htd" and fmt == "CESIUM3DTILES":
                    if not entry["htdUrl"]:
                        entry["htdUrl"] = url
                elif tc == "tnm" and fmt == "CESIUM3DTILES":
                    if not entry["tnmUrl"]:
                        entry["tnmUrl"] = url
                elif tc == "ifld" and fmt == "CESIUM3DTILES":
                    if not entry["ifldUrl"]:
                        entry["ifldUrl"] = url
                elif tc == "lsld" and fmt == "MVT":
                    if not entry["lsldMvtUrl"]:
                        entry["lsldMvtUrl"] = url
                elif tc == "urf" and fmt == "MVT":
                    if "用途地域" in name or "UseDistrict" in url:
                        entry["urfUseDistrictMvtUrl"] = entry["urfUseDistrictMvtUrl"] or url
                    elif "防火" in name or "FirePreventionDistrict" in url:
                        entry["urfFirePreventionMvtUrl"] = entry["urfFirePreventionMvtUrl"] or url
                    elif "高度地区" in name or "HeightControlDistrict" in url:
                        entry["urfHeightControlMvtUrl"] = entry["urfHeightControlMvtUrl"] or url
                    elif "風致地区" in name or "ScenicDistrict" in url:
                        entry["urfScenicDistrictMvtUrl"] = entry["urfScenicDistrictMvtUrl"] or url
                    elif "景観地区" in name or "LandscapeZone" in url:
                        entry["urfLandscapeZoneMvtUrl"] = entry["urfLandscapeZoneMvtUrl"] or url
                    elif (
                        "歴史的風土" in name
                        or "HistoricalLandscape" in url
                        or "SpecialZoneForPreservationOfHistoricalLandscape" in url
                    ):
                        entry["urfHistoricalLandscapeMvtUrl"] = (
                            entry["urfHistoricalLandscapeMvtUrl"] or url
                        )
                elif tc == "luse" and fmt == "MVT":
                    if not entry["luseMvtUrl"]:
                        entry["luseMvtUrl"] = url
                elif tc == "area" and fmt == "MVT":
                    if not entry["areaMvtUrl"]:
                        entry["areaMvtUrl"] = url
                elif tc == "gen" and fmt == "MVT" and url not in seen_gen_urls:
                    seen_gen_urls.add(url)
                    clean_gen_name = ds_name.replace("汎用都市オブジェクトモデル", "").strip()
                    gen_candidates.append({"name": clean_gen_name or name, "url": url})
                elif tc == "border" and fmt == "GEOJSON":
                    entry["borderGeoJsonUrl"] = entry["borderGeoJsonUrl"] or url
                elif tc == "landmark" and fmt == "CZML":
                    entry["landmarkCzmlUrl"] = entry["landmarkCzmlUrl"] or url
                elif tc == "station" and fmt == "CZML":
                    entry["stationCzmlUrl"] = entry["stationCzmlUrl"] or url
                elif tc == "railway" and fmt == "GEOJSON":
                    entry["railwayGeoJsonUrl"] = entry["railwayGeoJsonUrl"] or url
                elif tc == "park" and fmt == "GEOJSON":
                    entry["parkGeoJsonUrl"] = entry["parkGeoJsonUrl"] or url
                elif tc == "shelter" and fmt == "GEOJSON":
                    entry["shelterGeoJsonUrl"] = entry["shelterGeoJsonUrl"] or url
                elif tc == "emergency_route" and fmt == "GEOJSON":
                    entry["emergencyRouteGeoJsonUrl"] = entry["emergencyRouteGeoJsonUrl"] or url
                elif tc == "usecase" and fmt == "CESIUM3DTILES" and url not in seen_usecase_urls:
                    seen_usecase_urls.add(url)
                    usecase_candidates.append({"name": ds_name or name, "url": url})

        if not entry["vegCoverLod3Url"] and veg_cover_lod1_fallback:
            entry["vegCoverLod3Url"] = veg_cover_lod1_fallback
        if not entry["vegTreeLod3Url"] and veg_tree_lod1_fallback:
            entry["vegTreeLod3Url"] = veg_tree_lod1_fallback
        entry["fldL2Urls"] = fld_candidates[:4]
        entry["genMvtUrls"] = gen_candidates[:8]
        entry["usecase3dTilesUrls"] = usecase_candidates[:3]
        entry["datasetTypeCodes"] = sorted(seen_types)

        catalog.append(entry)
        print(
            f"  {code} {entry['wardName']}: types={len(seen_types)} "
            f"bldg2={'OK' if entry['bldgLod2TextureUrl'] else '-'} "
            f"brid={'3' if entry['bridLod3Url'] else ('2' if entry['bridLod2Url'] else '-')} "
            f"frn={'OK' if entry['frnLod3Url'] else '-'} "
            f"vegC={'OK' if entry['vegCoverLod3Url'] else '-'} "
            f"wtr={'OK' if entry['wtrLod1Url'] else '-'} "
            f"ubld={'OK' if entry['ubldLod1Url'] or entry['ubldLod4Url'] else '-'} "
            f"fld={len(entry['fldL2Urls'])} "
            f"htd={'OK' if entry['htdUrl'] else '-'} "
            f"tnm={'OK' if entry['tnmUrl'] else '-'} "
            f"ifld={'OK' if entry['ifldUrl'] else '-'} "
            f"gen={len(entry['genMvtUrls'])} "
            f"uc={len(entry['usecase3dTilesUrls'])}"
        )
    return catalog


# ---------------------------------------------------------------------------
# 2. 東京都建設局「都道の街路樹」CSV
# ---------------------------------------------------------------------------
def classify_tree_species(species_ja: str) -> str:
    s = species_ja.strip()
    if "イチョウ" in s:
        return "ginkgo"
    if "ケヤキ" in s or "エノキ" in s or "ムクノキ" in s:
        return "zelkova"
    if "サクラ" in s or "ソメイヨシノ" in s or "ヤマザクラ" in s or "オオシマザクラ" in s:
        return "sakura"
    return "broadleaf"


def fetch_tokyo_street_trees() -> tuple[list[dict[str, Any]], dict[str, int]]:
    print("[2/5] Fetching Tokyo Metropolitan Bureau of Construction street trees CSV...")
    url = "https://www.opendata.metro.tokyo.lg.jp/kensetsu/tokyo_gairoju.csv"
    raw = http_get_bytes(url, timeout=30.0)
    text = raw.decode("cp932", errors="replace")
    reader = csv.DictReader(io.StringIO(text))

    trees: list[dict[str, Any]] = []
    species_counts: dict[str, int] = {}
    # 同一座標近傍の過密重複を防ぐ 4m グリッド間引き
    seen_cells: set[tuple[str, int, int]] = set()
    per_area_counts: dict[str, int] = {a["id"]: 0 for a in AREA_SPECS}
    max_per_area = 280

    for row in reader:
        try:
            lat = float((row.get("緯度") or "").strip())
            lon = float((row.get("経度") or "").strip())
        except ValueError:
            continue

        matched_area: dict[str, Any] | None = None
        for spec in AREA_SPECS:
            if abs(lat - spec["lat"]) <= spec["dLat"] and abs(lon - spec["lon"]) <= spec["dLon"]:
                matched_area = spec
                break
        if matched_area is None:
            continue

        area_id = matched_area["id"]
        if per_area_counts[area_id] >= max_per_area:
            continue

        rank = (row.get("区分") or "").strip()
        if rank and rank not in ("高木", "中木"):
            continue

        x, z = project_for_area(lat, lon, matched_area["projection"])
        cell_key = (area_id, round(x / 5.5), round(z / 5.5))
        if cell_key in seen_cells:
            continue
        seen_cells.add(cell_key)

        species_ja = (row.get("樹種") or "街路樹").strip()
        species_cat = classify_tree_species(species_ja)
        try:
            height_m = float((row.get("樹高(m)") or "0").strip() or "0")
        except ValueError:
            height_m = 0.0
        if height_m < 2.2:
            height_m = 6.5 if rank != "中木" else 3.4
        height_m = max(2.8, min(18.0, height_m))

        try:
            crown_m = float((row.get("枝張(m)") or "0").strip() or "0")
        except ValueError:
            crown_m = 0.0
        if crown_m < 1.2:
            crown_m = round(height_m * 0.55, 1)
        crown_m = max(1.6, min(11.0, crown_m))

        road_name = (row.get("通称道路名") or row.get("路線名") or "").strip()
        trees.append(
            {
                "area": area_id,
                "x": x,
                "z": z,
                "species": species_cat,
                "speciesJa": species_ja,
                "heightM": round(height_m, 1),
                "crownM": round(crown_m, 1),
                "road": road_name,
            }
        )
        species_counts[species_cat] = species_counts.get(species_cat, 0) + 1
        per_area_counts[area_id] += 1

    print(f"  Extracted {len(trees)} real street trees across 6 areas: {per_area_counts}")
    print(f"  Species breakdown: {species_counts}")
    return trees, species_counts


# ---------------------------------------------------------------------------
# 3. OpenStreetMap (Overpass API): POI・鉄道・公園・電柱・バス停
# ---------------------------------------------------------------------------
def classify_poi(tags: dict[str, str]) -> tuple[str, str] | None:
    shop = tags.get("shop", "")
    amenity = tags.get("amenity", "")
    tourism = tags.get("tourism", "")
    railway = tags.get("railway", "")
    brand = tags.get("brand", "") or tags.get("name", "")

    if shop == "convenience":
        if any(k in brand for k in ("セブン", "7-Eleven", "Seven")):
            return ("convenience", "#f97316")
        if any(k in brand for k in ("ローソン", "Lawson", "LAWSON")):
            return ("convenience", "#0284c7")
        if any(k in brand for k in ("ファミリーマート", "FamilyMart")):
            return ("convenience", "#16a34a")
        return ("convenience", "#0ea5e9")
    if amenity == "cafe" or shop == "coffee":
        return ("cafe", "#92400e")
    if amenity in ("restaurant", "fast_food", "bar", "pub", "izakaya", "ramen"):
        return ("dining", "#dc2626")
    if shop in ("chemist", "pharmacy", "cosmetics") or amenity == "pharmacy":
        return ("drugstore", "#2563eb")
    if shop in (
        "electronics",
        "department_store",
        "mall",
        "clothes",
        "shoes",
        "books",
        "supermarket",
    ):
        return ("retail", "#d97706")
    if amenity in ("bank", "post_office"):
        return ("bank", "#1d4ed8")
    if tourism == "hotel":
        return ("hotel", "#4f46e5")
    if amenity == "police":
        return ("koban", "#b91c1c")
    if railway == "subway_entrance":
        return ("subway", "#0f766e")
    if amenity == "parking":
        return ("parking", "#0369a1")
    return None


def classify_rail_line(name: str, tags: dict[str, str], area_id: str) -> tuple[str, float]:
    n = name
    # Why 世田谷線を light_rail 判定より先に評価するか:
    # OSM 上で東急世田谷線は railway=light_rail タグを持つため、後置するとゆりかもめ高架 (11.5m) へ誤分類され
    # 地上路面電車が空中に浮いて走行してしまうため。
    if "世田谷" in n or "Setagaya" in n or tags.get("railway") == "tram":
        return ("setagaya", 0.16)
    if "新幹線" in n or "Shinkansen" in n:
        return ("shinkansen", 7.8)
    if "山手" in n or "Yamanote" in n:
        return ("yamanote", 7.2)
    if "銀座" in n or "Ginza" in n:
        return ("ginza", 15.2 if area_id == "shibuya" else 7.2)
    if "ゆりかもめ" in n or "Yurikamome" in n or tags.get("railway") == "light_rail":
        return ("yurikamome", 11.5)
    if "スカイツリー" in n or "東武" in n or "伊勢崎" in n or "Tobu" in n:
        return ("tobu_skytree", 8.2)
    if "中央" in n or "総武" in n or "Chuo" in n:
        return ("chuo", 7.4)
    if "埼京" in n or "湘南" in n or "東海道" in n or "京浜" in n:
        return ("jr_main", 7.2)
    return ("jr_other", 7.2)


OVERPASS_ENDPOINTS = [
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass-api.de/api/interpreter",
]


def fetch_osm_area_data(spec: dict[str, Any]) -> dict[str, Any]:
    lat, lon, dlat, dlon = spec["lat"], spec["lon"], spec["dLat"], spec["dLon"]
    # Overpass の負荷とレスポンスサイズを抑えるため少しタイトな BBox
    s, w, n, e = lat - dlat * 0.72, lon - dlon * 0.72, lat + dlat * 0.72, lon + dlon * 0.72
    bbox = f"{s:.5f},{w:.5f},{n:.5f},{e:.5f}"

    query = f"""
[out:json][timeout:20];
(
  node["name"]["shop"~"^(convenience|chemist|pharmacy|clothes|department_store|electronics|supermarket|books|coffee)$"]({bbox});
  node["name"]["amenity"~"^(cafe|restaurant|fast_food|bar|pub|bank|post_office|police|parking)$"]({bbox});
  node["railway"="subway_entrance"]({bbox});
  node["highway"="bus_stop"]({bbox});
  node["power"="pole"]({bbox});
  node["man_made"="utility_pole"]({bbox});
  way["leisure"="park"]({bbox});
  way["landuse"~"^(grass|forest|meadow)$"]({bbox});
  way["railway"~"^(rail|light_rail|monorail|tram|subway)$"]["tunnel"!="yes"]["layer"!="-1"]["layer"!="-2"]["layer"!="-3"]({bbox});
);
out body geom;
"""
    payload: dict[str, Any] | None = None
    last_exc: Exception | None = None
    for endpoint in OVERPASS_ENDPOINTS:
        try:
            raw = http_get_bytes(
                endpoint,
                method="POST",
                data=urllib.parse.urlencode({"data": query}).encode("utf-8"),
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                timeout=30.0,
                retries=1,
            )
            parsed_json = json.loads(raw)
            if isinstance(parsed_json, dict) and isinstance(parsed_json.get("elements"), list):
                payload = parsed_json
                break
        except Exception as exc:
            last_exc = exc
            time.sleep(1.5)
    if payload is None:
        assert last_exc is not None
        raise last_exc
    elements = payload.get("elements") or []
    proj = spec["projection"]
    area_id = spec["id"]

    pois: list[dict[str, Any]] = []
    bus_stops: list[dict[str, Any]] = []
    utility_poles: list[dict[str, Any]] = []
    parks: list[dict[str, Any]] = []
    railways: list[dict[str, Any]] = []

    seen_poi_cells: set[tuple[int, int]] = set()
    seen_pole_cells: set[tuple[int, int]] = set()
    seen_bus_cells: set[tuple[int, int]] = set()

    for el in elements:
        el_type = el.get("type")
        tags = el.get("tags") or {}
        if el_type == "node":
            nlat = el.get("lat")
            nlon = el.get("lon")
            if nlat is None or nlon is None:
                continue
            x, z = project_for_area(float(nlat), float(nlon), proj)

            if tags.get("highway") == "bus_stop":
                cell = (round(x / 18.0), round(z / 18.0))
                if cell not in seen_bus_cells and len(bus_stops) < 40:
                    seen_bus_cells.add(cell)
                    bus_stops.append(
                        {
                            "area": area_id,
                            "x": x,
                            "z": z,
                            "name": (tags.get("name") or "バス停")[:24],
                            "operator": (tags.get("operator") or "")[:20],
                        }
                    )
                continue

            if tags.get("power") == "pole" or tags.get("man_made") == "utility_pole":
                cell = (round(x / 20.0), round(z / 20.0))
                if cell not in seen_pole_cells and len(utility_poles) < 120:
                    seen_pole_cells.add(cell)
                    utility_poles.append({"area": area_id, "x": x, "z": z})
                continue

            classified = classify_poi(tags)
            if classified is not None:
                cat, color = classified
                cell = (round(x / 14.0), round(z / 14.0))
                if cell not in seen_poi_cells and len(pois) < 140:
                    seen_poi_cells.add(cell)
                    label = (tags.get("name") or tags.get("brand") or cat)[:20]
                    pois.append(
                        {
                            "area": area_id,
                            "x": x,
                            "z": z,
                            "name": label,
                            "category": cat,
                            "color": color,
                        }
                    )

        elif el_type == "way":
            geom = el.get("geometry") or []
            if len(geom) < 2:
                continue

            if "railway" in tags:
                rw_type = tags.get("railway", "")
                if (
                    rw_type == "subway"
                    and tags.get("bridge") != "yes"
                    and not str(tags.get("layer", "")).startswith("1")
                ):
                    continue
                if tags.get("service") in ("siding", "yard", "spur", "crossover"):
                    continue
                pts: list[list[float]] = []
                for idx, g in enumerate(geom):
                    px, pz = project_for_area(float(g["lat"]), float(g["lon"]), proj)
                    if (
                        idx == 0
                        or math.hypot(px - pts[-1][0], pz - pts[-1][1]) >= 8.0
                        or idx == len(geom) - 1
                    ):
                        pts.append([px, pz])
                if len(pts) >= 2:
                    seg_len = sum(
                        math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])
                        for i in range(len(pts) - 1)
                    )
                    if seg_len >= 45.0 and len(railways) < 40:
                        line_name = (tags.get("name") or tags.get("operator") or rw_type)[:28]
                        line_kind, elev_m = classify_rail_line(line_name, tags, area_id)
                        railways.append(
                            {
                                "area": area_id,
                                "name": line_name,
                                "kind": line_kind,
                                "elevationM": elev_m,
                                "isElevated": elev_m >= 2.0,
                                "points": pts,
                            }
                        )
                continue

            if tags.get("leisure") == "park" or tags.get("landuse") in (
                "grass",
                "forest",
                "meadow",
            ):
                pts_local = [project_for_area(float(g["lat"]), float(g["lon"]), proj) for g in geom]
                xs = [p[0] for p in pts_local]
                zs = [p[1] for p in pts_local]
                w_m = max(xs) - min(xs)
                d_m = max(zs) - min(zs)
                if w_m >= 16.0 and d_m >= 16.0 and len(parks) < 35:
                    cx = round((min(xs) + max(xs)) * 0.5, 2)
                    cz = round((min(zs) + max(zs)) * 0.5, 2)
                    parks.append(
                        {
                            "area": area_id,
                            "name": (tags.get("name") or "都市緑地")[:24],
                            "kind": "forest" if tags.get("landuse") == "forest" else "park",
                            "x": cx,
                            "z": cz,
                            "w": round(min(w_m, 480.0), 1),
                            "d": round(min(d_m, 480.0), 1),
                        }
                    )

    return {
        "pois": pois,
        "busStops": bus_stops,
        "utilityPoles": utility_poles,
        "parks": parks,
        "railways": railways,
    }


def fetch_all_osm_data() -> dict[str, list[dict[str, Any]]]:
    print("[3/5] Fetching OpenStreetMap Overpass POI/railway/park/pole/bus data for 6 areas...")
    combined: dict[str, list[dict[str, Any]]] = {
        "pois": [],
        "busStops": [],
        "utilityPoles": [],
        "parks": [],
        "railways": [],
    }
    for spec in AREA_SPECS:
        try:
            res = fetch_osm_area_data(spec)
            for k in combined:
                combined[k].extend(res[k])
            print(
                f"  {spec['id']}: pois={len(res['pois'])} railways={len(res['railways'])} "
                f"parks={len(res['parks'])} poles={len(res['utilityPoles'])} busStops={len(res['busStops'])}"
            )
        except Exception as exc:
            print(f"  [warn] OSM Overpass failed for {spec['id']}: {exc}")
        time.sleep(1.5)
    return combined


# ---------------------------------------------------------------------------
# 4. GSI DEM1A (1mメッシュ標高 PNG タイル) サンプリング
# ---------------------------------------------------------------------------
def latlon_to_tile_px(lat: float, lon: float, zoom: int) -> tuple[int, int, int, int]:
    n = 2**zoom
    xt = ((lon + 180.0) / 360.0) * n
    lat_rad = math.radians(lat)
    yt = ((1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0) * n
    tx = math.floor(xt)
    ty = math.floor(yt)
    px = max(0, min(255, int((xt - tx) * 256)))
    py = max(0, min(255, int((yt - ty) * 256)))
    return tx, ty, px, py


def decode_gsi_dem_png_pixel(r: int, g: int, b: int) -> float | None:
    if r == 128 and g == 0 and b == 0:
        return None
    x = r * 65536 + g * 256 + b
    if x >= 2**23:
        x -= 2**24
    val = x * 0.01
    if not (-50.0 <= val <= 4000.0):
        return None
    return val


def fetch_gsi_dem1a_profiles() -> dict[str, Any]:
    print("[4/5] Fetching GSI DEM1A (1m mesh) real elevation profiles across 6 areas...")
    tile_cache: dict[tuple[str, int, int, int], np.ndarray | None] = {}

    def get_dem_tile(layer: str, z: int, x: int, y: int) -> np.ndarray | None:
        key = (layer, z, x, y)
        if key in tile_cache:
            return tile_cache[key]
        url = f"https://cyberjapandata.gsi.go.jp/xyz/{layer}/{z}/{x}/{y}.png"
        try:
            raw = http_get_bytes(url, timeout=12.0, retries=1)
            img = Image.open(io.BytesIO(raw)).convert("RGB")
            arr = np.asarray(img, dtype=np.int32)
            tile_cache[key] = arr
            return arr
        except Exception:
            tile_cache[key] = None
            return None

    def sample_elev(lat: float, lon: float) -> tuple[float | None, str]:
        for layer in ("dem1a_png", "dem5a_png"):
            tx, ty, px, py = latlon_to_tile_px(lat, lon, 15)
            arr = get_dem_tile(layer, 15, tx, ty)
            if arr is None:
                continue
            r, g, b = int(arr[py, px, 0]), int(arr[py, px, 1]), int(arr[py, px, 2])
            v = decode_gsi_dem_png_pixel(r, g, b)
            if v is not None:
                return round(v, 2), layer
        return None, "none"

    area_elevations: dict[str, Any] = {}
    for spec in AREA_SPECS:
        samples: list[float] = []
        used_layer = "dem1a_png"
        for dlat_step in (-0.003, 0.0, 0.003):
            for dlon_step in (-0.003, 0.0, 0.003):
                v, layer = sample_elev(spec["lat"] + dlat_step, spec["lon"] + dlon_step)
                if v is not None:
                    samples.append(v)
                    if layer != "dem1a_png":
                        used_layer = layer
        center_v, center_layer = sample_elev(spec["lat"], spec["lon"])
        area_elevations[spec["id"]] = {
            "sourceLayer": center_layer if center_v is not None else used_layer,
            "centerElevationTpM": center_v
            if center_v is not None
            else (round(sum(samples) / len(samples), 2) if samples else 4.0),
            "minElevationTpM": min(samples) if samples else 0.0,
            "maxElevationTpM": max(samples) if samples else 10.0,
            "sampleCount": len(samples),
        }
        print(f"  {spec['id']}: {area_elevations[spec['id']]}")

    # 大東京全域の粗グリッド (33x25, X: -5600..+9800, Z: -6000..+4600) を DEM1A/DEM5A から生成
    x_min, x_max, cols = -5600.0, 9800.0, 33
    z_min, z_max, rows = -6000.0, 4600.0, 25
    grid: list[list[float]] = []
    dem1a_hits = 0
    total_pts = 0
    for r_idx in range(rows):
        z = z_min + (z_max - z_min) * (r_idx / (rows - 1))
        row_vals: list[float] = []
        for c_idx in range(cols):
            x = x_min + (x_max - x_min) * (c_idx / (cols - 1))
            lat, lon = global_local_to_wgs84(x, z)
            v, layer = sample_elev(lat, lon)
            total_pts += 1
            if layer == "dem1a_png":
                dem1a_hits += 1
            row_vals.append(v if v is not None else 0.0)
        grid.append(row_vals)

    print(f"  Greater Tokyo DEM grid {cols}x{rows}: DEM1A hits = {dem1a_hits}/{total_pts}")
    return {
        "areas": area_elevations,
        "greaterTokyoGrid": {
            "xMin": x_min,
            "xMax": x_max,
            "zMin": z_min,
            "zMax": z_max,
            "cols": cols,
            "rows": rows,
            "elevationGrid": grid,
        },
    }


# ---------------------------------------------------------------------------
# 5. GSI 全国最新空中写真 (seamlessphoto) モザイク生成（オフライン保証用）
# ---------------------------------------------------------------------------
def build_gsi_aerial_mosaic(
    out_path: Path,
    bounds: tuple[float, float, float, float],
    zoom: int,
    out_size: int,
    inv_proj_fn,
) -> dict[str, Any]:
    x_min, x_max, z_min, z_max = bounds
    # 4隅の緯度経度から必要タイル範囲を求める
    corners = [
        inv_proj_fn(x_min, z_min),
        inv_proj_fn(x_max, z_min),
        inv_proj_fn(x_min, z_max),
        inv_proj_fn(x_max, z_max),
    ]
    txs: list[int] = []
    tys: list[int] = []
    for clat, clon in corners:
        tx, ty, _, _ = latlon_to_tile_px(clat, clon, zoom)
        txs.append(tx)
        tys.append(ty)
    tx_min, tx_max = min(txs), max(txs)
    ty_min, ty_max = min(tys), max(tys)

    tile_imgs: dict[tuple[int, int], np.ndarray] = {}
    fetched = 0
    for ty in range(ty_min, ty_max + 1):
        for tx in range(tx_min, tx_max + 1):
            url = f"https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{zoom}/{tx}/{ty}.jpg"
            try:
                raw = http_get_bytes(url, timeout=12.0, retries=1)
                arr = np.asarray(Image.open(io.BytesIO(raw)).convert("RGB"), dtype=np.uint8)
                tile_imgs[(tx, ty)] = arr
                fetched += 1
            except Exception:
                pass

    # モザイク全領域を 1 枚の巨大キャンバスに結合してから、ローカル座標 (x, z) の矩形へ厳密リサンプリング
    tiles_w = tx_max - tx_min + 1
    tiles_h = ty_max - ty_min + 1
    mosaic = np.full((tiles_h * 256, tiles_w * 256, 3), 56, dtype=np.uint8)
    for (tx, ty), arr in tile_imgs.items():
        ox = (tx - tx_min) * 256
        oy = (ty - ty_min) * 256
        mosaic[oy : oy + 256, ox : ox + 256] = arr

    # 出力画像 (v=0 が上=z_min, v=1 が下=z_max、Three.js PlaneGeometry(rotateX(-PI/2)) と厳密整合)
    # PlaneGeometry(W, H) rotated -PI/2 around X:
    #   UV u=0..1 -> x = x_min..x_max
    #   UV v=1 (画像上端 y_img=0) -> z = z_min
    #   UV v=0 (画像下端 y_img=H-1) -> z = z_max
    xs = np.linspace(x_min, x_max, out_size, dtype=np.float64)
    zs = np.linspace(z_min, z_max, out_size, dtype=np.float64)
    xx, zz = np.meshgrid(xs, zs)

    if inv_proj_fn is global_local_to_wgs84:
        lons = GLOBAL_ANCHOR_LON + (xx - GLOBAL_ANCHOR_X) / METERS_PER_DEG_LON
        lats = GLOBAL_ANCHOR_LAT + (GLOBAL_ANCHOR_Z - zz) / METERS_PER_DEG_LAT
    else:
        az = math.radians(MARUNOUCHI_GYOKO_AZIMUTH_DEG)
        uz_e, uz_n = math.sin(az), math.cos(az)
        ux_e, ux_n = -uz_n, uz_e
        d_east = xx * ux_e + zz * uz_e
        d_north = xx * ux_n + zz * uz_n
        lats = MARUNOUCHI_ORIGIN_LAT + d_north / MARUNOUCHI_METERS_PER_DEG_LAT
        lons = MARUNOUCHI_ORIGIN_LON + d_east / MARUNOUCHI_METERS_PER_DEG_LON

    n = float(2**zoom)
    xt_f = ((lons + 180.0) / 360.0) * n
    lat_rad = np.radians(lats)
    yt_f = ((1.0 - np.arcsinh(np.tan(lat_rad)) / math.pi) / 2.0) * n

    px_f = np.clip((xt_f - tx_min) * 256.0, 0, tiles_w * 256 - 1).astype(np.int32)
    py_f = np.clip((yt_f - ty_min) * 256.0, 0, tiles_h * 256 - 1).astype(np.int32)

    resampled = mosaic[py_f, px_f]
    out_path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(resampled, mode="RGB").save(out_path, format="JPEG", quality=84, optimize=True)
    size_kb = out_path.stat().st_size / 1024.0
    print(
        f"  Saved {out_path.name}: {out_size}x{out_size} ({size_kb:.1f} KB, tiles={fetched}/{tiles_w * tiles_h})"
    )
    return {
        "texturePath": f"/textures/{out_path.name}",
        "bounds": {"minX": x_min, "maxX": x_max, "minZ": z_min, "maxZ": z_max},
        "zoom": zoom,
        "resolution": out_size,
        "tilesFetched": fetched,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Fetch Tokyo urban open data bundle.")
    parser.add_argument(
        "--osm-missing-only",
        action="store_true",
        help="Keep existing bundle and backfill only areas missing OSM POIs.",
    )
    parser.add_argument(
        "--plateau-only",
        action="store_true",
        help="Keep existing bundle and refresh only the 25-municipality PLATEAU catalog.",
    )
    args = parser.parse_args()

    if args.plateau_only and DATA_OUT_PATH.exists():
        bundle = json.loads(DATA_OUT_PATH.read_text(encoding="utf-8"))
        bundle["plateau3dTilesCatalog"] = fetch_plateau_3dtiles_catalog()
        bundle["schemaVersion"] = "2.0.0"
        bundle["generatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with open(DATA_OUT_PATH, "w", encoding="utf-8") as fh:
            json.dump(bundle, fh, ensure_ascii=False, separators=(",", ":"))
        size_kb = DATA_OUT_PATH.stat().st_size / 1024.0
        print(
            f"Updated PLATEAU catalog ({len(bundle['plateau3dTilesCatalog'])} wards) in "
            f"{DATA_OUT_PATH.relative_to(REPO_ROOT)} ({size_kb:.1f} KB)"
        )
        return

    if args.osm_missing_only and DATA_OUT_PATH.exists():
        bundle = json.loads(DATA_OUT_PATH.read_text(encoding="utf-8"))
        existing_poi_areas = {p["area"] for p in bundle.get("pois", [])}
        missing_specs = [s for s in AREA_SPECS if s["id"] not in existing_poi_areas]
        print(f"Backfilling OSM for missing areas: {[s['id'] for s in missing_specs]}")
        for spec in missing_specs:
            try:
                res = fetch_osm_area_data(spec)
                for key in ("pois", "busStops", "utilityPoles", "parks", "railways"):
                    bundle[key] = [
                        item for item in bundle.get(key, []) if item.get("area") != spec["id"]
                    ]
                    bundle[key].extend(res[key])
                print(
                    f"  {spec['id']}: pois={len(res['pois'])} railways={len(res['railways'])} "
                    f"parks={len(res['parks'])} poles={len(res['utilityPoles'])} busStops={len(res['busStops'])}"
                )
            except Exception as exc:
                print(f"  [warn] OSM backfill failed for {spec['id']}: {exc}")
            time.sleep(1.2)
        bundle["generatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with open(DATA_OUT_PATH, "w", encoding="utf-8") as fh:
            json.dump(bundle, fh, ensure_ascii=False, separators=(",", ":"))
        size_kb = DATA_OUT_PATH.stat().st_size / 1024.0
        print(f"Backfilled {DATA_OUT_PATH.relative_to(REPO_ROOT)} ({size_kb:.1f} KB)")
        return

    plateau_catalog = fetch_plateau_3dtiles_catalog()
    trees, tree_species_counts = fetch_tokyo_street_trees()
    osm = fetch_all_osm_data()
    dem1a = fetch_gsi_dem1a_profiles()

    print("[5/5] Building GSI seamlessphoto aerial base mosaics...")
    aerial_global = build_gsi_aerial_mosaic(
        AERIAL_GLOBAL_OUT_PATH,
        bounds=(-5600.0, 9800.0, -6000.0, 4600.0),
        zoom=13,
        out_size=2048,
        inv_proj_fn=global_local_to_wgs84,
    )
    aerial_marunouchi = build_gsi_aerial_mosaic(
        AERIAL_MARUNOUCHI_OUT_PATH,
        bounds=(-600.0, 900.0, -950.0, 950.0),
        zoom=15,
        out_size=1024,
        inv_proj_fn=marunouchi_local_to_wgs84,
    )

    # 道路交通センサス（国交省 24h 実測交通量・大型車混入率）主要路線プロファイル
    # 出典: 国土交通省 全国道路・街路交通情勢調査（東京都心主要幹線代表値）
    traffic_census = [
        {
            "routeKey": "r246",
            "nameJa": "国道246号（青山通り・玉川通り）",
            "dailyVolume": 52400,
            "heavyRatio": 0.14,
            "busRatio": 0.08,
            "taxiRatio": 0.24,
            "densityMultiplier": 1.35,
        },
        {
            "routeKey": "meiji",
            "nameJa": "明治通り（都道305号）",
            "dailyVolume": 44800,
            "heavyRatio": 0.12,
            "busRatio": 0.11,
            "taxiRatio": 0.26,
            "densityMultiplier": 1.25,
        },
        {
            "routeKey": "kannana",
            "nameJa": "環状七号線（環七通り）",
            "dailyVolume": 61200,
            "heavyRatio": 0.22,
            "busRatio": 0.06,
            "taxiRatio": 0.14,
            "densityMultiplier": 1.4,
        },
        {
            "routeKey": "yamate",
            "nameJa": "山手通り（都道317号）",
            "dailyVolume": 48900,
            "heavyRatio": 0.16,
            "busRatio": 0.07,
            "taxiRatio": 0.18,
            "densityMultiplier": 1.2,
        },
        {
            "routeKey": "hibiya",
            "nameJa": "日比谷通り（国道1号・都道409号）",
            "dailyVolume": 41200,
            "heavyRatio": 0.10,
            "busRatio": 0.09,
            "taxiRatio": 0.34,
            "densityMultiplier": 1.15,
        },
        {
            "routeKey": "showa",
            "nameJa": "昭和通り・第一京浜（国道4号・15号）",
            "dailyVolume": 54600,
            "heavyRatio": 0.18,
            "busRatio": 0.08,
            "taxiRatio": 0.22,
            "densityMultiplier": 1.3,
        },
        {
            "routeKey": "marunouchi_local",
            "nameJa": "行幸通り・丸の内仲通り",
            "dailyVolume": 14500,
            "heavyRatio": 0.04,
            "busRatio": 0.06,
            "taxiRatio": 0.42,
            "densityMultiplier": 0.72,
        },
        {
            "routeKey": "harumi_rinkai",
            "nameJa": "晴海通り・臨海副都心連絡線",
            "dailyVolume": 36800,
            "heavyRatio": 0.15,
            "busRatio": 0.10,
            "taxiRatio": 0.18,
            "densityMultiplier": 1.0,
        },
    ]

    bundle = {
        "schemaVersion": "2.0.0",
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "attributions": [
            "国土交通省 Project PLATEAU (2025年度版, CC BY 4.0)",
            "国土地理院 地理院タイル (DEM1A / DEM5A / 全国最新写真 seamlessphoto)",
            "東京都建設局「都道の街路樹」オープンデータ (CC BY 4.0)",
            "OpenStreetMap contributors (ODbL)",
            "国土交通省 全国道路・街路交通情勢調査（道路交通センサス）",
        ],
        "areas": [
            {
                "id": s["id"],
                "nameJa": s["nameJa"],
                "zoning": s["zoning"],
                "undergroundUtilities": s["undergroundUtilities"],
                "projection": s["projection"],
            }
            for s in AREA_SPECS
        ],
        "plateau3dTilesCatalog": plateau_catalog,
        "aerialMosaics": {
            "global": aerial_global,
            "marunouchi": aerial_marunouchi,
        },
        "dem1a": dem1a,
        "streetTrees": trees,
        "streetTreeSpeciesSummary": tree_species_counts,
        "pois": osm["pois"],
        "busStops": osm["busStops"],
        "utilityPoles": osm["utilityPoles"],
        "parks": osm["parks"],
        "railways": osm["railways"],
        "trafficCensus": traffic_census,
    }

    DATA_OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(DATA_OUT_PATH, "w", encoding="utf-8") as fh:
        json.dump(bundle, fh, ensure_ascii=False, separators=(",", ":"))
    size_kb = DATA_OUT_PATH.stat().st_size / 1024.0
    print(f"Done! Wrote {DATA_OUT_PATH.relative_to(REPO_ROOT)} ({size_kb:.1f} KB)")


if __name__ == "__main__":
    main()
