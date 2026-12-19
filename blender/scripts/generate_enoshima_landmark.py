#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.11.*"
# dependencies = [
#   "bpy>=5.0.1",
# ]
# [tool.uv]
# exclude-newer = "1 day"
# ///
"""
Blender Procedural Modeling Script: 江の島 & 江の島シーキャンドル (展望灯台) 遠景ランドマーク

出力アセット (Draco 圧縮 GLB):
  apps/web/public/models/enoshima_island_landmark.glb

座標規約 (Blender Z-up → glTF/Three.js Y-up 自動変換):
  - 実寸スケール (1 unit = 1.0m)
  - 原点 (0, 0, 0) = 江の島シーキャンドル中心直下・海面レベル (y_gltf = 0.0m)
  - 東西方向: +X = East, -X = West (島本体 約 1.12km E-W × 0.65km N-S)
  - 南北方向: +Y_blender (-Z_gltf) = North, -Y_blender (+Z_gltf) = South
  - 鎌倉高校前1号踏切からの視認方位: 250.7° WSW, 距離 2274.3m
  - 山頂台地 TP +58m (サムエル・コッキング苑周辺) + シーキャンドル高さ 59.8m (頂部 ~117m)
  - 湘南港防波堤・ヨットハーバー・沿岸建物群・海食崖・常緑樹林キャノピーを含む

重要オブジェクト名:
  - SeaCandleBeacon (展望台頂部・HDR 発光灯台ビーコンリング)
  - Enoshima_IslandTerrain (島本体・海食崖・樹林グラデーション頂点カラー/PBR)
  - Enoshima_Harbor (防波堤・護岸・ヨットハーバー・小灯台)
  - Enoshima_TownLights (沿岸集落・夜間/夕景アクセント照明)
  - Enoshima_SeaCandle (白い鋼管トラス展望灯台・円形ガラス展望室・アンテナ)

360度収束レビュー用レンダリング機能 (`--render-review`) 付き。
"""

from __future__ import annotations

import argparse
import json
import math
import random
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

import bpy

# isort: split
# Why not: bpy 単体 wheel では import bpy 後に bmesh / mathutils が sys.modules へ登録されるため。
import bmesh
from mathutils import Matrix, Vector

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))


def create_pbr_material(
    name: str,
    base_color: tuple[float, float, float, float] = (1.0, 1.0, 1.0, 1.0),
    *,
    metallic: float = 0.0,
    roughness: float = 0.5,
    emission_color: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
) -> bpy.types.Material:
    """Blender 5.x/多言語環境で確実に Principled BSDF を設定するヘルパー。"""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = base_color
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    if "Alpha" in bsdf.inputs:
        bsdf.inputs["Alpha"].default_value = alpha
    if emission_color is not None and emission_strength > 0.0:
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = emission_color
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


from common.export_utils import export_glb  # noqa: E402
from common.scene_utils import clean_scene, resolve_repo_root  # noqa: E402

SUMMIT_BASE_Z = 56.5  # サムエル・コッキング苑台地 (TP +56.5〜59.8m)
TOWER_HEIGHT = 59.8  # 江の島シーキャンドル単体高 59.8m


# ==============================================================================
# BMesh ヘルパー
# ==============================================================================


def add_cylinder_between(
    bm: bmesh.types.BMesh,
    p0: Vector,
    p1: Vector,
    r0: float,
    r1: float,
    *,
    segments: int = 8,
    mat_idx: int = 0,
    smooth: bool = True,
) -> None:
    vec = p1 - p0
    length = vec.length
    if length < 1e-4:
        return
    mid = (p0 + p1) * 0.5
    quat = Vector((0.0, 0.0, 1.0)).rotation_difference(vec.normalized())
    mat = Matrix.Translation(mid) @ quat.to_matrix().to_4x4()
    res = bmesh.ops.create_cone(
        bm, cap_ends=True, segments=segments, radius1=r0, radius2=r1, depth=length, matrix=mat
    )
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = smooth


def add_box(
    bm: bmesh.types.BMesh,
    center: Vector,
    size: Vector,
    *,
    mat_idx: int = 0,
    rot_z: float = 0.0,
) -> None:
    mat = (
        Matrix.Translation(center)
        @ Matrix.Rotation(rot_z, 4, "Z")
        @ Matrix.Diagonal((size.x, size.y, size.z, 1.0))
    )
    res = bmesh.ops.create_cube(bm, size=1.0, matrix=mat)
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = False


def finalize_obj(
    bm: bmesh.types.BMesh,
    name: str,
    materials: list[bpy.types.Material],
    *,
    smooth: bool = True,
    auto_smooth_deg: float = 42.0,
) -> bpy.types.Object:
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    if smooth and auto_smooth_deg < 179.0:
        sharp_rad = math.radians(auto_smooth_deg)
        sharp_edges = [
            e for e in bm.edges if len(e.link_faces) == 2 and e.calc_face_angle(0.0) > sharp_rad
        ]
        if sharp_edges:
            bmesh.ops.split_edges(bm, edges=sharp_edges)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    for m in materials:
        mesh.materials.append(m)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


# ==============================================================================
# 江の島地形プロファイル (実写 06_r134_enoshima_view.jpg の台地・急崖シルエット準拠)
# ==============================================================================


def _island_height(x: float, y: float) -> float:
    """江の島の高さ関数 (原点=シーキャンドル直下, +X=東, +Y=北)。"""
    # 主台地: 東西に長く、東側が港へやや張り出し、西側(稚児ヶ淵)へなだらかな段丘
    nx = (x - 10.0) / 515.0
    ny = y / 300.0
    # わずかに南西-北東の傾き
    ang = math.radians(-10.0)
    rx = nx * math.cos(ang) - ny * math.sin(ang)
    ry = nx * math.sin(ang) + ny * math.cos(ang)

    # 非対称の有機的輪郭ノイズ
    theta = math.atan2(ry, rx)
    wobble = (
        0.08 * math.sin(theta * 3.0 + 0.5)
        + 0.05 * math.cos(theta * 5.0 - 0.8)
        + 0.03 * math.sin(theta * 7.0)
    )
    dist = math.sqrt(rx * rx + ry * ry) + wobble

    if dist >= 1.12:
        return -3.2

    # 急峻な海食崖 + 平頂の常緑樹丘陵 (実写シルエットに忠実)
    plateau = max(0.0, min(1.0, (1.00 - dist) / 0.30))
    plateau = plateau * plateau * (3.0 - 2.0 * plateau)
    base_h = -3.2 + 60.2 * (plateau**0.72)

    # 山頂 (シーキャンドル周辺) を TP +56.5m 付近で穏やかに平坦化 + 副峰 (西側奥津宮エリア)
    ridge_detail = (
        4.2 * math.sin(x * 0.011 + 0.4) * math.cos(y * 0.015)
        + 2.4 * math.sin(x * 0.025 - y * 0.021)
        + 1.6 * math.cos(x * 0.043 + y * 0.037)
    )
    sc_r = math.sqrt(x * x + y * y)
    if sc_r < 85.0:
        t = max(0.0, min(1.0, sc_r / 85.0))
        t = t * t * (3.0 - 2.0 * t)
        return SUMMIT_BASE_Z * (1.0 - t) + (base_h + ridge_detail * 0.65) * t

    # 西側副峰 (奥津宮方向)
    west_lobe = 12.0 * math.exp(-(((x + 280.0) / 145.0) ** 2 + ((y - 10.0) / 110.0) ** 2))
    # 北東側 (参道・弁天橋方面の緩斜面)
    ne_drop = -16.0 * math.exp(-(((x - 360.0) / 160.0) ** 2 + ((y - 170.0) / 115.0) ** 2))
    h = base_h + ridge_detail * plateau + west_lobe * plateau + ne_drop * plateau
    return max(-3.2, min(61.5, h))


def _generate_island_albedo(out_path: Path) -> Path:
    """江の島の海食崖・常緑樹林を滑らかにブレンドした 512x512 アルベドテクスチャ JPEG を生成する。"""
    helper = r"""
import math, random, sys
from pathlib import Path
from PIL import Image

out_path = Path(sys.argv[1])
w, h = 512, 320
x_min, x_max = -600.0, 620.0
y_min, y_max = -360.0, 360.0
rng = random.Random(2507)

def island_h(x, y):
    nx = (x - 10.0) / 515.0
    ny = y / 300.0
    ang = math.radians(-10.0)
    rx = nx * math.cos(ang) - ny * math.sin(ang)
    ry = nx * math.sin(ang) + ny * math.cos(ang)
    theta = math.atan2(ry, rx)
    wobble = 0.08 * math.sin(theta * 3.0 + 0.5) + 0.05 * math.cos(theta * 5.0 - 0.8) + 0.03 * math.sin(theta * 7.0)
    dist = math.sqrt(rx * rx + ry * ry) + wobble
    if dist >= 1.12:
        return -3.2
    plateau = max(0.0, min(1.0, (1.00 - dist) / 0.30))
    plateau = plateau * plateau * (3.0 - 2.0 * plateau)
    base_h = -3.2 + 60.2 * (plateau ** 0.72)
    west_lobe = 12.0 * math.exp(-(((x + 280.0) / 145.0) ** 2 + ((y - 10.0) / 110.0) ** 2))
    ne_drop = -16.0 * math.exp(-(((x - 360.0) / 160.0) ** 2 + ((y - 170.0) / 115.0) ** 2))
    return max(-3.2, min(61.5, base_h + west_lobe * plateau + ne_drop * plateau))

img = Image.new("RGB", (w, h), (42, 68, 38))
px = img.load()
for iy in range(h):
    # Blender UV v=1 が y_max、画像 row=0 が上
    y = y_max - (y_max - y_min) * (iy / (h - 1))
    for ix in range(w):
        x = x_min + (x_max - x_min) * (ix / (w - 1))
        elev = island_h(x, y)
        # 滑らかなノイズ入り崖〜森遷移 (鋸歯ゼロ!)
        edge_n = 4.5 * math.sin(x * 0.045 + y * 0.038) + 2.5 * math.cos(x * 0.11 - y * 0.09)
        t_forest = max(0.0, min(1.0, (elev + edge_n - 14.0) / 11.0))
        t_forest = t_forest * t_forest * (3.0 - 2.0 * t_forest)
        canopy = (
            10.0 * math.sin(x * 0.07 + 0.5) * math.cos(y * 0.08)
            + 7.0 * math.sin(x * 0.16 - y * 0.14)
            + (rng.random() - 0.5) * 14.0
        )
        # 海食崖 (層状グレー茶褐色)
        strata = 8.0 * math.sin(elev * 0.85)
        cr = 92 + strata + canopy * 0.45
        cg = 86 + strata * 0.9 + canopy * 0.45
        cb = 76 + strata * 0.8 + canopy * 0.35
        # 常緑樹林 (濃い湘南クロマツ・照葉樹)
        fr = 30 + canopy * 0.75
        fg = 58 + canopy * 1.15
        fb = 32 + canopy * 0.65
        r = cr * (1.0 - t_forest) + fr * t_forest
        g = cg * (1.0 - t_forest) + fg * t_forest
        b = cb * (1.0 - t_forest) + fb * t_forest
        px[ix, iy] = (
            max(12, min(200, int(r))),
            max(18, min(200, int(g))),
            max(14, min(190, int(b))),
        )
img.save(out_path, "JPEG", quality=86)
"""
    subprocess.run(
        ["uv", "run", "--offline", "--with", "pillow", "python3", "-c", helper, str(out_path)],
        check=True,
        capture_output=True,
        text=True,
    )
    return out_path


def build_island_terrain(
    mat_terrain: bpy.types.Material,
    mat_forest: bpy.types.Material,
    mat_foliage_dark: bpy.types.Material,
) -> bpy.types.Object:
    """江の島本体 (滑らかな UV マップ海食崖 + 樹林ドームクラスタ) を生成する。"""
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    nx, ny = 84, 52
    x_min, x_max = -600.0, 620.0
    y_min, y_max = -360.0, 360.0

    grid = []
    heights = []
    for iy in range(ny + 1):
        y = y_min + (y_max - y_min) * iy / ny
        row_v = []
        row_h = []
        for ix in range(nx + 1):
            x = x_min + (x_max - x_min) * ix / nx
            h = _island_height(x, y)
            row_v.append(bm.verts.new(Vector((x, y, h))))
            row_h.append(h)
        grid.append(row_v)
        heights.append(row_h)

    for iy in range(ny):
        for ix in range(nx):
            h_avg = 0.25 * (
                heights[iy][ix]
                + heights[iy][ix + 1]
                + heights[iy + 1][ix]
                + heights[iy + 1][ix + 1]
            )
            if h_avg <= -2.8:
                continue
            v00 = grid[iy][ix]
            v10 = grid[iy][ix + 1]
            v11 = grid[iy + 1][ix + 1]
            v01 = grid[iy + 1][ix]
            f = bm.faces.new((v00, v10, v11, v01))
            f.smooth = True
            f.material_index = 0
            for loop in f.loops:
                co = loop.vert.co
                u = (co.x - x_min) / (x_max - x_min)
                v = (co.y - y_min) / (y_max - y_min)
                loop[uv].uv = (u, v)

    # 稜線・斜面に滑らかな常緑樹林キャノピーを深く埋め込み、2.27km 遠景で有機的シルエットを作る
    rng = random.Random(2507)
    for _ in range(160):
        tx = rng.uniform(-445.0, 445.0)
        ty = rng.uniform(-225.0, 225.0)
        if math.hypot(tx, ty) < 88.0:
            continue
        tz = _island_height(tx, ty)
        if tz < 22.0:
            continue
        r = rng.uniform(14.0, 30.0)
        h_s = rng.uniform(0.28, 0.42)
        res = bmesh.ops.create_icosphere(
            bm,
            subdivisions=2,
            radius=r,
            matrix=Matrix.Translation(Vector((tx, ty, tz + r * h_s * 0.04)))
            @ Matrix.Diagonal((rng.uniform(0.95, 1.25), rng.uniform(0.88, 1.18), h_s, 1.0)),
        )
        m_idx = 2 if rng.random() > 0.45 else 1
        for vert in res["verts"]:
            n_off = 0.08 * r * math.sin(vert.co.x * 0.14) * math.cos(vert.co.y * 0.16)
            vert.co.z += n_off
            for f in vert.link_faces:
                f.material_index = m_idx
                f.smooth = True

    return finalize_obj(
        bm,
        "Enoshima_IslandTerrain",
        [mat_terrain, mat_forest, mat_foliage_dark],
        auto_smooth_deg=55.0,
    )


def build_harbor_and_town(
    mat_concrete: bpy.types.Material,
    mat_wall_light: bpy.types.Material,
    mat_roof: bpy.types.Material,
    mat_light_warm: bpy.types.Material,
    mat_beacon_white: bpy.types.Material,
) -> tuple[bpy.types.Object, bpy.types.Object]:
    """湘南港防波堤・護岸・ヨットハーバー白灯台 & 沿岸集落の暖色灯を生成する。"""
    bm_h = bmesh.new()
    # [0]=concrete, [1]=wall_light, [2]=roof, [3]=beacon_white

    # 島周囲の低護岸テラス (北東側・参道玄関口)
    add_box(
        bm_h,
        Vector((390.0, 225.0, 2.2)),
        Vector((260.0, 120.0, 7.6)),
        mat_idx=0,
        rot_z=math.radians(-14),
    )
    # 湘南港東防波堤 & ヨットハーバー突堤 (09_enoshima_benten_bridge.jpg に映る長い水平突堤)
    add_box(
        bm_h,
        Vector((640.0, 160.0, 2.4)),
        Vector((380.0, 24.0, 8.2)),
        mat_idx=0,
        rot_z=math.radians(-6),
    )
    add_box(
        bm_h,
        Vector((745.0, 75.0, 2.4)),
        Vector((22.0, 195.0, 8.2)),
        mat_idx=0,
        rot_z=math.radians(8),
    )
    add_box(
        bm_h,
        Vector((550.0, 240.0, 2.2)),
        Vector((180.0, 56.0, 7.6)),
        mat_idx=0,
        rot_z=math.radians(-10),
    )
    # 突堤先端の小灯台
    lh_pos = Vector((758.0, -14.0, 10.2))
    res_lh = bmesh.ops.create_cone(
        bm_h,
        cap_ends=True,
        segments=12,
        radius1=3.8,
        radius2=2.8,
        depth=12.5,
        matrix=Matrix.Translation(lh_pos),
    )
    for vert in res_lh["verts"]:
        for f in vert.link_faces:
            f.material_index = 3
            f.smooth = True

    # 弁天橋着岸側の江の島沿岸建物クラスタ (旅館・土産店・ヨットクラブ)
    rng = random.Random(14205)
    bm_l = bmesh.new()
    for _ in range(34):
        bx = rng.uniform(260.0, 540.0)
        by = rng.uniform(140.0, 275.0)
        bz = max(6.0, _island_height(bx, by))
        bw = rng.uniform(12.0, 28.0)
        bd = rng.uniform(10.0, 22.0)
        bh = rng.uniform(8.0, 21.0)
        rot = rng.uniform(-0.35, 0.35)
        # 斜面で浮かないよう基礎を z=-1.0 まで延ばす
        top_z = bz + bh - 2.0
        full_h = top_z + 1.0
        add_box(
            bm_h,
            Vector((bx, by, full_h * 0.5 - 1.0)),
            Vector((bw, bd, full_h)),
            mat_idx=1,
            rot_z=rot,
        )
        add_box(
            bm_h,
            Vector((bx, by, top_z + 0.5)),
            Vector((bw + 0.8, bd + 0.8, 1.4)),
            mat_idx=2,
            rot_z=rot,
        )
        # 夕暮れ〜夜間に遠景で瞬く温かな港の灯り
        if rng.random() > 0.28:
            add_box(
                bm_l,
                Vector((bx, by + bd * 0.52, bz + bh * 0.52)),
                Vector((bw * 0.72, 1.2, bh * 0.28)),
                mat_idx=0,
                rot_z=rot,
            )

    # 防波堤に沿った街灯ドット
    for i in range(10):
        px = 470.0 + i * 32.0
        add_box(bm_l, Vector((px, 160.0 - i * 3.0, 8.2)), Vector((2.6, 2.6, 2.6)), mat_idx=0)

    obj_harbor = finalize_obj(
        bm_h,
        "Enoshima_Harbor",
        [mat_concrete, mat_wall_light, mat_roof, mat_beacon_white],
        auto_smooth_deg=38.0,
    )
    obj_lights = finalize_obj(bm_l, "Enoshima_TownLights", [mat_light_warm], smooth=False)
    return obj_harbor, obj_lights


def build_sea_candle(
    mat_white: bpy.types.Material,
    mat_glass: bpy.types.Material,
    mat_dark_frame: bpy.types.Material,
    mat_beacon: bpy.types.Material,
) -> tuple[bpy.types.Object, bpy.types.Object]:
    """江の島シーキャンドル (全高 59.8m, 裾広がりの白鋼管ラティス塔 + ガラス展望室 + `SeaCandleBeacon`)。"""
    bm = bmesh.new()
    # [0]=white, [1]=glass, [2]=dark_frame
    base_z = SUMMIT_BASE_Z

    # コンクリート基壇 (サムエル・コッキング苑デッキ)
    res_p = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=24,
        radius1=16.5,
        radius2=15.0,
        depth=4.5,
        matrix=Matrix.Translation(Vector((0.0, 0.0, base_z + 1.2))),
    )
    for vert in res_p["verts"]:
        for f in vert.link_faces:
            f.material_index = 0
            f.smooth = True

    # 中央エレベータ筒 (白+ガラス帯)
    res_c = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=18,
        radius1=3.2,
        radius2=2.8,
        depth=41.5,
        matrix=Matrix.Translation(Vector((0.0, 0.0, base_z + 23.0))),
    )
    for vert in res_c["verts"]:
        for f in vert.link_faces:
            f.material_index = 0
            f.smooth = True

    # 双曲面状ラティス鋼管トラス (16本交差斜材 + 5段水平リング — 2.27km 遠景でくっきり視認できるよう太め成形)
    def tower_radius(t: float) -> float:
        # t in [0, 1] -> bottom flared 12.6m -> waist 4.8m (t=0.72) -> top flared 7.8m (t=1.0)
        return 4.8 + 7.8 * ((1.0 - t) ** 2.2) + 3.0 * (max(0.0, t - 0.65) / 0.35) ** 1.8

    n_struts = 12
    z0 = base_z + 3.0
    z1 = base_z + 41.5
    twist = math.radians(102.0)
    steps = 8
    for i in range(n_struts):
        a_base = (2.0 * math.pi * i) / n_struts
        for direction in (1.0, -1.0):
            for s in range(steps):
                t0 = s / steps
                t1 = (s + 1) / steps
                r0, r1 = tower_radius(t0), tower_radius(t1)
                a0 = a_base + direction * twist * t0
                a1 = a_base + direction * twist * t1
                p0 = Vector((math.cos(a0) * r0, math.sin(a0) * r0, z0 + (z1 - z0) * t0))
                p1 = Vector((math.cos(a1) * r1, math.sin(a1) * r1, z0 + (z1 - z0) * t1))
                add_cylinder_between(bm, p0, p1, 0.44, 0.42, segments=8, mat_idx=0)

    # 水平補強リング 5段
    for t in (0.18, 0.38, 0.58, 0.78, 0.98):
        rr = tower_radius(t)
        rz = z0 + (z1 - z0) * t
        for i in range(20):
            a0 = (2.0 * math.pi * i) / 20
            a1 = (2.0 * math.pi * (i + 1)) / 20
            add_cylinder_between(
                bm,
                Vector((math.cos(a0) * rr, math.sin(a0) * rr, rz)),
                Vector((math.cos(a1) * rr, math.sin(a1) * rr, rz)),
                0.38,
                0.38,
                segments=6,
                mat_idx=0,
            )

    # 円形ガラス展望フロア (逆円錐フレア床 + ガラスカーテンウォール + 上部オープンデッキ)
    deck_z = base_z + 41.5
    res_fl = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=28,
        radius1=7.6,
        radius2=10.8,
        depth=2.2,
        matrix=Matrix.Translation(Vector((0.0, 0.0, deck_z + 1.1))),
    )
    for vert in res_fl["verts"]:
        for f in vert.link_faces:
            f.material_index = 0
            f.smooth = True

    res_gl = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=28,
        radius1=10.4,
        radius2=11.0,
        depth=4.8,
        matrix=Matrix.Translation(Vector((0.0, 0.0, deck_z + 4.5))),
    )
    for vert in res_gl["verts"]:
        for f in vert.link_faces:
            f.material_index = 1
            f.smooth = True

    # ガラス展望室の上部リム・屋外展望デッキ床
    res_cap = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=28,
        radius1=11.4,
        radius2=11.2,
        depth=1.4,
        matrix=Matrix.Translation(Vector((0.0, 0.0, deck_z + 7.4))),
    )
    for vert in res_cap["verts"]:
        for f in vert.link_faces:
            f.material_index = 0
            f.smooth = True

    # ガラス枠マリオン 12本
    for i in range(12):
        ang = (2.0 * math.pi * i) / 12
        add_cylinder_between(
            bm,
            Vector((math.cos(ang) * 10.55, math.sin(ang) * 10.55, deck_z + 2.1)),
            Vector((math.cos(ang) * 11.1, math.sin(ang) * 11.1, deck_z + 6.9)),
            0.22,
            0.22,
            segments=6,
            mat_idx=2,
        )

    # 頂部灯台建屋 & アンテナ尖塔 (合計全高 = base_z + 59.8m)
    res_top = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=20,
        radius1=4.2,
        radius2=3.6,
        depth=4.2,
        matrix=Matrix.Translation(Vector((0.0, 0.0, deck_z + 10.0))),
    )
    for vert in res_top["verts"]:
        for f in vert.link_faces:
            f.material_index = 0
            f.smooth = True

    add_cylinder_between(
        bm,
        Vector((0.0, 0.0, deck_z + 12.1)),
        Vector((0.0, 0.0, base_z + TOWER_HEIGHT)),
        0.55,
        0.16,
        segments=10,
        mat_idx=0,
    )

    tower_obj = finalize_obj(
        bm, "Enoshima_SeaCandle", [mat_white, mat_glass, mat_dark_frame], auto_smooth_deg=44.0
    )

    # 発光ビーコンメッシュ (厳密名称: SeaCandleBeacon)
    bm_b = bmesh.new()
    res_b = bmesh.ops.create_cone(
        bm_b,
        cap_ends=True,
        segments=24,
        radius1=4.5,
        radius2=4.5,
        depth=2.8,
        matrix=Matrix.Translation(Vector((0.0, 0.0, deck_z + 10.4))),
    )
    for vert in res_b["verts"]:
        for f in vert.link_faces:
            f.material_index = 0
            f.smooth = True
    beacon_obj = finalize_obj(bm_b, "SeaCandleBeacon", [mat_beacon], auto_smooth_deg=55.0)
    return tower_obj, beacon_obj


# ==============================================================================
# メインビルド & 360度レビュー
# ==============================================================================


def build_enoshima_landmark(output_glb: Path) -> int:
    clean_scene()

    mat_forest = create_pbr_material("Enoshima_Forest", (0.12, 0.22, 0.12, 1.0), roughness=0.92)
    mat_foliage_dark = create_pbr_material(
        "Enoshima_ForestDark", (0.08, 0.16, 0.09, 1.0), roughness=0.94
    )
    mat_concrete = create_pbr_material("Enoshima_Seawall", (0.58, 0.57, 0.55, 1.0), roughness=0.86)
    mat_wall_light = create_pbr_material(
        "Enoshima_TownWall", (0.76, 0.74, 0.69, 1.0), roughness=0.78
    )
    mat_roof = create_pbr_material("Enoshima_TownRoof", (0.28, 0.31, 0.34, 1.0), roughness=0.74)
    mat_light_warm = create_pbr_material(
        "Enoshima_HarborWarmLight",
        (1.0, 0.88, 0.64, 1.0),
        roughness=0.2,
        emission_color=(1.0, 0.78, 0.42, 1.0),
        emission_strength=3.6,
    )
    mat_white_steel = create_pbr_material(
        "Enoshima_SeaCandleWhite", (0.93, 0.94, 0.95, 1.0), metallic=0.18, roughness=0.34
    )
    mat_glass = create_pbr_material(
        "Enoshima_SeaCandleGlass",
        (0.55, 0.74, 0.82, 1.0),
        metallic=0.35,
        roughness=0.12,
        emission_color=(1.0, 0.82, 0.48, 1.0),
        emission_strength=0.65,
    )
    mat_dark_frame = create_pbr_material(
        "Enoshima_SeaCandleFrame", (0.20, 0.23, 0.25, 1.0), metallic=0.5, roughness=0.5
    )
    mat_beacon = create_pbr_material(
        "Enoshima_SeaCandleBeacon",
        (1.0, 0.96, 0.85, 1.0),
        roughness=0.10,
        emission_color=(1.0, 0.92, 0.66, 1.0),
        emission_strength=9.5,
    )

    with tempfile.TemporaryDirectory(prefix="enoshima_island_tex_") as tmp_dir:
        albedo_jpg = _generate_island_albedo(Path(tmp_dir) / "enoshima_terrain.jpg")
        mat_terrain = bpy.data.materials.new("Enoshima_TerrainMap")
        mat_terrain.use_nodes = True
        nt = mat_terrain.node_tree
        bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
        img = bpy.data.images.load(str(albedo_jpg), check_existing=True)
        img.pack()
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = img
        tex.extension = "EXTEND"
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
        bsdf.inputs["Roughness"].default_value = 0.92

        build_island_terrain(mat_terrain, mat_forest, mat_foliage_dark)
        build_harbor_and_town(
            mat_concrete, mat_wall_light, mat_roof, mat_light_warm, mat_white_steel
        )
        build_sea_candle(mat_white_steel, mat_glass, mat_dark_frame, mat_beacon)

        return export_glb(output_glb, draco=True, draco_level=6)


def inspect_glb_bounds(glb_path: Path) -> dict[str, object]:
    data = glb_path.read_bytes()
    json_len = struct.unpack("<I", data[12:16])[0]
    gltf = json.loads(data[20 : 20 + json_len].decode("utf-8"))
    names = [n.get("name", "") for n in gltf.get("nodes", [])]
    mins = [float("inf")] * 3
    maxs = [float("-inf")] * 3
    accessors = gltf.get("accessors", [])
    for m in gltf.get("meshes", []):
        for prim in m.get("primitives", []):
            pos_idx = prim.get("attributes", {}).get("POSITION")
            if pos_idx is None:
                continue
            acc = accessors[pos_idx]
            if "min" in acc and "max" in acc:
                for i in range(3):
                    mins[i] = min(mins[i], acc["min"][i])
                    maxs[i] = max(maxs[i], acc["max"][i])
    return {
        "file_kb": round(glb_path.stat().st_size / 1024.0, 1),
        "gltf_min": [round(v, 2) for v in mins],
        "gltf_max": [round(v, 2) for v in maxs],
        "nodes": names,
    }


def render_360_review(glb_path: Path, review_dir: Path) -> list[Path]:
    clean_scene()
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    # 簡易海面
    bpy.ops.mesh.primitive_plane_add(size=4500.0, location=(0.0, 0.0, 0.0))
    sea = bpy.context.active_object
    sea.data.materials.append(
        create_pbr_material("ReviewSea", (0.06, 0.17, 0.28, 1.0), metallic=0.1, roughness=0.22)
    )

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.6
    sun_data.color = (1.0, 0.78, 0.56)
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sun_obj.rotation_euler = (math.radians(74), math.radians(4), math.radians(110))
    bpy.context.scene.collection.objects.link(sun_obj)

    fill_data = bpy.data.lights.new("Fill", type="SUN")
    fill_data.energy = 0.85
    fill_data.color = (0.58, 0.74, 1.0)
    fill_obj = bpy.data.objects.new("Fill", fill_data)
    fill_obj.rotation_euler = (math.radians(48), math.radians(12), math.radians(-65))
    bpy.context.scene.collection.objects.link(fill_obj)

    world = bpy.context.scene.world or bpy.data.worlds.new("ReviewWorld")
    bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg is not None:
        bg.inputs[0].default_value = (0.82, 0.58, 0.42, 1.0)
        bg.inputs[1].default_value = 0.55

    scene = bpy.context.scene
    engine_items = {item.identifier for item in scene.render.bl_rna.properties["engine"].enum_items}
    scene.render.engine = (
        "BLENDER_EEVEE_NEXT" if "BLENDER_EEVEE_NEXT" in engine_items else "BLENDER_EEVEE"
    )
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.image_settings.file_format = "PNG"
    if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
        scene.eevee.taa_render_samples = 16

    cam_data = bpy.data.cameras.new("ReviewCam")
    cam_data.clip_end = 8000.0
    cam_obj = bpy.data.objects.new("ReviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    angles = [
        (
            "east_r134_view",
            (1450.0, 520.0, 48.0),
            (0.0, 0.0, 46.0),
            50.0,
        ),  # 鎌倉高校前からの実視角に近い遠景!
        ("north_benten", (460.0, 1180.0, 62.0), (40.0, 0.0, 44.0), 38.0),
        ("west", (-1280.0, 0.0, 88.0), (0.0, 0.0, 45.0), 38.0),
        ("south", (0.0, -1280.0, 88.0), (0.0, 0.0, 45.0), 38.0),
        ("diag_ne", (980.0, 920.0, 220.0), (80.0, 20.0, 35.0), 36.0),
        ("diag_sw", (-980.0, -880.0, 220.0), (0.0, 0.0, 40.0), 36.0),
        ("top", (80.0, -350.0, 1450.0), (80.0, 0.0, 20.0), 36.0),
        ("closeup_seacandle", (140.0, 140.0, 96.0), (0.0, 0.0, 88.0), 42.0),
    ]

    review_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    for label, pos, tgt, lens in angles:
        cam_data.lens = lens
        cam_obj.location = Vector(pos)
        cam_obj.rotation_euler = (Vector(tgt) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
        out = review_dir / f"enoshima_{label}.png"
        scene.render.filepath = str(out)
        bpy.ops.render.render(write_still=True)
        paths.append(out)
    return paths


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Generate Enoshima Island & Sea Candle landmark GLB."
    )
    parser.add_argument(
        "--render-review", action="store_true", help="Render 360-degree review PNGs."
    )
    parser.add_argument(
        "--review-dir", type=str, default="", help="Output directory for review PNGs."
    )
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    args = parser.parse_args(argv)

    repo_root = resolve_repo_root(__file__)
    output_glb = repo_root / "apps" / "web" / "public" / "models" / "enoshima_island_landmark.glb"
    size_bytes = build_enoshima_landmark(output_glb)
    info = inspect_glb_bounds(output_glb)
    print(f"Exported {output_glb.name}: {size_bytes / 1024:.1f} KB")
    print(json.dumps(info, ensure_ascii=False))

    if args.render_review:
        review_dir = (
            Path(args.review_dir)
            if args.review_dir
            else (repo_root / ".cache" / "blender_review_enoshima")
        )
        paths = render_360_review(output_glb, review_dir)
        print(f"Rendered {len(paths)} review PNGs to {review_dir}")


if __name__ == "__main__":
    main()
