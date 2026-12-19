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
江ノ島・鎌倉高校前エリア（鎌倉市 14204 / 藤沢市 14205）の実測オープンデータ取得スクリプト。

取得するオープンデータ（すべて無償・公開ライセンス）:
1. 国土地理院 (GSI) 地理院タイル標高 PNG (dem1a_png / dem5a_png / dem5b_png / dem_png)
   - コア高精細グリッド: 鎌倉高校前1号踏切中心 400m x 400m @ 4.0m 間隔 (101x101)
   - 広域沿岸グリッド: 5.52km x 3.52km @ 40.0m 間隔 (139x89)
     （鎌倉高校前・七里ヶ浜・腰越・片瀬・江ノ島全域）
2. 国土交通省 Project PLATEAU Data Catalog GraphQL API
   - 鎌倉市 (14204) / 藤沢市 (14205) の鉄道 GeoJSON から江ノ島電鉄（江ノ電）実測線路ポリラインを抽出
"""

from __future__ import annotations

import io
import json
import math
import time
import urllib.request
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
OUT_PATH = REPO_ROOT / "apps" / "web" / "public" / "data" / "enoshima_opendata.json"

# 単一右手法線 GIS 座標系アンカー (apps/web/src/openData/geoCoords.ts と厳密一致)
GLOBAL_ANCHOR_LAT = 35.65722
GLOBAL_ANCHOR_LON = 139.70319
GLOBAL_ANCHOR_X = -750.0
GLOBAL_ANCHOR_Z = 527.6
METERS_PER_DEG_LAT = 110946.0
METERS_PER_DEG_LON = 91188.0

# 鎌倉高校前1号踏切（ヒーローアンカー）
CROSSING_LAT = 35.306611
CROSSING_LON = 139.502083

# 広域グリッド境界（ENOSHIMA_TERRAIN_BOUNDS [-22500, -17200] x [37800, 41200] を完全内包）
WIDE_X_MIN = -22600.0
WIDE_X_MAX = -17080.0
WIDE_Z_MIN = 37760.0
WIDE_Z_MAX = 41280.0
WIDE_STEP_M = 40.0

# コア高精細グリッド（踏切中心 400m x 400m @ 4.0m）
CORE_HALF_SIZE_M = 200.0
CORE_STEP_M = 4.0

# 江ノ島・片瀬高精細グリッド（1.6km x 1.6km @ 8.0m, 201x201）
ISLAND_X_MIN = -21900.0
ISLAND_X_MAX = -20300.0
ISLAND_Z_MIN = 39050.0
ISLAND_Z_MAX = 40650.0
ISLAND_STEP_M = 8.0

LANDMARKS_WGS84: dict[str, tuple[float, float]] = {
    "crossing": (35.306611, 139.502083),
    "kamakuraKokoMaeSta": (35.306724, 139.500500),
    "shichirigahamaSta": (35.306188, 139.510008),
    "koshigoeSta": (35.308381, 139.493205),
    "bentenBridgeNorth": (35.307500, 139.483200),
    "seaCandle": (35.299820, 139.478550),
}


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


def http_get_bytes(
    url: str,
    *,
    method: str = "GET",
    data: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 25.0,
    retries: int = 2,
) -> bytes:
    req_headers = {"User-Agent": "AntigravityDeepDrive/1.0 (EnoshimaOpenDataFetcher)"}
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
                time.sleep(1.0 * (attempt + 1))
    assert last_err is not None
    raise last_err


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
    raw = r * 65536 + g * 256 + b
    if raw >= 2**23:
        raw -= 2**24
    val = raw * 0.01
    if not (-50.0 <= val <= 4000.0):
        return None
    return val


class GsiDemSampler:
    def __init__(self) -> None:
        self.cache: dict[tuple[str, int, int, int], np.ndarray | None] = {}
        self.layer_hits: dict[str, int] = {}

    def _get_tile(self, layer: str, z: int, x: int, y: int) -> np.ndarray | None:
        key = (layer, z, x, y)
        if key in self.cache:
            return self.cache[key]
        url = f"https://cyberjapandata.gsi.go.jp/xyz/{layer}/{z}/{x}/{y}.png"
        try:
            raw = http_get_bytes(url, timeout=12.0, retries=1)
            img = Image.open(io.BytesIO(raw)).convert("RGB")
            arr = np.asarray(img, dtype=np.int32)
            self.cache[key] = arr
            return arr
        except Exception:
            self.cache[key] = None
            return None

    def sample(self, lat: float, lon: float) -> tuple[float | None, str]:
        layers = [
            ("dem1a_png", 15),
            ("dem5a_png", 15),
            ("dem5b_png", 15),
            ("dem_png", 14),
        ]
        for layer, zoom in layers:
            tx, ty, px, py = latlon_to_tile_px(lat, lon, zoom)
            arr = self._get_tile(layer, zoom, tx, ty)
            if arr is None:
                continue
            r, g, b = int(arr[py, px, 0]), int(arr[py, px, 1]), int(arr[py, px, 2])
            val = decode_gsi_dem_png_pixel(r, g, b)
            if val is not None:
                self.layer_hits[layer] = self.layer_hits.get(layer, 0) + 1
                return round(val, 2), layer
        self.layer_hits["nodata"] = self.layer_hits.get("nodata", 0) + 1
        return None, "nodata"


def build_dem_grid(
    sampler: GsiDemSampler,
    x_min: float,
    x_max: float,
    z_min: float,
    z_max: float,
    step_m: float,
    decimals: int = 2,
) -> dict[str, Any]:
    cols = round((x_max - x_min) / step_m) + 1
    rows = round((z_max - z_min) / step_m) + 1
    grid: list[list[float]] = []
    min_tp = float("inf")
    max_tp = float("-inf")
    land_samples = 0

    for r_idx in range(rows):
        z = z_min + r_idx * step_m
        row_vals: list[float] = []
        for c_idx in range(cols):
            x = x_min + c_idx * step_m
            lat, lon = global_local_to_wgs84(x, z)
            val, _layer = sampler.sample(lat, lon)
            elev = round(val, decimals) if val is not None else 0.0
            if val is not None:
                land_samples += 1
                if elev < min_tp:
                    min_tp = elev
                if elev > max_tp:
                    max_tp = elev
            row_vals.append(elev)
        grid.append(row_vals)

    return {
        "xMin": round(x_min, 2),
        "xMax": round(x_max, 2),
        "zMin": round(z_min, 2),
        "zMax": round(z_max, 2),
        "gridStep": step_m,
        "cols": cols,
        "rows": rows,
        "landSamples": land_samples,
        "minElevationTpM": round(min_tp, 2) if land_samples > 0 else 0.0,
        "maxElevationTpM": round(max_tp, 2) if land_samples > 0 else 0.0,
        "elevationGrid": grid,
    }


def fetch_plateau_railway_url(city_code: str) -> str | None:
    query = (
        '{ area(code: "'
        + city_code
        + '") { name datasets { type { code } items { url format } } } }'
    )
    raw = http_get_bytes(
        "https://api.plateauview.mlit.go.jp/datacatalog/graphql",
        method="POST",
        data=json.dumps({"query": query}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        timeout=25.0,
    )
    area = json.loads(raw)["data"]["area"]
    for ds in area.get("datasets") or []:
        tc = str((ds.get("type") or {}).get("code") or "")
        if tc != "railway":
            continue
        for item in ds.get("items") or []:
            if str(item.get("format") or "") == "GEOJSON" and item.get("url"):
                return str(item["url"])
    return None


def extract_line_coords(geometry: dict[str, Any] | None) -> list[list[list[float]]]:
    if not geometry:
        return []
    gtype = geometry.get("type")
    coords = geometry.get("coordinates")
    if gtype == "LineString" and isinstance(coords, list):
        return [coords]
    if gtype == "MultiLineString" and isinstance(coords, list):
        return coords
    return []


def fetch_enoden_polylines() -> list[dict[str, Any]]:
    print("[2/2] Fetching Enoden railway polylines from PLATEAU 14204 & 14205 GeoJSON...")
    segments: list[dict[str, Any]] = []
    seen_segment_keys: set[tuple[tuple[float, float], tuple[float, float], int]] = set()

    for code in ("14204", "14205"):
        url = fetch_plateau_railway_url(code)
        if not url:
            print(f"  [warn] No railway GeoJSON found for {code}")
            continue
        raw = http_get_bytes(url, timeout=25.0)
        geojson = json.loads(raw)
        features = geojson.get("features") or []
        matched = 0
        for feat in features:
            props = feat.get("properties") or {}
            line_name = str(props.get("路線名") or props.get("name") or "")
            operator = str(props.get("運営会社") or props.get("operator") or "")
            is_enoden = (
                "江ノ島電鉄" in line_name or "江ノ島電鉄" in operator or "江ノ電" in line_name
            )
            if not is_enoden:
                continue
            for raw_line in extract_line_coords(feat.get("geometry")):
                pts_local: list[list[float]] = []
                pts_wgs: list[list[float]] = []
                for coord in raw_line:
                    if not isinstance(coord, list) or len(coord) < 2:
                        continue
                    lon, lat = float(coord[0]), float(coord[1])
                    lx, lz = wgs84_to_global_local(lat, lon)
                    pts_local.append([lx, lz])
                    pts_wgs.append([round(lat, 6), round(lon, 6)])
                if len(pts_local) < 2:
                    continue
                sig = (
                    (pts_local[0][0], pts_local[0][1]),
                    (pts_local[-1][0], pts_local[-1][1]),
                    len(pts_local),
                )
                if sig in seen_segment_keys:
                    continue
                seen_segment_keys.add(sig)
                # 広域領域付近と交差するか判定フラグ（全体ルートも保持）
                in_corridor = any(
                    WIDE_X_MIN - 400.0 <= p[0] <= WIDE_X_MAX + 400.0
                    and WIDE_Z_MIN - 400.0 <= p[1] <= WIDE_Z_MAX + 400.0
                    for p in pts_local
                )
                segments.append(
                    {
                        "sourceCityCode": code,
                        "name": line_name or "江ノ島電鉄線",
                        "operator": operator or "江ノ島電鉄",
                        "inEnoshimaCorridor": in_corridor,
                        "pointsLocal": pts_local,
                    }
                )
                matched += 1
        print(f"  {code}: extracted {matched} Enoden segments from {len(features)} features")
    return segments


def main() -> None:
    crossing_x, crossing_z = wgs84_to_global_local(CROSSING_LAT, CROSSING_LON)
    print(
        f"Anchor crossing WGS84=({CROSSING_LAT}, {CROSSING_LON}) -> local=({crossing_x}, {crossing_z})"
    )

    sampler = GsiDemSampler()
    print("[1/2] Sampling GSI DEM1A/DEM5A/DEM5B/DEM10B grids...")

    core_x_min = round(crossing_x - CORE_HALF_SIZE_M, 2)
    core_x_max = round(crossing_x + CORE_HALF_SIZE_M, 2)
    core_z_min = round(crossing_z - CORE_HALF_SIZE_M, 2)
    core_z_max = round(crossing_z + CORE_HALF_SIZE_M, 2)

    core_grid = build_dem_grid(
        sampler,
        core_x_min,
        core_x_max,
        core_z_min,
        core_z_max,
        CORE_STEP_M,
    )
    print(
        f"  Core grid {core_grid['cols']}x{core_grid['rows']} @ {CORE_STEP_M}m: "
        f"land={core_grid['landSamples']}, tp={core_grid['minElevationTpM']}..{core_grid['maxElevationTpM']}m"
    )

    wide_grid = build_dem_grid(
        sampler,
        WIDE_X_MIN,
        WIDE_X_MAX,
        WIDE_Z_MIN,
        WIDE_Z_MAX,
        WIDE_STEP_M,
    )
    print(
        f"  Wide grid {wide_grid['cols']}x{wide_grid['rows']} @ {WIDE_STEP_M}m: "
        f"land={wide_grid['landSamples']}, tp={wide_grid['minElevationTpM']}..{wide_grid['maxElevationTpM']}m"
    )

    island_grid = build_dem_grid(
        sampler,
        ISLAND_X_MIN,
        ISLAND_X_MAX,
        ISLAND_Z_MIN,
        ISLAND_Z_MAX,
        ISLAND_STEP_M,
        decimals=1,
    )
    print(
        f"  Island grid {island_grid['cols']}x{island_grid['rows']} @ {ISLAND_STEP_M}m: "
        f"land={island_grid['landSamples']}, tp={island_grid['minElevationTpM']}..{island_grid['maxElevationTpM']}m"
    )
    print(f"  DEM tile hits by layer: {sampler.layer_hits}")

    landmarks: dict[str, Any] = {}
    for key, (lat, lon) in LANDMARKS_WGS84.items():
        lx, lz = wgs84_to_global_local(lat, lon)
        elev, layer = sampler.sample(lat, lon)
        landmarks[key] = {
            "wgs84": {"lat": lat, "lon": lon},
            "local": {"x": lx, "z": lz},
            "demTpM": elev if elev is not None else 0.0,
            "demLayer": layer,
        }
        print(f"  Landmark {key}: local=({lx}, {lz}) DEM={elev}m ({layer})")

    enoden_tracks = fetch_enoden_polylines()

    bundle = {
        "schemaVersion": "1.0.0",
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "attributions": [
            "国土地理院 地理院タイル (DEM1A / DEM5A / DEM5B / DEM10B)",
            "国土交通省 Project PLATEAU (鎌倉市 2024 / 藤沢市 2025, CC BY 4.0)",
        ],
        "anchorCrossing": {
            "wgs84": {"lat": CROSSING_LAT, "lon": CROSSING_LON},
            "local": {"x": crossing_x, "z": crossing_z},
        },
        "landmarks": landmarks,
        "demLayerHits": sampler.layer_hits,
        "coreDemGrid": core_grid,
        "wideDemGrid": wide_grid,
        "islandDemGrid": island_grid,
        "enodenTracks": enoden_tracks,
    }

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as fh:
        json.dump(bundle, fh, ensure_ascii=False, separators=(",", ":"))
    size_kb = OUT_PATH.stat().st_size / 1024.0
    print(f"Done! Wrote {OUT_PATH.relative_to(REPO_ROOT)} ({size_kb:.1f} KB)")


if __name__ == "__main__":
    main()
