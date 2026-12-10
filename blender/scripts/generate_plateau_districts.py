#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.11.*"
# dependencies = [
#   "bpy>=5.0.1",
#   "pillow>=10.0.0",
#   "numpy>=1.26.0",
# ]
# [tool.uv]
# exclude-newer = "1 day"
# ///
"""
東京都 Project PLATEAU 全5新規地図（東京駅丸の内・西新宿・お台場・スカイツリー・三軒茶屋）統合生成スクリプト。
国土交通省 Project PLATEAU 2025年度 Spec 5.0 3D Tiles (.b3dm) を取得し、
400m×400m空間分割 3段階距離 LOD（LOD0 / LOD1 / LOD2）＋ Draco 圧縮 GLB を出力する。
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import sys
from pathlib import Path

import bpy

# isort: split
import bmesh
from mathutils import Vector

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from common.plateau_core import (  # noqa: E402
    BoxExclusion,
    DistrictSpec,
    RoadCorridorSpec,
    build_district_plateau_glb,
)
from common.scene_utils import clean_scene, resolve_repo_root, resolve_temp_dir  # noqa: E402

WARD_BASE_URLS = {
    "13101_chiyoda": (
        "https://assets.cms.plateau.reearth.io/assets/3f/e07412-5455-40c0-9f64-2ac43086a209/"
        "13101_chiyoda-ku_pref_2025_citygml_1_op_bldg_3dtiles_13101_chiyoda-ku_lod1"
    ),
    "13102_chuo": (
        "https://assets.cms.plateau.reearth.io/assets/cf/ccca91-acfc-4e01-b114-a56f63c2cd6b/"
        "13102_chuo-ku_pref_2025_citygml_1_op_bldg_3dtiles_13102_chuo-ku_lod1"
    ),
    "13103_minato": (
        "https://assets.cms.plateau.reearth.io/assets/71/15d8f0-c4e1-4866-8df4-e66cac71c248/"
        "13103_minato-ku_pref_2025_citygml_1_op_bldg_3dtiles_13103_minato-ku_lod1"
    ),
    "13104_shinjuku": (
        "https://assets.cms.plateau.reearth.io/assets/bd/858f21-55cb-46da-afcf-885d44eee90f/"
        "13104_shinjuku-ku_pref_2025_citygml_1_op_bldg_3dtiles_13104_shinjuku-ku_lod1"
    ),
    "13107_sumida": (
        "https://assets.cms.plateau.reearth.io/assets/23/84525d-1d36-42f8-8e5d-39a0af203f51/"
        "13107_sumida-ku_pref_2025_citygml_1_op_bldg_3dtiles_13107_sumida-ku_lod1"
    ),
    "13108_koto": (
        "https://assets.cms.plateau.reearth.io/assets/4d/ba6c87-3dd2-496e-8091-a1aa32bb83cc/"
        "13108_koto-ku_pref_2025_citygml_1_op_bldg_3dtiles_13108_koto-ku_lod1"
    ),
    "13112_setagaya": (
        "https://assets.cms.plateau.reearth.io/assets/36/586abf-16c7-4a6e-a802-5a85fdc34554/"
        "13112_setagaya-ku_pref_2025_citygml_1_op_bldg_3dtiles_13112_setagaya-ku_lod1"
    ),
    "13113_shibuya": (
        "https://assets.cms.plateau.reearth.io/assets/cf/26763c-faae-41b3-b110-2a4dd602f250/"
        "13113_shibuya-ku_pref_2025_citygml_1_op_bldg_3dtiles_13113_shibuya-ku_lod1"
    ),
    "13114_nakano": (
        "https://assets.cms.plateau.reearth.io/assets/00/0bafbd-0652-4f11-ab1f-ca88d81a98a7/"
        "13114_nakano-ku_pref_2025_citygml_1_op_bldg_3dtiles_13114_nakano-ku_lod1"
    ),
}


def build_tokyo_spec() -> DistrictSpec:
    """東京駅・丸の内・大手町・有楽町・銀座・新橋・日本橋・神田エリア定義。"""
    roads = [
        # 行幸通り (x=0: lanes=2, half=8.5 + sw=4.5 -> 13.0m) & 皇居アプローチ
        RoadCorridorSpec("gyoko-dori", 13.8, [(0.0, -18.0), (0.0, 266.0)]),
        RoadCorridorSpec("kokyo-approach", 13.3, [(0.0, 250.0), (0.0, 395.0)]),
        # 丸の内中央通り (z=5: lanes=1, half=4.25 + sw=3.0 -> 7.25m)・仲通り (z=165: sw=3.5 -> 7.75m)・日比谷通り (z=250: 16.0m)
        RoadCorridorSpec("marunouchi-central", 8.1, [(-440.0, 5.0), (820.0, 5.0)]),
        RoadCorridorSpec("marunouchi-nakadori", 8.6, [(-440.0, 165.0), (820.0, 165.0)]),
        RoadCorridorSpec("hibiya-dori", 16.8, [(-300.0, 250.0), (820.0, 250.0)]),
        # 内堀通り（南/湾曲/西/北/東: lanes=2..3 -> half=12.5..16.0m）
        RoadCorridorSpec("uchibori-south-w", 13.3, [(-480.0, 365.0), (-250.0, 365.0)]),
        RoadCorridorSpec("uchibori-south-e", 13.3, [(250.0, 365.0), (500.0, 365.0)]),
        RoadCorridorSpec(
            "nav-road-uchibori-curve",
            12.35,
            [(-253.0, 365.0), (-165.0, 378.0), (0.0, 390.0), (165.0, 378.0), (255.0, 365.0)],
            curved=True,
        ),
        RoadCorridorSpec("uchibori-west", 16.8, [(-350.0, 355.0), (-350.0, 865.0)]),
        RoadCorridorSpec("uchibori-north", 16.8, [(-365.0, 850.0), (200.0, 850.0)]),
        RoadCorridorSpec("uchibori-east", 16.8, [(0.0, 365.0), (0.0, 865.0)]),
        # 永代通り (x=-268: 13.3m)・西通り (x=-156: 7.6m)・東通り/中央通り (x=156: 13.0m)・馬場先門通り (x=270: 13.3m)・日比谷通り南 (x=0: 16.8m)
        RoadCorridorSpec("eitai-dori", 13.3, [(-268.0, -90.0), (-268.0, 375.0)]),
        RoadCorridorSpec("marunouchi-west-st", 7.6, [(-156.0, -10.0), (-156.0, 265.0)]),
        RoadCorridorSpec("chuo-dori-ns", 13.0, [(156.0, -780.0), (156.0, 865.0)]),
        RoadCorridorSpec("babasaki-kajibashi", 13.3, [(270.0, -90.0), (270.0, 375.0)]),
        RoadCorridorSpec("hibiya-south", 16.8, [(0.0, -920.0), (0.0, 15.0)]),
        # 銀座晴海通り (z=-350: 16.8m)・新橋汐留大通り (z=-750: 16.8m)・昭和通り (x=650: 21.6m)・外苑東 (x=-380: 12.5m)
        RoadCorridorSpec("harumi-dori", 16.8, [(-390.0, -350.0), (850.0, -350.0)]),
        RoadCorridorSpec("shimbashi-shiodome", 16.8, [(-260.0, -750.0), (700.0, -750.0)]),
        RoadCorridorSpec("showa-dori", 21.6, [(650.0, -920.0), (650.0, 920.0)]),
        RoadCorridorSpec("gaien-higashi", 12.5, [(-380.0, -365.0), (-380.0, 560.0)]),
        RoadCorridorSpec("aoyama-r246-main", 16.8, [(-380.0, 250.0), (-268.0, 250.0)]),
        RoadCorridorSpec("r246-connector", 15.2, [(-390.0, 95.0), (-260.0, 95.0)]),
    ]
    intersections = [
        ((-268.0, 5.0), 19.0),
        ((0.0, 5.0), 19.0),
        ((270.0, 5.0), 19.0),
        ((-268.0, 165.0), 19.0),
        ((0.0, 165.0), 19.0),
        ((270.0, 165.0), 19.0),
        ((-268.0, 250.0), 22.0),
        ((0.0, 250.0), 22.0),
        ((270.0, 250.0), 22.0),
        ((0.0, 365.0), 22.0),
        ((-350.0, 365.0), 22.0),
        ((-350.0, 850.0), 22.0),
        ((0.0, 850.0), 22.0),
        ((156.0, 850.0), 21.0),
        ((0.0, -350.0), 23.0),
        ((156.0, -350.0), 23.0),
        ((650.0, -350.0), 27.0),
        ((0.0, -750.0), 23.0),
        ((650.0, -750.0), 27.0),
        ((650.0, 5.0), 26.0),
        ((650.0, 250.0), 27.0),
    ]
    exclusions = [
        # 東京駅赤レンガ駅舎 & 丸の内駅前石畳広場 (KITTE x=201 / オアゾ x=-182 は外に保つ)
        BoxExclusion("tokyo_station_core", -166.0, 166.0, -72.0, -8.0, 0.15),
        # 皇居内濠 5水域 + 石垣マージン
        BoxExclusion("moat_wadakura", -218.0, -32.0, 265.0, 343.0, 0.12),
        BoxExclusion("moat_hibiya", 32.0, 218.0, 265.0, 343.0, 0.12),
        BoxExclusion("moat_ote", -473.0, -287.0, 265.0, 343.0, 0.12),
        BoxExclusion("moat_babasaki_s", 289.0, 475.0, 265.0, 343.0, 0.12),
        BoxExclusion("moat_nijubashi", -118.0, 238.0, 413.0, 497.0, 0.12),
        # 皇居外苑芝生広場
        BoxExclusion("kokyo_lawn", -265.0, 265.0, 326.0, 362.0, 0.15),
    ]
    return DistrictSpec(
        district_id="tokyo",
        projection="marunouchi",
        bounds=(-345.0, 820.0, -880.0, 920.0),
        ward_urls={
            "13101_chiyoda": WARD_BASE_URLS["13101_chiyoda"],
            "13102_chuo": WARD_BASE_URLS["13102_chuo"],
            "13103_minato": WARD_BASE_URLS["13103_minato"],
        },
        output_glb_name="tokyo_plateau_buildings.glb",
        exclusions=exclusions,
        excluded_gml_names={"東京駅", "東京駅丸の内駅舎"},
        road_corridors=roads,
        intersections=intersections,
        cell_size_m=400.0,
        max_far_house_dist_m=150.0,
        min_house_area_far_sqm=48.0,
    )


def build_shinjuku_spec() -> DistrictSpec:
    """西新宿・東京都庁・新宿駅・歌舞伎町エリア定義（単一グローバル座標系）。"""
    roads = [
        RoadCorridorSpec("shinjuku-ryogoku-belt", 19.0, [(-2750.0, -2850.0), (-600.0, -2850.0)]),
        RoadCorridorSpec("outer-north-rim", 19.0, [(-2750.0, -5150.0), (-600.0, -5150.0)]),
        RoadCorridorSpec("yamate-north", 19.0, [(-1640.0, -3900.0), (-1640.0, -1800.0)]),
        RoadCorridorSpec("meiji-shinjuku", 16.5, [(-920.0, -3900.0), (-920.0, -1800.0)]),
        RoadCorridorSpec(
            "gt-road-shinjuku-ns-link", 17.5, [(-1810.0, -3600.0), (-1810.0, -2200.0)]
        ),
        RoadCorridorSpec("nishi-shinjuku-belt-2", 18.5, [(-2750.0, -1850.0), (-600.0, -1850.0)]),
        RoadCorridorSpec("nishi-shinjuku-belt-3", 18.5, [(-2750.0, -3400.0), (-600.0, -3400.0)]),
    ]
    intersections = [
        ((-1640.0, -1850.0), 25.0),
        ((-920.0, -1850.0), 24.0),
        ((-920.0, -3400.0), 24.0),
        ((-1810.0, -2850.0), 25.0),
    ]
    exclusions = [
        # 東京都庁第一本庁舎 (x=-1808.7, z=-3065.9, 112x74m + クリアランス)
        BoxExclusion("gt-landmark-tocho", -1878.0, -1738.0, -3116.0, -3015.0, 0.15),
    ]
    return DistrictSpec(
        district_id="shinjuku",
        projection="global",
        bounds=(-2650.0, -750.0, -3750.0, -2050.0),
        ward_urls={
            "13104_shinjuku": WARD_BASE_URLS["13104_shinjuku"],
            "13113_shibuya": WARD_BASE_URLS["13113_shibuya"],
            "13114_nakano": WARD_BASE_URLS["13114_nakano"],
        },
        output_glb_name="shinjuku_plateau_buildings.glb",
        exclusions=exclusions,
        excluded_gml_names={"東京都庁第一本庁舎"},
        road_corridors=roads,
        intersections=intersections,
        cell_size_m=400.0,
        max_far_house_dist_m=150.0,
        min_house_area_far_sqm=50.0,
    )


def build_odaiba_spec() -> DistrictSpec:
    """お台場・レインボーブリッジ・フジテレビ・有明・芝浦エリア定義（単一グローバル座標系）。"""
    roads = [
        RoadCorridorSpec("bayshore-r357-rainbow", 19.0, [(3400.0, 2820.0), (6750.0, 2820.0)]),
        RoadCorridorSpec("tsukiji-toyosu-belt", 18.0, [(3400.0, 2050.0), (6750.0, 2050.0)]),
        RoadCorridorSpec("kiyosumi-rinkai", 17.0, [(3690.0, 1850.0), (3690.0, 4500.0)]),
        RoadCorridorSpec("mitsume-ariake", 18.0, [(3600.0, 1850.0), (3600.0, 4500.0)]),
    ]
    intersections = [
        ((3600.0, 2150.0), 24.0),
        ((3600.0, 3650.0), 24.0),
    ]
    exclusions = [
        # レインボーブリッジ 960x36m (x=4727.7, z=2819.7)
        BoxExclusion("gt-landmark-rainbow-bridge", 4220.0, 5235.0, 2786.0, 2854.0, 0.10),
        # フジテレビ本社ビル 146x64m (x=5732.6, z=3867.1)
        BoxExclusion("gt-landmark-fuji-tv", 5648.0, 5818.0, 3824.0, 3910.0, 0.15),
        # 東京湾水面 (x=4100..5350, z=1800..4600)
        BoxExclusion("tokyo_bay_water", 4090.0, 5360.0, 1790.0, 4610.0, 0.10),
    ]
    return DistrictSpec(
        district_id="odaiba",
        projection="global",
        bounds=(3500.0, 6650.0, 1950.0, 4450.0),
        ward_urls={
            "13103_minato": WARD_BASE_URLS["13103_minato"],
            "13108_koto": WARD_BASE_URLS["13108_koto"],
        },
        output_glb_name="odaiba_plateau_buildings.glb",
        exclusions=exclusions,
        excluded_gml_names={"フジテレビ本社ビル"},
        road_corridors=roads,
        intersections=intersections,
        cell_size_m=450.0,
        max_far_house_dist_m=220.0,
        min_house_area_far_sqm=30.0,
    )


def build_skytree_spec() -> DistrictSpec:
    """押上・東京スカイツリー・向島・業平エリア定義（単一グローバル座標系）。"""
    roads = [
        RoadCorridorSpec("asakusa-dori-skytree", 19.0, [(7850.0, -5150.0), (9850.0, -5150.0)]),
        RoadCorridorSpec("east-sumida-corridor", 17.5, [(8820.0, -6050.0), (8820.0, -4200.0)]),
    ]
    exclusions = [
        # 東京スカイツリー 78x78m (x=9053.6, z=-5334.8)
        BoxExclusion("gt-landmark-skytree", 9002.0, 9106.0, -5386.0, -5282.0, 0.12),
    ]
    return DistrictSpec(
        district_id="skytree",
        projection="global",
        bounds=(7950.0, 9750.0, -5980.0, -4300.0),
        ward_urls={
            "13107_sumida": WARD_BASE_URLS["13107_sumida"],
        },
        output_glb_name="skytree_plateau_buildings.glb",
        exclusions=exclusions,
        excluded_gml_names={"東京スカイツリー"},
        road_corridors=roads,
        intersections=[((8820.0, -5150.0), 25.0)],
        cell_size_m=400.0,
        max_far_house_dist_m=120.0,
        min_house_area_far_sqm=58.0,
    )


def build_sangenjaya_spec() -> DistrictSpec:
    """三軒茶屋・キャロットタワー・太子堂・駒沢エリア定義（単一グローバル座標系）。"""
    roads = [
        RoadCorridorSpec("sangenjaya-tsukiji-belt", 18.0, [(-4700.0, 2050.0), (-2600.0, 2050.0)]),
        RoadCorridorSpec(
            "tamagawa-r246-diagonal",
            18.0,
            [(-2500.0, 910.0), (-3100.0, 1020.0), (-3850.0, 1140.0), (-4600.0, 1260.0)],
        ),
        RoadCorridorSpec("meguro-bayshore-belt", 18.5, [(-4700.0, 2820.0), (-2600.0, 2820.0)]),
        RoadCorridorSpec("chazawa-nakano", 16.5, [(-3100.0, 950.0), (-3100.0, 2950.0)]),
        RoadCorridorSpec("kannana-ring7", 19.0, [(-4600.0, 1100.0), (-4600.0, 2950.0)]),
    ]
    intersections = [
        ((-3100.0, 1020.0), 24.0),
        ((-4600.0, 1260.0), 25.0),
        ((-3100.0, 2150.0), 24.0),
    ]
    exclusions = [
        # キャロットタワー 58x52m (x=-3856.8, z=2036.5)
        BoxExclusion("gt-landmark-carrot-tower", -3898.0, -3815.0, 1998.0, 2075.0, 0.15),
    ]
    return DistrictSpec(
        district_id="sangenjaya",
        projection="global",
        bounds=(-4580.0, -2700.0, 1180.0, 2880.0),
        ward_urls={
            "13112_setagaya": WARD_BASE_URLS["13112_setagaya"],
        },
        output_glb_name="sangenjaya_plateau_buildings.glb",
        exclusions=exclusions,
        excluded_gml_names={"キャロットタワー"},
        road_corridors=roads,
        intersections=intersections,
        cell_size_m=400.0,
        max_far_house_dist_m=95.0,
        min_house_area_far_sqm=78.0,
    )


DISTRICT_FACTORIES = {
    "tokyo": build_tokyo_spec,
    "shinjuku": build_shinjuku_spec,
    "odaiba": build_odaiba_spec,
    "skytree": build_skytree_spec,
    "sangenjaya": build_sangenjaya_spec,
}

# 各地区の360度レビュー用代表視点 (スポーン位置中心 cx, cz, ground_span)
REVIEW_CENTERS = {
    "tokyo": (1.75, 26.0, 1400.0),
    "shinjuku": (-1810.0, -2844.0, 1800.0),
    "odaiba": (4480.0, 2826.0, 2400.0),
    "skytree": (8820.0, -5144.0, 1700.0),
    "sangenjaya": (-3580.0, 2044.0, 1700.0),
}


def render_district_review(spec: DistrictSpec, review_dir: Path) -> None:
    """生成済みシーン（GLB 出力直後）で360度・俯瞰・ドライバー視点レンダリングを出力する。"""
    dist_dir = review_dir / spec.district_id
    dist_dir.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene

    # レビュー時は LOD1 / LOD2 を非表示にして LOD0 詳細建築のみを描画
    for obj in bpy.data.objects:
        if obj.name.startswith("PlateauProxyTile_") or obj.name.startswith("PlateauMidTile_"):
            obj.hide_render = True
            obj.hide_viewport = True

    avail_engines = [
        e.identifier for e in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items
    ]
    if "BLENDER_EEVEE_NEXT" in avail_engines:
        scene.render.engine = "BLENDER_EEVEE_NEXT"
    elif "BLENDER_EEVEE" in avail_engines:
        scene.render.engine = "BLENDER_EEVEE"

    scene.render.resolution_x = 960
    scene.render.resolution_y = 540
    scene.render.image_settings.file_format = "PNG"

    world = scene.world
    if world is None:
        world = bpy.data.worlds.new("ReviewWorld")
        scene.world = world
    if not world.use_nodes:
        world.use_nodes = True
    bg = next((n for n in world.node_tree.nodes if n.type == "BACKGROUND"), None)
    if bg:
        bg.inputs["Color"].default_value = (0.52, 0.62, 0.78, 1.0)
        bg.inputs["Strength"].default_value = 0.9

    cx, cz, span = REVIEW_CENTERS[spec.district_id]
    b_min_x, b_max_x, b_min_z, b_max_z = spec.bounds
    mid_x = 0.5 * (b_min_x + b_max_x)
    mid_z = 0.5 * (b_min_z + b_max_z)

    # 地面メッシュ（アスファルト基調）
    g_bm = bmesh.new()
    bmesh.ops.create_grid(g_bm, x_segments=2, y_segments=2, size=max(span, 2400.0))
    g_mesh = bpy.data.meshes.new("ReviewGroundMesh")
    g_bm.to_mesh(g_mesh)
    g_bm.free()
    g_obj = bpy.data.objects.new("ReviewGround", g_mesh)
    g_obj.location = Vector((mid_x, -mid_z, -0.05))
    g_mat = bpy.data.materials.new("ReviewGroundMat")
    g_mat.use_nodes = True
    bsdf_g = next(n for n in g_mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf_g.inputs["Base Color"].default_value = (0.14, 0.15, 0.17, 1.0)
    bsdf_g.inputs["Roughness"].default_value = 0.85
    g_mesh.materials.append(g_mat)
    scene.collection.objects.link(g_obj)

    # 道路オーバーレイ（建物が道路を塞いでいないか視覚確認するためのシアン帯）
    r_bm = bmesh.new()
    for corridor in spec.road_corridors:
        pts = corridor.points
        hw = corridor.radius * 0.68
        for i in range(len(pts) - 1):
            ax, az = pts[i]
            bx, bz = pts[i + 1]
            dx, dz = bx - ax, bz - az
            slen = math.hypot(dx, dz)
            if slen < 1.0:
                continue
            rx, rz = -dz / slen * hw, dx / slen * hw
            v0 = r_bm.verts.new(Vector((ax + rx, -(az + rz), 0.12)))
            v1 = r_bm.verts.new(Vector((ax - rx, -(az - rz), 0.12)))
            v2 = r_bm.verts.new(Vector((bx - rx, -(bz - rz), 0.12)))
            v3 = r_bm.verts.new(Vector((bx + rx, -(bz + rz), 0.12)))
            with contextlib.suppress(Exception):
                r_bm.faces.new([v0, v1, v2, v3])
    r_mesh = bpy.data.meshes.new("ReviewRoadOverlay")
    r_bm.to_mesh(r_mesh)
    r_bm.free()
    r_obj = bpy.data.objects.new("ReviewRoadOverlay", r_mesh)
    r_mat = bpy.data.materials.new("ReviewRoadOverlayMat")
    r_mat.use_nodes = True
    bsdf_r = next(n for n in r_mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf_r.inputs["Base Color"].default_value = (0.12, 0.58, 0.72, 1.0)
    r_mesh.materials.append(r_mat)
    scene.collection.objects.link(r_obj)

    # 日光ライト
    for idx, (rot_z, energy) in enumerate([(32.0, 2.2), (-140.0, 0.9)]):
        ldata = bpy.data.lights.new(name=f"Sun_{idx}", type="SUN")
        ldata.energy = energy
        lobj = bpy.data.objects.new(name=f"Sun_{idx}", object_data=ldata)
        scene.collection.objects.link(lobj)
        lobj.rotation_euler = (math.radians(52), 0.0, math.radians(rot_z))

    cam_data = bpy.data.cameras.new("ReviewCam")
    cam_data.lens = 24.0
    cam_data.clip_end = 5000.0
    cam_obj = bpy.data.objects.new("ReviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    # Blender 座標は (world_x, -world_z, world_y)
    bx, by = cx, -cz
    views = [
        ("01_spawn_street_east", (bx - 40.0, by, 4.2), (bx + 120.0, by, 12.0), 26.0),
        ("02_spawn_street_north", (bx, by - 40.0, 4.2), (bx, by + 120.0, 12.0), 26.0),
        ("03_oblique_sw", (bx - 220.0, by - 220.0, 115.0), (bx, by, 18.0), 24.0),
        ("04_oblique_ne", (bx + 220.0, by + 220.0, 115.0), (bx, by, 18.0), 24.0),
        ("05_birdseye_overview", (mid_x, -mid_z - 120.0, 1150.0), (mid_x, -mid_z, 0.0), 22.0),
    ]
    for stem, loc, tgt, lens in views:
        cam_data.lens = lens
        cam_obj.location = Vector(loc)
        direction = Vector(tgt) - Vector(loc)
        cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        out_path = dist_dir / f"{stem}.png"
        scene.render.filepath = str(out_path)
        bpy.ops.render.render(write_still=True)
        print(f"[REVIEW] Rendered {out_path}")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Project PLATEAU 全5地区 400m分割 3D建築 LOD GLB ジェネレータ"
    )
    parser.add_argument(
        "--districts",
        default="tokyo,shinjuku,odaiba,skytree,sangenjaya",
        help="カンマ区切りの生成対象地区リスト",
    )
    parser.add_argument(
        "--review-dir",
        default="",
        help="指定時に全地区の360度・俯瞰レビュー PNG を出力するディレクトリ",
    )
    args = parser.parse_args()

    target_ids = [d.strip() for d in args.districts.split(",") if d.strip()]
    unknown = [d for d in target_ids if d not in DISTRICT_FACTORIES]
    if unknown:
        raise ValueError(f"Unknown district(s): {unknown}")

    review_dir = Path(args.review_dir) if args.review_dir else None
    summaries: list[dict] = []

    for d_id in target_ids:
        spec = DISTRICT_FACTORIES[d_id]()
        summary = build_district_plateau_glb(spec)
        summaries.append(summary)
        if review_dir is not None:
            render_district_review(spec, review_dir)
        clean_scene()

    cache_out = resolve_temp_dir("plateau_districts") / "all_districts_summary.json"
    merged_by_id: dict[str, dict] = {}
    if cache_out.exists():
        try:
            for item in json.loads(cache_out.read_text(encoding="utf-8")):
                if isinstance(item, dict) and item.get("district"):
                    merged_by_id[str(item["district"])] = item
        except Exception:
            merged_by_id = {}
    for s in summaries:
        merged_by_id[str(s["district"])] = s
    ordered_summaries = [merged_by_id[k] for k in DISTRICT_FACTORIES if k in merged_by_id]
    cache_out.write_text(
        json.dumps(ordered_summaries, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"[PLATEAU-ALL] Wrote generation summary & BatchTable catalog to {cache_out}")

    repo_root = resolve_repo_root(__file__)
    for s in summaries:
        assert s["roadIntrusionTriangles"] == 0, f"{s['district']} had road intrusions!"
        assert s["sizeMb"] <= 15.0, f"{s['district']} GLB too large: {s['sizeMb']} MB"
        print(
            f"  OK {s['district']:12s} | {s['sizeMb']:5.2f} MB | {s['keptShells']:4d} shells | "
            f"{s['cellCount']:2d} cells | LOD0={s['lod0Faces']}f | intrusions=0 "
            f"({os.path.relpath(s['glbPath'], repo_root)})"
        )


if __name__ == "__main__":
    main()
