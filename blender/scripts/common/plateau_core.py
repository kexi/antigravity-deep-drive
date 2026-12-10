"""Project PLATEAU 3D Tiles (.b3dm) 取得・3D建築LODモデリング・400m空間分割GLB生成の共通コア。"""

from __future__ import annotations

import collections
import json
import math
import os
import shutil
import struct
import subprocess
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import bpy

# isort: split
# Why not: bpy 単体 wheel では import bpy 後に初めて bmesh / mathutils が sys.modules へ登録されるため。
import bmesh
from mathutils import Vector

from common.scene_utils import clean_scene, resolve_repo_root, resolve_temp_dir

# --- 座標系定数 ---
# 単一グローバル GIS 座標系アンカー (渋谷ストリーム: +X=東, -Z=北)
GLOBAL_ANCHOR_LAT = 35.65722
GLOBAL_ANCHOR_LON = 139.70319
GLOBAL_ANCHOR_X = -750.0
GLOBAL_ANCHOR_Z = 527.6
METERS_PER_DEG_LAT = 110946.0
METERS_PER_DEG_LON = 91188.0

# 東京駅丸の内ローカル回転座標系 (+Z = WNW 284.9°, +X = SSW)
MARUNOUCHI_ORIGIN_LAT = 35.68158
MARUNOUCHI_ORIGIN_LON = 139.76525
MARUNOUCHI_GYOKO_AZIMUTH_DEG = 284.9
MARUNOUCHI_METERS_PER_DEG_LAT = 111320.0
MARUNOUCHI_METERS_PER_DEG_LON = 111320.0 * math.cos(math.radians(MARUNOUCHI_ORIGIN_LAT))

# LOD0 詳細メッシュ内マテリアルスロット定数
MAT_TOWER = 0
MAT_COMMERCIAL = 1
MAT_STOREFRONT = 2
MAT_ALLEY = 3
MAT_ROOF = 4
MAT_ARCH_TRIM = 5
MAT_DARK_FRAME = 6
MAT_PITCHED_ROOF = 7

# LOD1 中距離メッシュ内マテリアルスロット定数
LOD1_MAT_GLASS = 0
LOD1_MAT_COMMERCIAL = 1
LOD1_MAT_ALLEY = 2
LOD1_MAT_ROOF = 3


@dataclass
class BoxExclusion:
    """建物除外用 2D バウンディングボックス（ランドマーク・東京駅・水域等）。"""

    name: str
    min_x: float
    max_x: float
    min_z: float
    max_z: float
    area_overlap_ratio: float = 0.25


@dataclass
class RoadCorridorSpec:
    """道路クリアランス仕様（ポリライン＋クリアランス半径）。"""

    name: str
    radius: float
    points: list[tuple[float, float]]
    curved: bool = False


@dataclass
class DistrictSpec:
    """1地区の PLATEAU 生成設定。"""

    district_id: str
    projection: str  # "global" | "marunouchi"
    bounds: tuple[float, float, float, float]  # (min_x, max_x, min_z, max_z)
    ward_urls: dict[str, str]
    output_glb_name: str
    exclusions: list[BoxExclusion] = field(default_factory=list)
    excluded_gml_names: set[str] = field(default_factory=set)
    road_corridors: list[RoadCorridorSpec] = field(default_factory=list)
    intersections: list[tuple[tuple[float, float], float]] = field(default_factory=list)
    cell_size_m: float = 400.0
    max_shells: int = 3600
    max_far_house_dist_m: float = 135.0
    min_house_area_far_sqm: float = 55.0
    terrain_y_fn: Callable[[float, float], float] | None = None
    extra_clip_fn: Callable[[float, float], bool] | None = None


def ecef_to_latlon(x: float, y: float, z: float) -> tuple[float, float, float]:
    """ECEF 地心直交座標 (m) を WGS84 緯度(度)・経度(度)・楕円体高(m) へ変換する。"""
    a = 6378137.0
    f = 1.0 / 298.257223563
    b = a * (1.0 - f)
    e2 = 1.0 - (b * b) / (a * a)
    ep2 = (a * a) / (b * b) - 1.0
    p = math.hypot(x, y)
    th = math.atan2(a * z, b * p)
    lon = math.atan2(y, x)
    lat = math.atan2(z + ep2 * b * math.sin(th) ** 3, p - e2 * a * math.cos(th) ** 3)
    alt = p / math.cos(lat) - a / math.sqrt(1.0 - e2 * math.sin(lat) ** 2)
    return math.degrees(lat), math.degrees(lon), alt


def wgs84_to_global_local(lat: float, lon: float) -> tuple[float, float]:
    """WGS84 緯度経度を単一グローバル座標系 (+X=東, -Z=北) へ投影する。"""
    east_m = (lon - GLOBAL_ANCHOR_LON) * METERS_PER_DEG_LON
    north_m = (lat - GLOBAL_ANCHOR_LAT) * METERS_PER_DEG_LAT
    return GLOBAL_ANCHOR_X + east_m, GLOBAL_ANCHOR_Z - north_m


def wgs84_to_marunouchi_local(lat: float, lon: float) -> tuple[float, float]:
    """WGS84 緯度経度を東京駅丸の内ローカル回転座標系 (+Z=WNW 284.9°, +X=SSW) へ投影する。"""
    d_east = (lon - MARUNOUCHI_ORIGIN_LON) * MARUNOUCHI_METERS_PER_DEG_LON
    d_north = (lat - MARUNOUCHI_ORIGIN_LAT) * MARUNOUCHI_METERS_PER_DEG_LAT
    az = math.radians(MARUNOUCHI_GYOKO_AZIMUTH_DEG)
    uz_e, uz_n = math.sin(az), math.cos(az)
    ux_e, ux_n = -uz_n, uz_e
    return d_east * ux_e + d_north * ux_n, d_east * uz_e + d_north * uz_n


def point_to_segment_distance(
    px: float, pz: float, ax: float, az: float, bx: float, bz: float
) -> float:
    """点 (px, pz) から 2D 線分 (ax, az)-(bx, bz) への最短ユークリッド距離を返す。"""
    dx = bx - ax
    dz = bz - az
    len_sq = dx * dx + dz * dz
    if len_sq < 1e-6:
        return math.hypot(px - ax, pz - az)
    t = max(0.0, min(1.0, ((px - ax) * dx + (pz - az) * dz) / len_sq))
    return math.hypot(px - (ax + t * dx), pz - (az + t * dz))


def point_to_polyline_distance(px: float, pz: float, points: list[tuple[float, float]]) -> float:
    """点 (px, pz) からポリラインへの最短距離を返す。"""
    min_dist = float("inf")
    for i in range(len(points) - 1):
        ax, az = points[i]
        bx, bz = points[i + 1]
        d = point_to_segment_distance(px, pz, ax, az, bx, bz)
        if d < min_dist:
            min_dist = d
    return min_dist


def _eval_catmull_rom_axis(
    x0: float, x1: float, x2: float, x3: float, dt0: float, dt1: float, dt2: float, w: float
) -> float:
    t1 = ((x1 - x0) / dt0 - (x2 - x0) / (dt0 + dt1) + (x2 - x1) / dt1) * dt1
    t2 = ((x2 - x1) / dt1 - (x3 - x1) / (dt1 + dt2) + (x3 - x2) / dt2) * dt1
    c0 = x1
    c1 = t1
    c2 = -3.0 * x1 + 3.0 * x2 - 2.0 * t1 - t2
    c3 = 2.0 * x1 - 2.0 * x2 + t1 + t2
    return c0 + w * (c1 + w * (c2 + w * c3))


def eval_centripetal_catmull_rom_2d(
    pts: list[tuple[float, float]], steps_per_meter: float = 0.65
) -> list[tuple[float, float]]:
    """Three.js CatmullRomCurve3 相当の 2D 曲線サンプリング。"""
    n = len(pts)
    if n <= 1:
        return list(pts)
    total_len = sum(
        math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(n - 1)
    )
    sample_count = max(16, math.ceil(total_len * steps_per_meter) + 1)
    out: list[tuple[float, float]] = []

    def _dt(a: tuple[float, float], b: tuple[float, float]) -> float:
        return max(1e-4, ((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2) ** 0.25)

    for s in range(sample_count + 1):
        t = s / sample_count
        p = (n - 1) * t
        ip = math.floor(p)
        w = p - ip
        if w == 0.0 and ip == n - 1:
            ip = n - 2
            w = 1.0
        ip = min(max(ip, 0), n - 2)
        p0 = pts[ip - 1] if ip > 0 else (2.0 * pts[0][0] - pts[1][0], 2.0 * pts[0][1] - pts[1][1])
        p1 = pts[ip]
        p2 = pts[ip + 1]
        p3 = (
            pts[ip + 2]
            if ip + 2 < n
            else (2.0 * pts[-1][0] - pts[-2][0], 2.0 * pts[-1][1] - pts[-2][1])
        )
        dt0, dt1, dt2 = _dt(p0, p1), _dt(p1, p2), _dt(p2, p3)
        out.append(
            (
                _eval_catmull_rom_axis(p0[0], p1[0], p2[0], p3[0], dt0, dt1, dt2, w),
                _eval_catmull_rom_axis(p0[1], p1[1], p2[1], p3[1], dt0, dt1, dt2, w),
            )
        )
    return out


def sample_polyline_points(
    pts: list[tuple[float, float]], step_m: float = 3.5, curved: bool = False
) -> list[tuple[float, float]]:
    """直線ポリラインまたは曲線を一定間隔でサンプリングしてディスク列を返す。"""
    if curved:
        return eval_centripetal_catmull_rom_2d(pts, steps_per_meter=1.0 / max(1.0, step_m))
    out: list[tuple[float, float]] = []
    for i in range(len(pts) - 1):
        ax, az = pts[i]
        bx, bz = pts[i + 1]
        seg_len = math.hypot(bx - ax, bz - az)
        steps = max(1, math.ceil(seg_len / step_m))
        for k in range(steps + (1 if i == len(pts) - 2 else 0)):
            t = k / steps
            out.append((ax + (bx - ax) * t, az + (bz - az) * t))
    return out


def dist_point_to_triangle_2d_sq(
    px: float, pz: float, ax: float, az: float, bx: float, bz: float, cx: float, cz: float
) -> float:
    """2D XZ 平面の点 (px, pz) から三角形への最短距離の二乗。"""
    abx, abz = bx - ax, bz - az
    acx, acz = cx - ax, cz - az
    apx, apz = px - ax, pz - az
    d1 = abx * apx + abz * apz
    d2 = acx * apx + acz * apz
    if d1 <= 0.0 and d2 <= 0.0:
        return apx * apx + apz * apz
    bpx, bpz = px - bx, pz - bz
    d3 = abx * bpx + abz * bpz
    d4 = acx * bpx + acz * bpz
    if d3 >= 0.0 and d4 <= d3:
        return bpx * bpx + bpz * bpz
    vc = d1 * d4 - d3 * d2
    if vc <= 0.0 and d1 >= 0.0 and d3 <= 0.0:
        v = d1 / max(1e-12, d1 - d3)
        rx, rz = ax + v * abx - px, az + v * abz - pz
        return rx * rx + rz * rz
    cpx, cpz = px - cx, pz - cz
    d5 = abx * cpx + abz * cpz
    d6 = acx * cpx + acz * cpz
    if d6 >= 0.0 and d5 <= d6:
        return cpx * cpx + cpz * cpz
    vb = d5 * d2 - d1 * d6
    if vb <= 0.0 and d2 >= 0.0 and d6 <= 0.0:
        w = d2 / max(1e-12, d2 - d6)
        rx, rz = ax + w * acx - px, az + w * acz - pz
        return rx * rx + rz * rz
    va = d3 * d6 - d5 * d4
    if va <= 0.0 and (d4 - d3) >= 0.0 and (d5 - d6) >= 0.0:
        w = (d4 - d3) / max(1e-12, (d4 - d3) + (d5 - d6))
        rx, rz = bx + w * (cx - bx) - px, bz + w * (cz - bz) - pz
        return rx * rx + rz * rz
    denom = 1.0 / max(1e-12, va + vb + vc)
    v = vb * denom
    w = vc * denom
    rx, rz = ax + abx * v + acx * w - px, az + abz * v + acz * w - pz
    return rx * rx + rz * rz


def _uf_find(parent: list[int], x: int) -> int:
    while parent[x] != x:
        parent[x] = parent[parent[x]]
        x = parent[x]
    return x


def partition_connected_shells(polys: list, mesh_verts) -> list[list]:
    """量子化座標で Union-Find 連結シェル分割を行う。"""
    poly_vgroups: dict[int, int] = {}
    qkey_to_rep: dict[tuple[int, int, int], int] = {}
    parent: list[int] = []
    for p in polys:
        first_rep = -1
        for vi in p.vertices:
            co = mesh_verts[vi].co
            qkey = (round(co.x * 20.0), round(co.y * 20.0), round(co.z * 20.0))
            rep = qkey_to_rep.get(qkey)
            if rep is None:
                rep = len(parent)
                parent.append(rep)
                qkey_to_rep[qkey] = rep
            if first_rep < 0:
                first_rep = rep
            else:
                ra = _uf_find(parent, first_rep)
                rb = _uf_find(parent, rep)
                if ra != rb:
                    parent[rb] = ra
        poly_vgroups[p.index] = first_rep
    shell_polys = collections.defaultdict(list)
    for p in polys:
        root = _uf_find(parent, poly_vgroups[p.index])
        shell_polys[root].append(p)
    return list(shell_polys.values())


def _create_pbr_mat(
    name: str,
    base_color: tuple[float, float, float, float],
    roughness: float = 0.4,
    metallic: float = 0.1,
    image_rel_path: str | None = None,
    use_vertex_color: bool = False,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = base_color
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic

    if image_rel_path:
        repo_root = resolve_repo_root(__file__)
        full_img_path = repo_root / image_rel_path.lstrip("/")
        if full_img_path.exists():
            tex_node = mat.node_tree.nodes.new(type="ShaderNodeTexImage")
            tex_node.image = bpy.data.images.load(str(full_img_path))
            if use_vertex_color:
                vcol_node = mat.node_tree.nodes.new(type="ShaderNodeVertexColor")
                vcol_node.layer_name = "Col"
                mix_node = mat.node_tree.nodes.new(type="ShaderNodeMix")
                mix_node.data_type = "RGBA"
                mix_node.blend_type = "MULTIPLY"
                mix_node.inputs["Factor"].default_value = 1.0
                mat.node_tree.links.new(tex_node.outputs["Color"], mix_node.inputs[6])
                mat.node_tree.links.new(vcol_node.outputs["Color"], mix_node.inputs[7])
                mat.node_tree.links.new(mix_node.outputs[2], bsdf.inputs["Base Color"])
            else:
                mat.node_tree.links.new(tex_node.outputs["Color"], bsdf.inputs["Base Color"])
    return mat


def setup_plateau_materials() -> dict[str, object]:
    """LOD0/LOD1/LOD2 共有 PBR マテリアル群を構築する。"""
    mat_tower = _create_pbr_mat(
        "PlateauGlassTower",
        (0.88, 0.90, 0.94, 1.0),
        roughness=0.22,
        metallic=0.48,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod0_glass.jpg",
    )
    mat_commercial = _create_pbr_mat(
        "PlateauCommercialFacade",
        (0.94, 0.94, 0.94, 1.0),
        roughness=0.48,
        metallic=0.18,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod0_commercial.jpg",
    )
    mat_storefront = _create_pbr_mat(
        "PlateauStorefrontMat",
        (0.96, 0.95, 0.92, 1.0),
        roughness=0.34,
        metallic=0.20,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod0_storefront.jpg",
    )
    mat_alley = _create_pbr_mat(
        "PlateauAlleyCommercial",
        (0.96, 0.94, 0.92, 1.0),
        roughness=0.52,
        metallic=0.12,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod0_alley.jpg",
    )
    mat_roof = _create_pbr_mat(
        "PlateauRooftop",
        (0.90, 0.90, 0.92, 1.0),
        roughness=0.82,
        metallic=0.08,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod0_roof.jpg",
    )
    mat_arch_trim = _create_pbr_mat(
        "PlateauArchTrim", (0.58, 0.59, 0.61, 1.0), roughness=0.40, metallic=0.26
    )
    mat_dark_frame = _create_pbr_mat(
        "PlateauDarkFrame", (0.13, 0.15, 0.19, 1.0), roughness=0.36, metallic=0.52
    )
    mat_pitched_roof = _create_pbr_mat(
        "PlateauPitchedRoof",
        (0.92, 0.92, 0.94, 1.0),
        roughness=0.76,
        metallic=0.06,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod0_pitched_roof.jpg",
    )

    mat_mid_glass = _create_pbr_mat(
        "PlateauMidGlass",
        (1.0, 1.0, 1.0, 1.0),
        roughness=0.30,
        metallic=0.38,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod1_glass.jpg",
        use_vertex_color=True,
    )
    mat_mid_commercial = _create_pbr_mat(
        "PlateauMidCommercial",
        (1.0, 1.0, 1.0, 1.0),
        roughness=0.52,
        metallic=0.16,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod1_commercial.jpg",
        use_vertex_color=True,
    )
    mat_mid_alley = _create_pbr_mat(
        "PlateauMidAlley",
        (1.0, 1.0, 1.0, 1.0),
        roughness=0.56,
        metallic=0.10,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod1_alley.jpg",
        use_vertex_color=True,
    )
    mat_mid_roof = _create_pbr_mat(
        "PlateauMidRoof",
        (1.0, 1.0, 1.0, 1.0),
        roughness=0.84,
        metallic=0.06,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod1_roof.jpg",
        use_vertex_color=True,
    )

    mat_proxy = _create_pbr_mat(
        "PlateauLod2Proxy",
        (1.0, 1.0, 1.0, 1.0),
        roughness=0.68,
        metallic=0.14,
        image_rel_path="apps/web/public/textures/shibuya/plateau_lod2_proxy.jpg",
        use_vertex_color=True,
    )

    return {
        "lod0": [
            mat_tower,
            mat_commercial,
            mat_storefront,
            mat_alley,
            mat_roof,
            mat_arch_trim,
            mat_dark_frame,
            mat_pitched_roof,
        ],
        "lod1": [mat_mid_glass, mat_mid_commercial, mat_mid_alley, mat_mid_roof],
        "lod2": mat_proxy,
    }


def _download_bytes(url: str) -> bytes:
    """HTTPS URL からバイト列を取得する（システム /usr/bin/curl をフォールバック使用）。"""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=45) as res:
            return res.read()
    except Exception:
        curl_bin = "/usr/bin/curl" if os.path.exists("/usr/bin/curl") else "curl"
        return subprocess.check_output([curl_bin, "-fsSL", url], timeout=45)


def fetch_json_cached(url: str, cache_path: Path) -> dict:
    """tileset.json 等をキャッシュ付きで取得してパースする。"""
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    if cache_path.exists():
        return json.loads(cache_path.read_text(encoding="utf-8"))
    raw = _download_bytes(url)
    cache_path.write_bytes(raw)
    return json.loads(raw.decode("utf-8"))


def collect_tileset_leaf_tiles(
    node: dict, out: list[tuple[str, tuple[float, float, float, float]]]
) -> None:
    """3D Tiles tileset.json ツリーからリーフタイル URI と WGS84 境界(度) を抽出する。"""
    children = node.get("children") or []
    content = node.get("content") or {}
    uri = content.get("uri") or content.get("url")
    region = node.get("boundingVolume", {}).get("region")
    if not children and uri and region and len(region) >= 4:
        w, s, e, n = (math.degrees(v) for v in region[:4])
        out.append((uri, (w, s, e, n)))
        return
    for ch in children:
        collect_tileset_leaf_tiles(ch, out)


def prepare_b3dm_and_extract_glb(
    base_url: str, uri: str, cache_key: str, cache_dir: Path
) -> tuple[str, dict]:
    """b3dm を取得・キャッシュし、CESIUM_RTC を除去した互換 GLB と BatchTable メタを抽出する。"""
    cache_dir.mkdir(parents=True, exist_ok=True)
    b3dm_path = cache_dir / f"{cache_key}.b3dm"
    glb_path = cache_dir / f"{cache_key}.glb"
    meta_path = cache_dir / f"{cache_key}_meta.json"

    if glb_path.exists() and meta_path.exists():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if "gml_ids" in meta and isinstance(meta.get("heights"), list):
            return str(glb_path), meta

    if not b3dm_path.exists():
        tile_url = f"{base_url.rstrip('/')}/{uri.lstrip('/')}"
        b3dm_path.write_bytes(_download_bytes(tile_url))

    data = b3dm_path.read_bytes()
    _magic, _ver, _byte_len, ft_json_len, ft_bin_len, bt_json_len, bt_bin_len = struct.unpack(
        "<4sIIIIII", data[:28]
    )
    bt_start = 28 + ft_json_len + ft_bin_len
    bt_raw = data[bt_start : bt_start + bt_json_len].decode("utf-8").rstrip("\x00").strip()
    bt_json = json.loads(bt_raw) if bt_raw else {}
    bt_bin = data[bt_start + bt_json_len : bt_start + bt_json_len + bt_bin_len]
    glb_start = bt_start + bt_json_len + bt_bin_len
    glb_data = data[glb_start:]

    g_magic, g_ver, _g_len = struct.unpack("<4sII", glb_data[:12])
    c_len, c_type = struct.unpack("<I4s", glb_data[12:20])
    gltf = json.loads(glb_data[20 : 20 + c_len].decode("utf-8"))
    rtc_center = gltf.get("extensions", {}).get("CESIUM_RTC", {}).get("center", [0, 0, 0])

    gml_ids = bt_json.get("gml_id", [])
    if not isinstance(gml_ids, list):
        gml_ids = []
    bldg_count = len(gml_ids)

    def _resolve_bt_array(key: str, default_val: object) -> list:
        val = bt_json.get(key)
        if isinstance(val, list):
            return val
        if isinstance(val, dict) and bldg_count > 0:
            byte_off = int(val.get("byteOffset", 0))
            comp = val.get("componentType", "DOUBLE")
            fmt_map = {
                "DOUBLE": ("<d", 8),
                "FLOAT": ("<f", 4),
                "INT": ("<i", 4),
                "SHORT": ("<h", 2),
            }
            if comp in fmt_map and byte_off + bldg_count * fmt_map[comp][1] <= len(bt_bin):
                fmt, step = fmt_map[comp]
                return [
                    struct.unpack_from(fmt, bt_bin, byte_off + i * step)[0]
                    for i in range(bldg_count)
                ]
        return [default_val] * bldg_count

    meta = {
        "tile": cache_key,
        "rtc_center": rtc_center,
        "bldg_count": bldg_count,
        "gml_ids": gml_ids,
        "building_ids": _resolve_bt_array("uro:BuildingIDAttribute_uro:buildingID", None),
        "heights": _resolve_bt_array("bldg:measuredHeight", 0),
        "names": _resolve_bt_array("gml:name", None),
        "usages": _resolve_bt_array("bldg:usage", None),
        "storeys": _resolve_bt_array("bldg:storeysAboveGround", None),
    }

    gltf["extensionsRequired"] = [
        e for e in gltf.get("extensionsRequired", []) if e != "CESIUM_RTC"
    ]
    gltf["extensionsUsed"] = [e for e in gltf.get("extensionsUsed", []) if e != "CESIUM_RTC"]
    bin_data = glb_data[20 + c_len :]
    new_json_bytes = json.dumps(gltf).encode("utf-8")
    while len(new_json_bytes) % 4 != 0:
        new_json_bytes += b" "

    new_glb = struct.pack("<4sII", g_magic, g_ver, 12 + 8 + len(new_json_bytes) + len(bin_data))
    new_glb += struct.pack("<I4s", len(new_json_bytes), c_type)
    new_glb += new_json_bytes
    new_glb += bin_data

    glb_path.write_bytes(new_glb)
    meta_path.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    return str(glb_path), meta


def _add_wall_bar(
    bm: bmesh.types.BMesh,
    cid: int,
    cid_layer,
    uv_layer,
    ax: float,
    ay: float,
    bx: float,
    by: float,
    nx: float,
    ny: float,
    z0: float,
    z1: float,
    d_in: float,
    d_out: float,
    mat_idx: int,
    u_scale: float = 4.0,
    v_scale: float = 4.0,
    u_range: tuple[float, float] | None = None,
    v_range: tuple[float, float] | None = None,
    allow_skirt: bool = False,
    cap_top: bool = True,
    cap_bottom: bool = True,
    cap_sides: bool = True,
) -> None:
    if z1 <= z0 + 0.04 or d_out <= d_in + 0.02:
        return
    tx, ty = -ny, nx
    if (bx - ax) * tx + (by - ay) * ty < 0.0:
        ax, ay, bx, by = bx, by, ax, ay
    seg_len = math.hypot(bx - ax, by - ay)
    if seg_len < 0.08:
        return

    z0_safe = z0 if allow_skirt else max(0.0, z0)
    z1_safe = max(z0_safe + 0.05, z1)

    p0_out = Vector((ax + nx * d_out, ay + ny * d_out, z0_safe))
    p1_out = Vector((bx + nx * d_out, by + ny * d_out, z0_safe))
    p0_in = Vector((ax + nx * d_in, ay + ny * d_in, z0_safe))
    p1_in = Vector((bx + nx * d_in, by + ny * d_in, z0_safe))

    q0_out = Vector((p0_out.x, p0_out.y, z1_safe))
    q1_out = Vector((p1_out.x, p1_out.y, z1_safe))
    q0_in = Vector((p0_in.x, p0_in.y, z1_safe))
    q1_in = Vector((p1_in.x, p1_in.y, z1_safe))

    b0 = bm.verts.new(p0_out)
    b1 = bm.verts.new(p1_out)
    t1 = bm.verts.new(q1_out)
    t0 = bm.verts.new(q0_out)
    b0_i = bm.verts.new(p0_in)
    b1_i = bm.verts.new(p1_in)
    t1_i = bm.verts.new(q1_in)
    t0_i = bm.verts.new(q0_in)

    u0_uv, u1_uv = u_range if u_range is not None else (0.0, max(0.1, seg_len / u_scale))
    v0_uv, v1_uv = (
        v_range if v_range is not None else (0.0, max(0.1, (z1_safe - z0_safe) / v_scale))
    )
    u_len = u1_uv - u0_uv
    d_len = max(0.05, (d_out - d_in) / u_scale)

    def _make_quad(vs: list[bmesh.types.BMVert], uvs: list[tuple[float, float]]) -> None:
        try:
            nf = bm.faces.new(vs)
            nf[cid_layer] = cid
            nf.material_index = mat_idx
            for lp, uv_val in zip(nf.loops, uvs, strict=True):
                lp[uv_layer].uv = uv_val
        except Exception:
            pass

    _make_quad([b0, b1, t1, t0], [(u0_uv, v0_uv), (u1_uv, v0_uv), (u1_uv, v1_uv), (u0_uv, v1_uv)])
    if cap_top:
        _make_quad([t0, t1, t1_i, t0_i], [(0.0, 0.0), (u_len, 0.0), (u_len, d_len), (0.0, d_len)])
    if cap_bottom:
        _make_quad([b0_i, b1_i, b1, b0], [(0.0, 0.0), (u_len, 0.0), (u_len, d_len), (0.0, d_len)])
    if cap_sides:
        _make_quad(
            [b1, b1_i, t1_i, t1], [(0.0, v0_uv), (d_len, v0_uv), (d_len, v1_uv), (0.0, v1_uv)]
        )
        _make_quad(
            [b0_i, b0, t0, t0_i], [(0.0, v0_uv), (d_len, v0_uv), (d_len, v1_uv), (0.0, v1_uv)]
        )


def _add_axis_box(
    bm: bmesh.types.BMesh,
    cid: int,
    cid_layer,
    uv_layer,
    cx: float,
    cy: float,
    w: float,
    d: float,
    z0: float,
    z1: float,
    mat_side: int,
    mat_top: int,
) -> None:
    if w < 0.08 or d < 0.08 or z1 <= z0 + 0.05:
        return
    z0_s = max(0.20, z0)
    z1_s = max(z0_s + 0.05, z1)
    hw, hd = w * 0.5, d * 0.5
    vb = [
        bm.verts.new(Vector((cx - hw, cy - hd, z0_s))),
        bm.verts.new(Vector((cx + hw, cy - hd, z0_s))),
        bm.verts.new(Vector((cx + hw, cy + hd, z0_s))),
        bm.verts.new(Vector((cx - hw, cy + hd, z0_s))),
    ]
    vt = [
        bm.verts.new(Vector((cx - hw, cy - hd, z1_s))),
        bm.verts.new(Vector((cx + hw, cy - hd, z1_s))),
        bm.verts.new(Vector((cx + hw, cy + hd, z1_s))),
        bm.verts.new(Vector((cx - hw, cy + hd, z1_s))),
    ]
    bh = z1_s - z0_s
    for i in range(4):
        ni = (i + 1) % 4
        elen = (vb[ni].co - vb[i].co).length
        try:
            fs = bm.faces.new([vb[i], vb[ni], vt[ni], vt[i]])
            fs[cid_layer] = cid
            fs.material_index = mat_side
            uvs = [(0.0, 0.0), (elen / 4.0, 0.0), (elen / 4.0, bh / 4.0), (0.0, bh / 4.0)]
            for lp, uv_val in zip(fs.loops, uvs, strict=True):
                lp[uv_layer].uv = uv_val
        except Exception:
            pass
    try:
        ft = bm.faces.new([vt[0], vt[1], vt[2], vt[3]])
        ft[cid_layer] = cid
        ft.material_index = mat_top
        for lp in ft.loops:
            lp[uv_layer].uv = (lp.vert.co.x / 4.0, -lp.vert.co.y / 4.0)
    except Exception:
        pass


def _fit_oriented_rect(
    poly_xy: list[tuple[float, float]], poly_area: float
) -> list[tuple[float, float]] | None:
    n = len(poly_xy)
    if n < 4 or n > 8:
        return None
    if n == 4:
        return poly_xy
    best_rect = None
    best_area = float("inf")
    for i in range(n):
        x0, y0 = poly_xy[i]
        x1, y1 = poly_xy[(i + 1) % n]
        dx, dy = x1 - x0, y1 - y0
        elen = math.hypot(dx, dy)
        if elen < 0.8:
            continue
        ux, uy = dx / elen, dy / elen
        vx, vy = -uy, ux
        us = [px * ux + py * uy for px, py in poly_xy]
        vs = [px * vx + py * vy for px, py in poly_xy]
        u0, u1 = min(us), max(us)
        v0, v1 = min(vs), max(vs)
        obb_area = (u1 - u0) * (v1 - v0)
        if obb_area < best_area:
            best_area = obb_area
            best_rect = [
                (u0 * ux + v0 * vx, u0 * uy + v0 * vy),
                (u1 * ux + v0 * vx, u1 * uy + v0 * vy),
                (u1 * ux + v1 * vx, u1 * uy + v1 * vy),
                (u0 * ux + v1 * vx, u0 * uy + v1 * vy),
            ]
    if best_rect is None or best_area <= 1e-3 or (poly_area / best_area) < 0.72:
        return None
    return best_rect


def _add_pitched_roof_on_quad(
    bm: bmesh.types.BMesh,
    cid: int,
    cid_layer,
    uv_layer,
    corners_xy: list[tuple[float, float]],
    z_base: float,
    mat_roof: int,
) -> None:
    if len(corners_xy) != 4:
        return
    signed_area = sum(
        corners_xy[i][0] * corners_xy[(i + 1) % 4][1]
        - corners_xy[(i + 1) % 4][0] * corners_xy[i][1]
        for i in range(4)
    )
    pts = list(corners_xy) if signed_area > 0.0 else list(reversed(corners_xy))
    e01 = math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1])
    e12 = math.hypot(pts[2][0] - pts[1][0], pts[2][1] - pts[1][1])
    if min(e01, e12) < 2.8 or max(e01, e12) > 18.0:
        return
    if e12 > e01:
        pts = [pts[1], pts[2], pts[3], pts[0]]
        e01, e12 = e12, e01

    cx = sum(p[0] for p in pts) * 0.25
    cy = sum(p[1] for p in pts) * 0.25
    eaves = []
    for px, py in pts:
        vx, vy = px - cx, py - cy
        vl = math.hypot(vx, vy)
        scale = (vl + 0.18) / max(1e-4, vl)
        eaves.append((cx + vx * scale, cy + vy * scale))

    m0x, m0y = 0.5 * (eaves[0][0] + eaves[3][0]), 0.5 * (eaves[0][1] + eaves[3][1])
    m1x, m1y = 0.5 * (eaves[1][0] + eaves[2][0]), 0.5 * (eaves[1][1] + eaves[2][1])
    r0x, r0y = m0x + (m1x - m0x) * 0.22, m0y + (m1y - m0y) * 0.22
    r1x, r1y = m1x + (m0x - m1x) * 0.22, m1y + (m0y - m1y) * 0.22
    ridge_h = min(2.3, max(1.0, e12 * 0.26))
    zb = max(0.25, z_base)
    zt = zb + ridge_h

    ve = [bm.verts.new(Vector((ex, ey, zb))) for ex, ey in eaves]
    vr0 = bm.verts.new(Vector((r0x, r0y, zt)))
    vr1 = bm.verts.new(Vector((r1x, r1y, zt)))

    for sl in [
        [ve[0], ve[1], vr1, vr0],
        [ve[1], ve[2], vr1],
        [ve[2], ve[3], vr0, vr1],
        [ve[3], ve[0], vr0],
    ]:
        try:
            sf = bm.faces.new(sl)
            sf[cid_layer] = cid
            sf.material_index = mat_roof
            sf.normal_update()
            origin_v = sl[0].co
            e_vec = sl[1].co - origin_v
            if e_vec.length > 1e-4:
                e_dir = e_vec.normalized()
                s_dir = sf.normal.cross(e_dir)
                if s_dir.length > 1e-4:
                    s_dir.normalize()
                    for lp in sf.loops:
                        rel = lp.vert.co - origin_v
                        lp[uv_layer].uv = (rel.dot(e_dir) / 4.2, rel.dot(s_dir) / 4.2)
                    continue
            for lp in sf.loops:
                lp[uv_layer].uv = (lp.vert.co.x / 4.2, lp.vert.co.y / 4.2)
        except Exception:
            pass


def assign_integer_bay_wall_uvs(
    bm: bmesh.types.BMesh,
    cid_layer,
    uv_layer,
    comp_info: dict[int, tuple[float, float, float, float]],
) -> dict[int, list[tuple[float, float, float, float, float, float, float, float, int, int, int]]]:
    """外壁面へ整数窓スパン・整数階高 UV を割り当て、3D 造形用の壁セグメント情報を返す。"""
    wall_segments_by_cid: dict[
        int, list[tuple[float, float, float, float, float, float, float, float, int, int, int]]
    ] = collections.defaultdict(list)

    for f in bm.faces:
        fcid = f[cid_layer]
        if fcid <= 0 or fcid not in comp_info or abs(f.normal.z) >= 0.25:
            continue
        nx, ny = f.normal.x, f.normal.y
        n_len = math.hypot(nx, ny)
        if n_len < 0.5:
            continue
        nx /= n_len
        ny /= n_len
        tx, ty = -ny, nx

        _zb, bldg_h, _bcx, _bcy = comp_info[fcid]
        if bldg_h < 24.0:
            target_bay_w, target_floor_h = 2.15, 2.85
        elif bldg_h < 46.0:
            target_bay_w, target_floor_h = 2.25, 3.05
        else:
            target_bay_w, target_floor_h = 2.40, 3.35

        coords = [v.co for v in f.verts]
        ts = [c.x * tx + c.y * ty for c in coords]
        zs = [c.z for c in coords]
        t_min, t_max = min(ts), max(ts)
        z_min, z_max = min(zs), max(zs)
        wlen = t_max - t_min
        wh = z_max - z_min
        if wlen < 0.08 or wh < 0.08:
            continue

        n_bays = max(1, round(wlen / target_bay_w))
        n_floors = max(1, round(wh / target_floor_h))
        u_total = n_bays * 0.25
        v_total = n_floors * 0.25
        u_bay_shift = (fcid % 4) * 0.25
        v_floor_shift = ((fcid // 4) % 4) * 0.25

        for lp in f.loops:
            co = lp.vert.co
            u_norm = (co.x * tx + co.y * ty - t_min) / wlen
            v_norm = (co.z - z_min) / wh
            lp[uv_layer].uv = (u_bay_shift + u_norm * u_total, v_floor_shift + v_norm * v_total)

        if wh >= 1.2 and wlen >= 2.6:
            projs = [(c.x * tx + c.y * ty, c.x, c.y) for c in coords]
            min_p = min(projs, key=lambda item: item[0])
            max_p = max(projs, key=lambda item: item[0])
            wall_segments_by_cid[fcid].append(
                (
                    min_p[1],
                    min_p[2],
                    max_p[1],
                    max_p[2],
                    nx,
                    ny,
                    z_min,
                    z_max,
                    f.material_index,
                    n_bays,
                    n_floors,
                )
            )
    return wall_segments_by_cid


def add_foundation_skirts(
    bm: bmesh.types.BMesh,
    cid_layer,
    uv_layer,
    wall_segments_by_cid: dict[
        int, list[tuple[float, float, float, float, float, float, float, float, int, int, int]]
    ],
    mat_idx: int,
    skirt_depth: float = -0.8,
    col_layer=None,
    skirt_col: tuple[float, float, float, float] = (0.38, 0.40, 0.43, 1.0),
) -> None:
    """基礎スカートを追加して地面接地ギャップを防ぐ。"""
    for cid, walls in wall_segments_by_cid.items():
        for ax, ay, bx, by, nx, ny, z_lo, _z_hi, _mw, _nb, _nf in walls:
            if z_lo > 0.25:
                continue
            tx, ty = -ny, nx
            if (bx - ax) * tx + (by - ay) * ty < 0.0:
                ax, ay, bx, by = bx, by, ax, ay
            v0 = bm.verts.new(Vector((ax, ay, skirt_depth)))
            v1 = bm.verts.new(Vector((bx, by, skirt_depth)))
            v2 = bm.verts.new(Vector((bx, by, 0.08)))
            v3 = bm.verts.new(Vector((ax, ay, 0.08)))
            try:
                sf = bm.faces.new([v0, v1, v2, v3])
                sf[cid_layer] = cid
                sf.material_index = mat_idx
                for lp in sf.loops:
                    lp[uv_layer].uv = (0.006, 0.006)
                    if col_layer is not None:
                        lp[col_layer] = skirt_col
            except Exception:
                pass


def sculpt_buildings_lod0(
    bm: bmesh.types.BMesh,
    cid_layer,
    uv_layer,
    comp_info: dict[int, tuple[float, float, float, float]],
    comp_roof_faces: dict[int, list[tuple[float, float, float, float, float]]],
    wall_segments_by_cid: dict[
        int, list[tuple[float, float, float, float, float, float, float, float, int, int, int]]
    ],
    skirt_depth: float = -0.8,
    add_minor_details: bool = True,
) -> int:
    """LOD0 建築物へ整数スパン同期の 3D 建築ディテール（1F店舗・庇・スパンドレル・マリオン・屋上ペントハウス・寄棟屋根）を造形する。"""
    poly_roof_by_cid: dict[int, tuple[float, float, list[tuple[float, float]]]] = {}
    true_top_z_by_cid: dict[int, float] = {}

    for f in list(bm.faces):
        fcid = f[cid_layer]
        if fcid <= 0 or fcid not in comp_info:
            continue
        f_max_z = max(v.co.z for v in f.verts)
        if f_max_z > true_top_z_by_cid.get(fcid, 0.0):
            true_top_z_by_cid[fcid] = f_max_z
        if f.normal.z > 0.94 and 4 <= len(f.verts) <= 8:
            area = f.calc_area()
            prev = poly_roof_by_cid.get(fcid)
            if prev is None or area > prev[0]:
                fc = f.calc_center_median()
                poly_roof_by_cid[fcid] = (area, fc.z, [(v.co.x, v.co.y) for v in f.verts])

    pitched_roof_count = 0
    for cid, (_z_base, bldg_h, _b_cx, _b_cy) in comp_info.items():
        walls = wall_segments_by_cid.get(cid, [])
        if not walls:
            continue

        true_top_z = max(true_top_z_by_cid.get(cid, bldg_h), 1.0)
        pro = poly_roof_by_cid.get(cid)
        pitched_corners = (
            _fit_oriented_rect(pro[2], pro[0])
            if (
                pro is not None
                and 3.2 <= true_top_z <= 10.5
                and 18.0 <= pro[0] <= 175.0
                and abs(pro[1] - true_top_z) <= 1.2
            )
            else None
        )
        if pitched_corners is not None and pro is not None:
            _add_pitched_roof_on_quad(
                bm, cid, cid_layer, uv_layer, pitched_corners, pro[1], MAT_PITCHED_ROOF
            )
            pitched_roof_count += 1
            if add_minor_details:
                for ax, ay, bx, by, nx, ny, z_lo, z_hi, _mat_w, _nb, _nf in walls:
                    wlen = math.hypot(bx - ax, by - ay)
                    if wlen >= 4.2 and z_lo <= 0.5 and z_hi >= 3.4:
                        _add_wall_bar(
                            bm,
                            cid,
                            cid_layer,
                            uv_layer,
                            ax,
                            ay,
                            bx,
                            by,
                            nx,
                            ny,
                            2.85,
                            3.12,
                            -0.04,
                            0.24,
                            MAT_DARK_FRAME,
                            cap_sides=False,
                        )
            continue

        is_high_rise = true_top_z >= 36.0
        is_mid_rise = 15.0 <= true_top_z < 36.0
        is_commercial_low = 7.5 <= true_top_z < 15.0

        for ax, ay, bx, by, nx, ny, z_lo, z_hi, mat_w, n_bays, n_floors in walls:
            wlen = math.hypot(bx - ax, by - ay)
            wh = z_hi - z_lo
            is_true_roof_edge = abs(z_hi - true_top_z) <= 0.35
            if wh < 3.0 and not is_true_roof_edge:
                continue

            exact_floor_h = wh / max(1, n_floors)
            exact_bay_w = wlen / max(1, n_bays)
            is_tower_glass = mat_w == MAT_TOWER
            trim_primary = MAT_DARK_FRAME if is_tower_glass else MAT_ARCH_TRIM
            trim_canopy = MAT_DARK_FRAME if (is_tower_glass or cid % 2 == 0) else MAT_ARCH_TRIM
            ux, uy = (bx - ax) / wlen, (by - ay) / wlen

            canopy_z0 = round(max(2.75, min(3.85, exact_floor_h - 0.12)), 2)
            canopy_z1 = canopy_z0 + (0.38 if is_high_rise else 0.32)
            if z_lo <= 0.6 and z_hi >= 6.8 and wlen >= 3.2:
                canopy_out = 0.31 if wlen >= 4.5 else 0.24
                _add_wall_bar(
                    bm,
                    cid,
                    cid_layer,
                    uv_layer,
                    ax,
                    ay,
                    bx,
                    by,
                    nx,
                    ny,
                    canopy_z0,
                    canopy_z1,
                    -0.05,
                    canopy_out,
                    trim_canopy,
                )
                if wlen >= 4.2 and add_minor_details:
                    _add_wall_bar(
                        bm,
                        cid,
                        cid_layer,
                        uv_layer,
                        ax,
                        ay,
                        bx,
                        by,
                        nx,
                        ny,
                        skirt_depth,
                        0.42,
                        -0.04,
                        0.14,
                        MAT_DARK_FRAME,
                        allow_skirt=True,
                        cap_bottom=False,
                        cap_sides=False,
                    )
                if (is_high_rise or is_mid_rise or is_commercial_low) and wlen >= 4.4:
                    shop_span = max(2.0, wlen - 0.84)
                    n_shops = max(1, round(shop_span / 2.65))
                    _add_wall_bar(
                        bm,
                        cid,
                        cid_layer,
                        uv_layer,
                        ax + ux * 0.42,
                        ay + uy * 0.42,
                        bx - ux * 0.42,
                        by - uy * 0.42,
                        nx,
                        ny,
                        0.38,
                        canopy_z0,
                        -0.02,
                        0.06,
                        MAT_STOREFRONT,
                        u_range=(0.0, n_shops * 0.25),
                        v_range=(0.06, 0.96),
                        allow_skirt=False,
                        cap_top=False,
                        cap_bottom=False,
                        cap_sides=False,
                    )
                if wlen >= 5.2 and (is_high_rise or is_mid_rise) and add_minor_details:
                    pw_col = 0.46
                    for start_d in (0.0, wlen - pw_col):
                        p0x, p0y = ax + ux * start_d, ay + uy * start_d
                        p1x, p1y = p0x + ux * pw_col, p0y + uy * pw_col
                        _add_wall_bar(
                            bm,
                            cid,
                            cid_layer,
                            uv_layer,
                            p0x,
                            p0y,
                            p1x,
                            p1y,
                            nx,
                            ny,
                            skirt_depth,
                            canopy_z0,
                            -0.04,
                            0.22,
                            MAT_ARCH_TRIM,
                            allow_skirt=True,
                            cap_top=False,
                            cap_bottom=False,
                        )

            if is_true_roof_edge and true_top_z >= 7.5:
                parapet_h = 1.15 if is_high_rise else (0.90 if is_mid_rise else 0.72)
                c_ext = 0.14
                _add_wall_bar(
                    bm,
                    cid,
                    cid_layer,
                    uv_layer,
                    ax - ux * c_ext,
                    ay - uy * c_ext,
                    bx + ux * c_ext,
                    by + uy * c_ext,
                    nx,
                    ny,
                    z_hi - 0.05,
                    z_hi + parapet_h,
                    -0.30,
                    0.14,
                    MAT_ARCH_TRIM if (is_high_rise or is_mid_rise) else MAT_DARK_FRAME,
                    cap_bottom=False,
                )
                if (
                    is_high_rise or is_mid_rise or (is_commercial_low and wlen >= 4.2)
                ) and add_minor_details:
                    c_ext_corn = 0.24
                    _add_wall_bar(
                        bm,
                        cid,
                        cid_layer,
                        uv_layer,
                        ax - ux * c_ext_corn,
                        ay - uy * c_ext_corn,
                        bx + ux * c_ext_corn,
                        by + uy * c_ext_corn,
                        nx,
                        ny,
                        z_hi - 0.44,
                        z_hi - 0.04,
                        -0.04,
                        0.26,
                        trim_primary,
                        cap_sides=False,
                    )

            if wh < 3.0 or not add_minor_details:
                continue

            if (is_high_rise or is_mid_rise) and wlen >= 4.2 and wh >= 11.0 and n_floors >= 4:
                floors_per_band = 3 if is_high_rise else 2
                ledge_thick = 0.36 if is_high_rise else 0.28
                ledge_out = 0.26 if is_high_rise else 0.22
                band_count = 0
                for fk in range(floors_per_band, n_floors, floors_per_band):
                    z_band = z_lo + fk * exact_floor_h
                    if z_band <= canopy_z1 + 0.8 or z_band >= z_hi - 1.2:
                        continue
                    _add_wall_bar(
                        bm,
                        cid,
                        cid_layer,
                        uv_layer,
                        ax,
                        ay,
                        bx,
                        by,
                        nx,
                        ny,
                        z_band - ledge_thick * 0.5,
                        z_band + ledge_thick * 0.5,
                        -0.04,
                        ledge_out,
                        trim_primary,
                        cap_sides=False,
                    )
                    band_count += 1
                    if band_count >= 5:
                        break

            if is_high_rise and wlen >= 6.4 and wh >= 18.0 and n_bays >= 3:
                m_z0 = max(z_lo + 0.25, canopy_z1 if z_lo <= 0.6 else z_lo + 0.25)
                m_z1 = z_hi - 0.46
                if m_z1 > m_z0 + 4.0:
                    fin_w = 0.26
                    positions: list[float] = [0.0, wlen - fin_w]
                    bay_step = 3
                    internal_added = 0
                    for bk in range(bay_step, n_bays, bay_step):
                        dist_along = bk * exact_bay_w - fin_w * 0.5
                        if 1.4 <= dist_along <= wlen - 1.4:
                            positions.append(dist_along)
                            internal_added += 1
                            if internal_added >= 3:
                                break
                    for dist_along in positions:
                        p0x, p0y = ax + ux * dist_along, ay + uy * dist_along
                        p1x, p1y = p0x + ux * fin_w, p0y + uy * fin_w
                        _add_wall_bar(
                            bm,
                            cid,
                            cid_layer,
                            uv_layer,
                            p0x,
                            p0y,
                            p1x,
                            p1y,
                            nx,
                            ny,
                            m_z0,
                            m_z1,
                            -0.04,
                            0.24,
                            trim_primary,
                            cap_top=False,
                            cap_bottom=False,
                        )

        r_faces = comp_roof_faces.get(cid, [])
        if r_faces and bldg_h >= 12.0:
            best_area, rcx, rcy, rcz, min_span = max(r_faces, key=lambda t: t[0])
            if bldg_h >= 18.0 and best_area >= 36.0 and min_span >= 6.2:
                pw = min(max(min_span * 0.28, 3.0), 5.8)
                pd = min(max(min_span * 0.26, 2.8), 5.2)
                ph = 3.5 if is_high_rise else 2.8
                _add_axis_box(
                    bm,
                    cid,
                    cid_layer,
                    uv_layer,
                    rcx,
                    rcy,
                    pw,
                    pd,
                    rcz,
                    rcz + ph,
                    MAT_ARCH_TRIM,
                    MAT_ROOF,
                )
                if bldg_h >= 42.0:
                    mast_h = 6.5 if bldg_h >= 65.0 else 4.2
                    _add_axis_box(
                        bm,
                        cid,
                        cid_layer,
                        uv_layer,
                        rcx - pw * 0.22,
                        rcy + pd * 0.22,
                        0.32,
                        0.32,
                        rcz + ph,
                        rcz + ph + mast_h,
                        MAT_DARK_FRAME,
                        MAT_DARK_FRAME,
                    )
            elif best_area >= 22.0 and min_span >= 4.8:
                _add_axis_box(
                    bm,
                    cid,
                    cid_layer,
                    uv_layer,
                    rcx,
                    rcy,
                    2.2,
                    1.8,
                    rcz,
                    rcz + 1.85,
                    MAT_ARCH_TRIM,
                    MAT_ROOF,
                )
    return pitched_roof_count


def _build_road_discs(spec: DistrictSpec) -> list[tuple[float, float, float]]:
    discs: list[tuple[float, float, float]] = []
    for corridor in spec.road_corridors:
        for sx, sz in sample_polyline_points(corridor.points, step_m=3.2, curved=corridor.curved):
            discs.append((sx, sz, corridor.radius))
    for (ix, iz), iradius in spec.intersections:
        discs.append((ix, iz, iradius))
    return discs


def _hits_exclusion(
    ex: BoxExclusion, min_x: float, max_x: float, min_z: float, max_z: float, cx: float, cz: float
) -> bool:
    if ex.min_x <= cx <= ex.max_x and ex.min_z <= cz <= ex.max_z:
        return True
    ox = min(max_x, ex.max_x) - max(min_x, ex.min_x)
    oz = min(max_z, ex.max_z) - max(min_z, ex.min_z)
    if ox <= 1.5 or oz <= 1.5:
        return False
    shell_area = max(1.0, (max_x - min_x) * (max_z - min_z))
    ex_area = max(1.0, (ex.max_x - ex.min_x) * (ex.max_z - ex.min_z))
    return (ox * oz) >= ex.area_overlap_ratio * min(shell_area, ex_area)


def _export_cell_lod_objects(
    cell_key: str,
    bm: bmesh.types.BMesh,
    cid_layer,
    uv_layer,
    comp_info: dict[int, tuple[float, float, float, float]],
    materials: dict[str, object],
    terrain_y_fn: Callable[[float, float], float] | None,
    sculpt_details: bool,
) -> tuple[int, int, int]:
    """1空間セル分の BMesh から LOD0/LOD1/LOD2 オブジェクトを構築してシーンへリンクする。"""
    # 法線再計算
    comp_faces_map: dict[int, list[bmesh.types.BMFace]] = collections.defaultdict(list)
    for f in bm.faces:
        cid_val = f[cid_layer]
        if cid_val > 0:
            comp_faces_map[cid_val].append(f)

    for _cid_val, c_faces in comp_faces_map.items():
        bmesh.ops.recalc_face_normals(bm, faces=c_faces)
        for f in c_faces:
            f.normal_update()
        c_coords = [v.co for f in c_faces for v in f.verts]
        if not c_coords:
            continue
        comp_min_z = min(co.z for co in c_coords)
        comp_max_z = max(co.z for co in c_coords)
        avg_x = sum(co.x for co in c_coords) / len(c_coords)
        avg_y = sum(co.y for co in c_coords) / len(c_coords)
        ref = Vector((avg_x, avg_y, (comp_min_z + comp_max_z) * 0.5))

        signed_vol = 0.0
        top_roof_dot = 0.0
        outward_dot = 0.0
        for f in c_faces:
            area = f.calc_area()
            fc = f.calc_center_median()
            outward_dot += (fc - ref).dot(f.normal) * area
            if abs(f.normal.z) > 0.7 and fc.z >= max(comp_min_z + 0.8, comp_max_z - 0.5):
                top_roof_dot += area * f.normal.z
            if len(f.verts) >= 3:
                v0 = f.verts[0].co - ref
                for ki in range(1, len(f.verts) - 1):
                    v1 = f.verts[ki].co - ref
                    v2 = f.verts[ki + 1].co - ref
                    signed_vol += v0.dot(v1.cross(v2))

        need_flip = (top_roof_dot < -0.5) or (
            abs(top_roof_dot) <= 0.5
            and (signed_vol < -1.0 or (abs(signed_vol) <= 1.0 and outward_dot < 0.0))
        )
        if need_flip:
            bmesh.ops.reverse_faces(bm, faces=c_faces)
            for f in c_faces:
                f.normal_update()

        comp_h_span = comp_max_z - comp_min_z
        for f in c_faces:
            if abs(f.normal.z) > 0.80:
                fc = f.calc_center_median()
                should_flip = (fc.z <= comp_min_z + 0.25 and f.normal.z > 0.0) or (
                    comp_h_span >= 1.5 and fc.z >= comp_max_z - 0.35 and f.normal.z < 0.0
                )
                if should_flip:
                    f.normal_flip()
                    f.normal_update()

    bm.normal_update()

    comp_roof_faces: dict[int, list[tuple[float, float, float, float, float]]] = (
        collections.defaultdict(list)
    )
    comp_wall_mat: dict[int, int] = {}

    for f in bm.faces:
        cid = f[cid_layer]
        if cid not in comp_info:
            continue
        _zb, bldg_h, _cx, _cy = comp_info[cid]
        nz = f.normal.z
        if nz < -0.45:
            f.material_index = MAT_ROOF
            continue
        if nz > 0.45:
            f.material_index = MAT_ROOF
            for lp in f.loops:
                lp[uv_layer].uv = (lp.vert.co.x / 8.0, -lp.vert.co.y / 8.0)
            fc = f.calc_center_median()
            if nz > 0.92 and fc.z >= max(10.0, bldg_h * 0.55):
                xs = [v.co.x for v in f.verts]
                ys = [v.co.y for v in f.verts]
                min_span = min(max(xs) - min(xs), max(ys) - min(ys)) if xs else 0.0
                comp_roof_faces[cid].append((f.calc_area(), fc.x, fc.y, fc.z, min_span))
            continue

        if bldg_h < 24.0:
            mat_wall = MAT_ALLEY if (cid % 3 != 0) else MAT_COMMERCIAL
        elif bldg_h < 46.0:
            if cid % 4 == 0:
                mat_wall = MAT_TOWER if bldg_h >= 32.0 else MAT_ALLEY
            elif cid % 4 == 1:
                mat_wall = MAT_ALLEY
            else:
                mat_wall = MAT_COMMERCIAL
        else:
            mat_wall = MAT_TOWER if (cid % 3 != 0) else MAT_COMMERCIAL

        f.material_index = mat_wall
        if cid not in comp_wall_mat:
            comp_wall_mat[cid] = mat_wall

    floor_faces = [f for f in bm.faces if f.normal.z < -0.55]
    if floor_faces:
        bmesh.ops.delete(bm, geom=floor_faces, context="FACES")
        iso_v = [v for v in bm.verts if not v.link_faces]
        if iso_v:
            bmesh.ops.delete(bm, geom=iso_v, context="VERTS")
        bm.faces.ensure_lookup_table()

    if len(bm.edges) > 0:
        bmesh.ops.dissolve_limit(
            bm,
            angle_limit=math.radians(2.5),
            use_dissolve_boundaries=False,
            verts=list(bm.verts),
            edges=list(bm.edges),
            delimit={"MATERIAL"},
        )
        bm.normal_update()
        bm.faces.ensure_lookup_table()

    wall_segments_by_cid = assign_integer_bay_wall_uvs(bm, cid_layer, uv_layer, comp_info)

    lod1_mat_map = {
        MAT_TOWER: LOD1_MAT_GLASS,
        MAT_COMMERCIAL: LOD1_MAT_COMMERCIAL,
        MAT_ALLEY: LOD1_MAT_ALLEY,
        MAT_STOREFRONT: LOD1_MAT_ALLEY,
        MAT_ROOF: LOD1_MAT_ROOF,
        MAT_PITCHED_ROOF: LOD1_MAT_ROOF,
        MAT_DARK_FRAME: LOD1_MAT_ROOF,
    }
    lod2_tint_by_mat = {
        MAT_TOWER: (0.64, 0.75, 0.88, 1.0),
        MAT_COMMERCIAL: (0.94, 0.94, 0.95, 1.0),
        MAT_STOREFRONT: (0.94, 0.86, 0.76, 1.0),
        MAT_ALLEY: (0.90, 0.80, 0.70, 1.0),
    }
    roof_lod2_tint = (0.52, 0.54, 0.58, 1.0)
    roof_lod_uv = (0.006, 0.006)
    skirt_d = -3.5 if terrain_y_fn is not None else -0.8

    # LOD1 メッシュ生成
    mid_mesh = None
    if len(bm.faces) > 0:
        bm_mid = bm.copy()
        mid_cid_layer = bm_mid.faces.layers.int.get("cid")
        mid_uv_layer = bm_mid.loops.layers.uv.verify()
        mid_col_layer = bm_mid.loops.layers.color.new("Col")
        if mid_cid_layer is not None:
            for mf in bm_mid.faces:
                mcid = mf[mid_cid_layer]
                if mf.normal.z > 0.45 or mf.material_index == MAT_ROOF:
                    mf.material_index = LOD1_MAT_ROOF
                    tint = (0.96, 0.96, 0.98, 1.0)
                else:
                    mf.material_index = lod1_mat_map.get(mf.material_index, LOD1_MAT_COMMERCIAL)
                    v_shift = 0.98 + ((mcid * 17) % 9) * 0.01
                    tint = (v_shift, v_shift, v_shift, 1.0)
                for mlp in mf.loops:
                    mlp[mid_col_layer] = tint
            add_foundation_skirts(
                bm_mid,
                mid_cid_layer,
                mid_uv_layer,
                wall_segments_by_cid,
                LOD1_MAT_ROOF,
                skirt_depth=skirt_d,
                col_layer=mid_col_layer,
            )
        if terrain_y_fn is not None and mid_cid_layer is not None:
            bm_mid.verts.index_update()
            bm_mid.verts.ensure_lookup_table()
            mv_cid: dict[bmesh.types.BMVert, int] = {}
            for mf in bm_mid.faces:
                mcid = mf[mid_cid_layer]
                if mcid > 0:
                    for mv in mf.verts:
                        if mv not in mv_cid:
                            mv_cid[mv] = mcid
            for mv in bm_mid.verts:
                mcid = mv_cid.get(mv, 0)
                if mcid in comp_info:
                    _zb, _bh, b_cx, b_cy = comp_info[mcid]
                    mv.co.z += terrain_y_fn(b_cx, -b_cy)
        bm_mid.normal_update()
        mid_mesh = bpy.data.meshes.new(f"PlateauMidMesh_{cell_key}")
        bm_mid.to_mesh(mid_mesh)
        bm_mid.free()

    # LOD2 プロキシ生成
    eval_mesh = None
    if len(bm.faces) > 0:
        comp_bounds: dict[int, list[float]] = {}
        for f in bm.faces:
            fcid = f[cid_layer]
            if fcid <= 0:
                continue
            b = comp_bounds.get(fcid)
            if b is None:
                b = [
                    float("inf"),
                    float("-inf"),
                    float("inf"),
                    float("-inf"),
                    float("inf"),
                    float("-inf"),
                ]
                comp_bounds[fcid] = b
            for v in f.verts:
                co = v.co
                b[0] = min(b[0], co.x)
                b[1] = max(b[1], co.x)
                b[2] = min(b[2], co.y)
                b[3] = max(b[3], co.y)
                b[4] = min(b[4], co.z)
                b[5] = max(b[5], co.z)

        bm_proxy = bmesh.new()
        proxy_uv_layer = bm_proxy.loops.layers.uv.verify()
        proxy_col_layer = bm_proxy.loops.layers.color.new("Col")
        for p_cid, (x0, x1, y0, y1, z0, z1) in comp_bounds.items():
            bh, bw, bd = z1 - z0, x1 - x0, y1 - y0
            if (bh < 10.0 and (bw * bd) < 80.0) or bw < 1.5 or bd < 1.5 or bh < 3.0:
                continue
            pc_ty = (
                terrain_y_fn(0.5 * (x0 + x1), -0.5 * (y0 + y1)) if terrain_y_fn is not None else 0.0
            )
            bot_z = pc_ty + skirt_d
            top_z = pc_ty + max(bh, 3.0)
            wall_tint = lod2_tint_by_mat.get(
                comp_wall_mat.get(p_cid, MAT_COMMERCIAL), (0.90, 0.92, 0.95, 1.0)
            )
            vb = [
                bm_proxy.verts.new(Vector((x0, y0, bot_z))),
                bm_proxy.verts.new(Vector((x1, y0, bot_z))),
                bm_proxy.verts.new(Vector((x1, y1, bot_z))),
                bm_proxy.verts.new(Vector((x0, y1, bot_z))),
            ]
            vt = [
                bm_proxy.verts.new(Vector((x0, y0, top_z))),
                bm_proxy.verts.new(Vector((x1, y0, top_z))),
                bm_proxy.verts.new(Vector((x1, y1, top_z))),
                bm_proxy.verts.new(Vector((x0, y1, top_z))),
            ]
            for si in range(4):
                ni = (si + 1) % 4
                elen = (vb[ni].co - vb[si].co).length
                try:
                    pf = bm_proxy.faces.new([vb[si], vb[ni], vt[ni], vt[si]])
                    u_end = max(1, round(elen / 2.3)) * 0.25
                    v_end = max(1, round((top_z - bot_z) / 3.1)) * 0.25
                    uvs = [(0.0, 0.0), (u_end, 0.0), (u_end, v_end), (0.0, v_end)]
                    for lp, uv_val in zip(pf.loops, uvs, strict=True):
                        lp[proxy_uv_layer].uv = uv_val
                        lp[proxy_col_layer] = wall_tint
                except Exception:
                    pass
            try:
                pf_top = bm_proxy.faces.new([vt[0], vt[1], vt[2], vt[3]])
                for lp in pf_top.loops:
                    lp[proxy_uv_layer].uv = roof_lod_uv
                    lp[proxy_col_layer] = roof_lod2_tint
            except Exception:
                pass
        if len(bm_proxy.faces) > 0:
            bm_proxy.normal_update()
            eval_mesh = bpy.data.meshes.new(f"PlateauProxyMesh_{cell_key}")
            bm_proxy.to_mesh(eval_mesh)
        bm_proxy.free()

    # LOD0 3D 建築造形 + 基礎スカート
    sculpt_buildings_lod0(
        bm,
        cid_layer,
        uv_layer,
        comp_info,
        comp_roof_faces,
        wall_segments_by_cid,
        skirt_depth=skirt_d,
        add_minor_details=sculpt_details,
    )
    add_foundation_skirts(
        bm, cid_layer, uv_layer, wall_segments_by_cid, MAT_DARK_FRAME, skirt_depth=skirt_d
    )

    if terrain_y_fn is not None:
        bm.verts.index_update()
        bm.verts.ensure_lookup_table()
        vert_cid: dict[bmesh.types.BMVert, int] = {}
        for f in bm.faces:
            fcid = f[cid_layer]
            if fcid > 0:
                for v in f.verts:
                    if v not in vert_cid:
                        vert_cid[v] = fcid
        for v in bm.verts:
            fcid = vert_cid.get(v, 0)
            if fcid in comp_info:
                _zb, _bh, b_cx, b_cy = comp_info[fcid]
                v.co.z += terrain_y_fn(b_cx, -b_cy)

    bm.normal_update()
    lod0_faces = len(bm.faces)
    mid_faces = len(mid_mesh.polygons) if mid_mesh is not None else 0
    proxy_faces = len(eval_mesh.polygons) if eval_mesh is not None else 0

    if lod0_faces > 0:
        tile_mesh = bpy.data.meshes.new(f"PlateauTileMesh_{cell_key}")
        for m in materials["lod0"]:
            tile_mesh.materials.append(m)
        bm.to_mesh(tile_mesh)
        tile_obj = bpy.data.objects.new(f"PlateauTile_{cell_key}", tile_mesh)
        bpy.context.scene.collection.objects.link(tile_obj)
        tile_obj["tile_id"] = cell_key
        tile_obj["is_plateau_tile"] = True

        if mid_mesh is not None and mid_faces > 0:
            for m_mid in materials["lod1"]:
                mid_mesh.materials.append(m_mid)
            mid_mesh.validate()
            mid_obj = bpy.data.objects.new(f"PlateauMidTile_{cell_key}", mid_mesh)
            bpy.context.scene.collection.objects.link(mid_obj)
            mid_obj["tile_id"] = cell_key
            mid_obj["is_plateau_mid"] = True
            mid_obj["target_tile"] = f"PlateauTile_{cell_key}"
        elif mid_mesh is not None:
            bpy.data.meshes.remove(mid_mesh)

        if eval_mesh is not None and proxy_faces > 0:
            eval_mesh.materials.clear()
            eval_mesh.materials.append(materials["lod2"])
            for p in eval_mesh.polygons:
                p.material_index = 0
            eval_mesh.validate()
            proxy_obj = bpy.data.objects.new(f"PlateauProxyTile_{cell_key}", eval_mesh)
            bpy.context.scene.collection.objects.link(proxy_obj)
            proxy_obj["tile_id"] = cell_key
            proxy_obj["is_plateau_proxy"] = True
            proxy_obj["target_tile"] = f"PlateauTile_{cell_key}"
        elif eval_mesh is not None:
            bpy.data.meshes.remove(eval_mesh)
    else:
        if mid_mesh is not None:
            bpy.data.meshes.remove(mid_mesh)
        if eval_mesh is not None:
            bpy.data.meshes.remove(eval_mesh)

    return lod0_faces, mid_faces, proxy_faces


def build_district_plateau_glb(spec: DistrictSpec) -> dict:
    """1地区の PLATEAU 実測 3D Tiles から 400m×400m 空間分割 3段階 LOD Draco GLB を生成する。"""
    clean_scene()
    cache_root = resolve_temp_dir("plateau_districts")
    materials = setup_plateau_materials()
    project_root = resolve_repo_root(__file__)

    proj_fn = (
        wgs84_to_marunouchi_local if spec.projection == "marunouchi" else wgs84_to_global_local
    )
    b_min_x, b_max_x, b_min_z, b_max_z = spec.bounds
    road_discs = _build_road_discs(spec)
    max_disc_r = max((r for _x, _z, r in road_discs), default=22.0)

    # 1. 各区 tileset.json から交差リーフタイルを列挙
    target_tiles: list[tuple[str, str, str]] = []
    for ward_id, base_url in spec.ward_urls.items():
        ts = fetch_json_cached(
            f"{base_url.rstrip('/')}/tileset.json", cache_root / f"{ward_id}_tileset.json"
        )
        leaves: list[tuple[str, tuple[float, float, float, float]]] = []
        collect_tileset_leaf_tiles(ts["root"], leaves)
        for uri, (w, s, e, n) in leaves:
            corners = [proj_fn(s, w), proj_fn(s, e), proj_fn(n, w), proj_fn(n, e)]
            tx0, tx1 = min(c[0] for c in corners), max(c[0] for c in corners)
            tz0, tz1 = min(c[1] for c in corners), max(c[1] for c in corners)
            if tx1 >= b_min_x and tx0 <= b_max_x and tz1 >= b_min_z and tz0 <= b_max_z:
                safe_uri = uri.replace("/", "_").replace(".b3dm", "")
                target_tiles.append((ward_id, base_url, uri if uri else safe_uri))

    print(
        f"[{spec.district_id}] Selected {len(target_tiles)} leaf tiles across {len(spec.ward_urls)} wards."
    )

    # 2. 全タイルの建築シェルを空間セル (400m x 400m) ごとの軽量 BMesh へ統合
    cell_bms: dict[tuple[int, int], tuple[bmesh.types.BMesh, object, object]] = {}
    cell_comp_info: dict[tuple[int, int], dict[int, tuple[float, float, float, float]]] = (
        collections.defaultdict(dict)
    )
    cell_next_cid: dict[tuple[int, int], int] = collections.defaultdict(lambda: 1)
    cell_accepted_boxes: dict[tuple[int, int], list[tuple[float, float, float, float]]] = (
        collections.defaultdict(list)
    )

    catalog_candidates: list[dict] = []
    seen_gml_ids: set[str] = set()
    total_raw_shells = 0
    total_kept_shells = 0
    total_clipped_road = 0
    road_intrusion_audit_count = 0

    for ward_id, base_url, uri in target_tiles:
        safe_key = f"{ward_id}__{uri.replace('/', '_').replace('.b3dm', '')}"
        glb_path, meta = prepare_b3dm_and_extract_glb(base_url, uri, safe_key, cache_root / ward_id)
        rtc = meta["rtc_center"]
        gml_ids = meta["gml_ids"]
        bldg_ids = meta.get("building_ids", [])
        heights = meta["heights"]
        names = meta["names"]
        usages = meta["usages"]
        storeys = meta.get("storeys", [])

        bpy.ops.import_scene.gltf(filepath=glb_path)
        imported_objs = [o for o in bpy.context.selected_objects if o.type == "MESH"]
        if not imported_objs:
            continue
        obj = imported_objs[-1]
        batch_attr = obj.data.attributes.get("_BATCHID")
        batch_vals = (
            [d.value for d in batch_attr.data] if batch_attr else [0] * len(obj.data.vertices)
        )

        # 全頂点を地区ローカル座標 (x, -z, alt) へ一括変換
        vert_wgs: list[tuple[float, float]] = [(0.0, 0.0)] * len(obj.data.vertices)
        for vi, v in enumerate(obj.data.vertices):
            lat, lon, alt = ecef_to_latlon(rtc[0] + v.co.x, rtc[1] + v.co.y, rtc[2] + v.co.z)
            lx, lz = proj_fn(lat, lon)
            v.co = Vector((lx, -lz, alt))
            vert_wgs[vi] = (lat, lon)
        obj.data.update()

        bldg_polys = collections.defaultdict(list)
        for poly in obj.data.polygons:
            main_bid = batch_vals[poly.vertices[0]] if poly.vertices else 0
            bldg_polys[main_bid].append(poly)

        is_single_batch_tile = len(bldg_polys) == 1
        mesh_verts = obj.data.vertices

        for bid, polys in bldg_polys.items():
            gml_id = gml_ids[bid] if isinstance(gml_ids, list) and bid < len(gml_ids) else ""
            raw_bldg_val = (
                bldg_ids[bid] if isinstance(bldg_ids, list) and bid < len(bldg_ids) else None
            )
            raw_bldg_id = raw_bldg_val or f"{ward_id.split('_')[0]}-{gml_id}"
            b_name = names[bid] if isinstance(names, list) and bid < len(names) else None
            b_usage = usages[bid] if isinstance(usages, list) and bid < len(usages) else None
            b_storeys = storeys[bid] if isinstance(storeys, list) and bid < len(storeys) else None
            raw_h = heights[bid] if isinstance(heights, list) and bid < len(heights) else None
            b_height = float(raw_h) if isinstance(raw_h, (int, float)) else 20.0
            if b_name and b_name in spec.excluded_gml_names:
                continue

            shell_list = partition_connected_shells(polys, mesh_verts)
            shell_records = []

            for sp in shell_list:
                total_raw_shells += 1
                vert_indices = {vi for p in sp for vi in p.vertices}
                coords = [mesh_verts[vi].co for vi in vert_indices]
                if not coords:
                    continue
                c_min_x = min(c.x for c in coords)
                c_max_x = max(c.x for c in coords)
                c_min_y = min(c.y for c in coords)
                c_max_y = max(c.y for c in coords)
                c_min_z = min(c.z for c in coords)
                c_max_z = max(c.z for c in coords)
                c_cx = sum(c.x for c in coords) / len(coords)
                c_cy = sum(c.y for c in coords) / len(coords)
                c_cz = -c_cy
                c_h = c_max_z - c_min_z
                c_world_min_z = -c_max_y
                c_world_max_z = -c_min_y
                shell_w = c_max_x - c_min_x
                shell_d = c_world_max_z - c_world_min_z
                shell_area_xz = max(1.0, shell_w * shell_d)

                # 地区境界クリップ
                if c_cx < b_min_x or c_cx > b_max_x or c_cz < b_min_z or c_cz > b_max_z:
                    continue
                if spec.extra_clip_fn is not None and spec.extra_clip_fn(c_cx, c_cz):
                    continue
                if min(shell_w, shell_d) < 2.2 or shell_area_xz < 16.0 or c_h < 2.8:
                    continue

                # ランドマーク・駅・水域除外
                if any(
                    _hits_exclusion(ex, c_min_x, c_max_x, c_world_min_z, c_world_max_z, c_cx, c_cz)
                    for ex in spec.exclusions
                ):
                    continue

                # 道路ディスク判定＋3方向セットバック救済
                shell_tris_2d: list[tuple[float, float, float, float, float, float]] = []
                for p in sp:
                    pverts = [mesh_verts[vi].co for vi in p.vertices]
                    for ki in range(1, len(pverts) - 1):
                        v0, v1, v2 = pverts[0], pverts[ki], pverts[ki + 1]
                        shell_tris_2d.append((v0.x, -v0.y, v1.x, -v1.y, v2.x, -v2.y))

                cand_discs = [
                    (rx, rz, rr)
                    for (rx, rz, rr) in road_discs
                    if (c_min_x - max_disc_r) <= rx <= (c_max_x + max_disc_r)
                    and (c_world_min_z - max_disc_r) <= rz <= (c_world_max_z + max_disc_r)
                ]

                in_road = False
                closest_disc: tuple[float, float, float] | None = None
                min_margin = float("inf")
                nearest_road_dist = float("inf")

                if cand_discs and shell_tris_2d:
                    for rx, rz, rr in cand_discs:
                        d_center = math.hypot(c_cx - rx, c_cz - rz) - rr
                        if d_center < nearest_road_dist:
                            nearest_road_dist = d_center
                    for ax, az, bx, bz, cx, cz in shell_tris_2d:
                        tmin_x, tmax_x = min(ax, bx, cx), max(ax, bx, cx)
                        tmin_z, tmax_z = min(az, bz, cz), max(az, bz, cz)
                        for rx, rz, rr in cand_discs:
                            if (
                                rx < tmin_x - rr
                                or rx > tmax_x + rr
                                or rz < tmin_z - rr
                                or rz > tmax_z + rr
                            ):
                                continue
                            d2 = dist_point_to_triangle_2d_sq(rx, rz, ax, az, bx, bz, cx, cz)
                            if d2 <= rr * rr:
                                in_road = True
                                margin = math.sqrt(max(0.0, d2)) - rr
                                if margin < min_margin:
                                    min_margin = margin
                                    closest_disc = (rx, rz, rr)
                else:
                    nearest_road_dist = min(
                        (math.hypot(c_cx - rx, c_cz - rz) - rr for rx, rz, rr in road_discs),
                        default=999.0,
                    )

                # 高密度住宅地の配信サイズ抑制（幹線道路から遠い極小住宅を間引き）
                if (
                    nearest_road_dist > spec.max_far_house_dist_m
                    and c_h < 8.5
                    and shell_area_xz < spec.min_house_area_far_sqm
                ):
                    continue

                gx = math.floor(c_cx / spec.cell_size_m)
                gz = math.floor(c_cz / spec.cell_size_m)
                cell = (gx, gz)

                if in_road:
                    rescued = False
                    if (
                        3.0 <= c_h <= 220.0
                        and min(shell_w, shell_d) >= 2.5
                        and max(shell_w, shell_d) <= 125.0
                        and closest_disc is not None
                    ):
                        rx0, rz0, _rr0 = closest_disc
                        vx, vz = c_cx - rx0, c_cz - rz0
                        vlen = math.hypot(vx, vz)
                        if vlen > 1e-3:
                            ux, uz = vx / vlen, vz / vlen
                            cand_dirs = [
                                (ux, uz),
                                (ux * 0.819 - uz * 0.574, ux * 0.574 + uz * 0.819),
                                (ux * 0.819 + uz * 0.574, -ux * 0.574 + uz * 0.819),
                            ]
                            for shift_m in (2.0, 4.0, 6.5, 9.5, 13.0, 17.0):
                                for dux, duz in cand_dirs:
                                    s_dx, s_dz = dux * shift_m, duz * shift_m
                                    s_min_x, s_max_x = c_min_x + s_dx, c_max_x + s_dx
                                    s_min_z, s_max_z = c_world_min_z + s_dz, c_world_max_z + s_dz
                                    s_cx, s_cz = c_cx + s_dx, c_cz + s_dz
                                    if (
                                        s_cx < b_min_x
                                        or s_cx > b_max_x
                                        or s_cz < b_min_z
                                        or s_cz > b_max_z
                                    ):
                                        continue
                                    if spec.extra_clip_fn is not None and spec.extra_clip_fn(
                                        s_cx, s_cz
                                    ):
                                        continue
                                    if any(
                                        _hits_exclusion(
                                            ex, s_min_x, s_max_x, s_min_z, s_max_z, s_cx, s_cz
                                        )
                                        for ex in spec.exclusions
                                    ):
                                        continue
                                    hits_existing = False
                                    for ex0, ex1, ez0, ez1 in cell_accepted_boxes[cell]:
                                        ox = min(s_max_x, ex1) - max(s_min_x, ex0)
                                        oz = min(s_max_z, ez1) - max(s_min_z, ez0)
                                        if ox > 2.5 and oz > 2.5:
                                            ex_area = max(1.0, (ex1 - ex0) * (ez1 - ez0))
                                            if (ox * oz) >= 0.35 * min(shell_area_xz, ex_area):
                                                hits_existing = True
                                                break
                                    if hits_existing:
                                        continue

                                    s_cand = [
                                        (rx, rz, rr + 0.5)
                                        for rx, rz, rr in road_discs
                                        if (s_min_x - max_disc_r) <= rx <= (s_max_x + max_disc_r)
                                        and (s_min_z - max_disc_r) <= rz <= (s_max_z + max_disc_r)
                                    ]
                                    hits_disc = False
                                    for ax, az, bx, bz, cx, cz in shell_tris_2d:
                                        sa_x, sa_z = ax + s_dx, az + s_dz
                                        sb_x, sb_z = bx + s_dx, bz + s_dz
                                        sc_x, sc_z = cx + s_dx, cz + s_dz
                                        for rx, rz, rr in s_cand:
                                            if dist_point_to_triangle_2d_sq(
                                                rx, rz, sa_x, sa_z, sb_x, sb_z, sc_x, sc_z
                                            ) <= (rr * rr):
                                                hits_disc = True
                                                break
                                        if hits_disc:
                                            break
                                    if not hits_disc:
                                        s_dy = -s_dz
                                        for vi in vert_indices:
                                            mesh_verts[vi].co.x += s_dx
                                            mesh_verts[vi].co.y += s_dy
                                        c_min_x += s_dx
                                        c_max_x += s_dx
                                        c_min_y += s_dy
                                        c_max_y += s_dy
                                        c_cx += s_dx
                                        c_cy += s_dy
                                        c_cz += s_dz
                                        c_world_min_z += s_dz
                                        c_world_max_z += s_dz
                                        rescued = True
                                        break
                                if rescued:
                                    break
                    if not rescued:
                        total_clipped_road += 1
                        continue

                # 移動後の再監査: 三角形が道路ディスクを侵害していないか検証
                post_cand = [
                    (rx, rz, rr)
                    for rx, rz, rr in road_discs
                    if (c_min_x - max_disc_r) <= rx <= (c_max_x + max_disc_r)
                    and (c_world_min_z - max_disc_r) <= rz <= (c_world_max_z + max_disc_r)
                ]
                for p in sp:
                    pverts = [mesh_verts[vi].co for vi in p.vertices]
                    for ki in range(1, len(pverts) - 1):
                        v0, v1, v2 = pverts[0], pverts[ki], pverts[ki + 1]
                        for rx, rz, rr in post_cand:
                            if (
                                dist_point_to_triangle_2d_sq(
                                    rx, rz, v0.x, -v0.y, v1.x, -v1.y, v2.x, -v2.y
                                )
                                <= rr * rr
                            ):
                                road_intrusion_audit_count += 1

                cell = (math.floor(c_cx / spec.cell_size_m), math.floor(c_cz / spec.cell_size_m))
                cell_accepted_boxes[cell].append((c_min_x, c_max_x, c_world_min_z, c_world_max_z))
                any_vi = next(iter(vert_indices))
                lat_c, lon_c = vert_wgs[any_vi]
                shell_records.append(
                    {
                        "polys": sp,
                        "vert_indices": vert_indices,
                        "min_x": c_min_x,
                        "max_x": c_max_x,
                        "min_y": c_min_y,
                        "max_y": c_max_y,
                        "min_z": c_min_z,
                        "max_z": c_max_z,
                        "h": c_h,
                        "cx": c_cx,
                        "cy": c_cy,
                        "cz": c_cz,
                        "w": shell_w,
                        "d": shell_d,
                        "cell": cell,
                        "lat": lat_c,
                        "lon": lon_c,
                    }
                )

            if not shell_records:
                continue

            # 浮遊スラブ除外＆接地オフセット確定
            shell_records.sort(key=lambda s: s["min_z"])
            bid_z_min = shell_records[0]["min_z"]
            supported_shells: list[dict] = []

            for rec in shell_records:
                is_at_base = rec["min_z"] <= bid_z_min + 0.5
                supporting = None
                if not is_at_base:
                    for g in reversed(supported_shells):
                        ow = min(g["max_x"], rec["max_x"]) - max(g["min_x"], rec["min_x"])
                        od = min(g["max_y"], rec["max_y"]) - max(g["min_y"], rec["min_y"])
                        if ow >= 2.5 and od >= 2.5 and abs(rec["min_z"] - g["max_z"]) <= 0.8:
                            supporting = g
                            break
                if (
                    not is_single_batch_tile
                    and not is_at_base
                    and supporting is None
                    and (rec["min_z"] - bid_z_min) > 2.5
                ):
                    continue

                shift_z = supporting["shift_z"] if supporting is not None else rec["min_z"]
                rec["shift_z"] = shift_z
                supported_shells.append(rec)
                total_kept_shells += 1

                # カタログ候補収集
                if gml_id and gml_id not in seen_gml_ids and (b_name or rec["h"] >= 22.0):
                    seen_gml_ids.add(gml_id)
                    catalog_candidates.append(
                        {
                            "district": spec.district_id,
                            "buildingId": raw_bldg_id,
                            "gmlId": gml_id,
                            "name": b_name or f"PLATEAU 建築物 ({raw_bldg_id})",
                            "usage": b_usage or "建築物",
                            "measuredHeight": round(max(b_height, rec["h"]), 1),
                            "storeysAboveGround": int(b_storeys)
                            if b_storeys
                            else max(2, round(max(b_height, rec["h"]) / 3.8)),
                            "lat": round(rec["lat"], 6),
                            "lon": round(rec["lon"], 6),
                            "localX": round(rec["cx"], 2),
                            "localZ": round(rec["cz"], 2),
                            "width": round(rec["w"], 1),
                            "depth": round(rec["d"], 1),
                        }
                    )

                # 対象セル BMesh へシェル頂点・面を直接コピーして接地
                cell = rec["cell"]
                if cell not in cell_bms:
                    bm_cell = bmesh.new()
                    c_layer = bm_cell.faces.layers.int.new("cid")
                    u_layer = bm_cell.loops.layers.uv.verify()
                    cell_bms[cell] = (bm_cell, c_layer, u_layer)
                bm_cell, c_layer, u_layer = cell_bms[cell]

                cid = cell_next_cid[cell]
                cell_next_cid[cell] += 1
                comp_h = max(
                    b_height
                    if (len(shell_records) == 1 and not is_single_batch_tile)
                    else rec["h"],
                    rec["h"],
                )
                cell_comp_info[cell][cid] = (shift_z, comp_h, rec["cx"], rec["cy"])

                vmap: dict[int, bmesh.types.BMVert] = {}
                for vi in rec["vert_indices"]:
                    co = mesh_verts[vi].co
                    vmap[vi] = bm_cell.verts.new(Vector((co.x, co.y, max(0.0, co.z - shift_z))))

                for p in rec["polys"]:
                    try:
                        nf = bm_cell.faces.new([vmap[vi] for vi in p.vertices])
                        nf[c_layer] = cid
                    except Exception:
                        pass

                # セル BMesh 内での重複頂点結合はエクスポート時に一括実施

        bpy.data.objects.remove(obj, do_unlink=True)

    # 3. 各セル BMesh を整理し、LOD0/LOD1/LOD2 を生成してシーンへ出力
    sculpt_details = total_kept_shells <= 2400
    cell_count = 0
    total_lod0_faces = 0
    total_lod1_faces = 0
    total_lod2_faces = 0

    for (gx, gz), (bm_cell, c_layer, u_layer) in sorted(cell_bms.items()):
        # コンポーネント単位の remove_doubles
        cid_verts_map: dict[int, list[bmesh.types.BMVert]] = collections.defaultdict(list)
        for f in bm_cell.faces:
            fcid = f[c_layer]
            if fcid > 0:
                for v in f.verts:
                    cid_verts_map[fcid].append(v)
        for fcid in sorted(cid_verts_map.keys()):
            c_verts = list({v for v in cid_verts_map[fcid] if v.is_valid})
            if len(c_verts) >= 3:
                bmesh.ops.remove_doubles(bm_cell, verts=c_verts, dist=0.005)

        collapsed = [f for f in bm_cell.faces if f.calc_area() < 1e-4]
        if collapsed:
            bmesh.ops.delete(bm_cell, geom=collapsed, context="FACES")
        iso = [v for v in bm_cell.verts if not v.link_faces]
        if iso:
            bmesh.ops.delete(bm_cell, geom=iso, context="VERTS")
        bm_cell.faces.ensure_lookup_table()

        gx_tag = f"p{gx}" if gx >= 0 else f"m{-gx}"
        gz_tag = f"p{gz}" if gz >= 0 else f"m{-gz}"
        cell_key = f"{spec.district_id}_{gx_tag}_{gz_tag}"
        f0, f1, f2 = _export_cell_lod_objects(
            cell_key,
            bm_cell,
            c_layer,
            u_layer,
            cell_comp_info[(gx, gz)],
            materials,
            spec.terrain_y_fn,
            sculpt_details=sculpt_details,
        )
        bm_cell.free()
        if f0 > 0:
            cell_count += 1
            total_lod0_faces += f0
            total_lod1_faces += f1
            total_lod2_faces += f2

    # 4. Draco 圧縮 GLB 出力
    out_public_glb = project_root / "apps" / "web" / "public" / "models" / spec.output_glb_name
    out_public_glb.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(out_public_glb),
        export_format="GLB",
        export_draco_mesh_compression_enable=True,
        export_draco_mesh_compression_level=6,
        export_draco_position_quantization=14,
        export_draco_normal_quantization=10,
        export_draco_texcoord_quantization=12,
    )
    size_mb = out_public_glb.stat().st_size / (1024 * 1024)

    out_dist_glb = project_root / "apps" / "web" / "dist" / "models" / spec.output_glb_name
    if out_dist_glb.parent.exists():
        shutil.copyfile(out_public_glb, out_dist_glb)

    # 重複・高層・名称付きの順にソートしたカタログ上位候補
    catalog_candidates.sort(
        key=lambda c: (0 if not c["name"].startswith("PLATEAU") else 1, -c["measuredHeight"])
    )

    summary = {
        "district": spec.district_id,
        "glbPath": str(out_public_glb),
        "sizeMb": round(size_mb, 2),
        "rawShells": total_raw_shells,
        "keptShells": total_kept_shells,
        "clippedRoadShells": total_clipped_road,
        "roadIntrusionTriangles": road_intrusion_audit_count,
        "cellCount": cell_count,
        "lod0Faces": total_lod0_faces,
        "lod1Faces": total_lod1_faces,
        "lod2Faces": total_lod2_faces,
        "sculptDetails": sculpt_details,
        "catalogTop": catalog_candidates[:40],
    }
    print(
        f"[{spec.district_id}] Exported {spec.output_glb_name}: {size_mb:.2f} MB | "
        f"{total_kept_shells} shells in {cell_count} grid cells | "
        f"LOD0={total_lod0_faces}f LOD1={total_lod1_faces}f LOD2={total_lod2_faces}f | "
        f"roadIntrusions={road_intrusion_audit_count}"
    )
    return summary
