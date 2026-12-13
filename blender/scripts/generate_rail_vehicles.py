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
Blender Procedural Modeling Script: 東京 都市鉄道車両フルラインナップ（3車種×先頭/中間 = 6アーキタイプ）

出力アセット (Draco 圧縮 GLB):
  apps/web/public/models/urban_trains.glb

座標・正規化規約 (Blender Z-up → glTF Y-up 自動変換):
  - 実寸メートルで精密造形した後、各基準寸法 `(W_ref, L_ref, H_ref)` で
    `X ∈ [-0.5, 0.5]`, `Y ∈ [-0.5, 0.5]`, `Z ∈ [0.0000, 1.0000]` へ正規化してエクスポートする。
  - Why 正規化するか:
    Three.js `UrbanTransitSystem` が路線別の実寸法 `(carWidthM, carHeightM, carLengthM)` で
    そのまま InstancedMesh スケール適用しつつ、全路線の車輪底面を `Y = 0.0000m`（レール上面厳密接地）
    および渋谷 JR ガード・銀座線駅舎クリアランスへ 1mm 誤差なく一致させるため。
  - Blender -Y = 進行方向 (+Z in Three.js)、Blender +Z = 上方向 (+Y in Three.js)。

収録アーキタイプ:
  1. TrainCommuterLead_* / TrainCommuterMid_*
     JR東日本 E235/E233系・東京メトロ銀座線・東武・世田谷線 汎用通勤電車
     (基準寸法: W=2.95m, L=18.50m, H=3.45m, 4扉, AU737屋上空調, シングルアームパンタグラフ, ボルスタレス台車)
  2. TrainShinkansenLead_* / TrainShinkansenMid_*
     東海道新幹線 N700S系 (基準寸法: W=3.35m, L=22.00m, H=3.55m, デュアルスプリームウィング先頭ノーズ,
     フルスカート覆い, 二重コバルトブルー帯, 小型丸角客室窓, 空力パンタグラフカバー)
  3. TrainMonorailLead_* / TrainMonorailMid_*
     ゆりかもめ 7500系 臨海新交通 (基準寸法: W=2.48m, L=12.50m, H=3.20m, 前面パノラマ展望窓,
     ワイド側窓, コンパクト屋上空調, 案内軌条ゴムタイヤ台車)

360度収束レビュー用レンダリング機能 (`--render-review`) 付き（実寸復元してスタジオ撮影）。
"""

from __future__ import annotations

import argparse
import contextlib
import math
import sys
from dataclasses import dataclass
from pathlib import Path

import bpy

# isort: split
# Why not: bpy 単体 wheel では import bpy 後に bmesh / mathutils が sys.modules へ登録されるため。
import bmesh
from mathutils import Euler, Matrix, Vector

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from common.export_utils import export_glb  # noqa: E402
from common.scene_utils import clean_scene, resolve_repo_root  # noqa: E402

# ==============================================================================
# 基準実寸定義（Three.js 側の TRAIN_LIVERIES と整合）
# ==============================================================================

COMMUTER_REF = (2.95, 18.50, 3.45)  # (W, L, H) in meters
SHINKANSEN_REF = (3.35, 22.00, 3.55)
MONORAIL_REF = (2.48, 12.50, 3.20)


# ==============================================================================
# PBR マテリアル & BMesh 共通ヘルパー
# ==============================================================================


def create_pbr_material(
    name: str,
    base_color: tuple[float, float, float, float],
    *,
    metallic: float = 0.0,
    roughness: float = 0.5,
    coat_weight: float = 0.0,
    emission_color: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
) -> bpy.types.Material:
    """Principled BSDF PBR マテリアルを作成する。"""
    mat = bpy.data.materials.new(name=name)
    nodes = mat.node_tree.nodes
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
    if "Base Color" in bsdf.inputs:
        bsdf.inputs["Base Color"].default_value = base_color
    if "Metallic" in bsdf.inputs:
        bsdf.inputs["Metallic"].default_value = metallic
    if "Roughness" in bsdf.inputs:
        bsdf.inputs["Roughness"].default_value = roughness
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
    if emission_color is not None and "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = emission_color
    if emission_strength > 0.0 and "Emission Strength" in bsdf.inputs:
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def finalize_normalized_train_part(
    bm: bmesh.types.BMesh,
    name: str,
    material: bpy.types.Material,
    ref_size: tuple[float, float, float],
    *,
    smooth: bool = True,
    auto_smooth_deg: float = 36.0,
    merge_dist: float = 0.002,
) -> bpy.types.Object:
    """実寸 BMesh を `(1/W, 1/L, 1/H)` で正規化し、クリーンな法線・UV 付き Mesh Object を生成する。"""
    if merge_dist > 0.0 and len(bm.verts) > 0:
        bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=merge_dist)

    # 先に実寸空間でハードエッジ判定を行ってから正規化スケールすると角折れ角度が正確になる
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    if smooth and auto_smooth_deg < 179.0:
        sharp_rad = math.radians(auto_smooth_deg)
        sharp_edges = [
            e for e in bm.edges if len(e.link_faces) == 2 and e.calc_face_angle(0.0) > sharp_rad
        ]
        if sharp_edges:
            bmesh.ops.split_edges(bm, edges=sharp_edges)

    ref_w, ref_l, ref_h = ref_size
    norm_mat = Matrix.Diagonal((1.0 / ref_w, 1.0 / ref_l, 1.0 / ref_h, 1.0))
    bmesh.ops.transform(bm, matrix=norm_mat, verts=bm.verts[:])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])

    uv_layer = bm.loops.layers.uv.verify()
    for face in bm.faces:
        n = face.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in face.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                loop[uv_layer].uv = (co.x + 0.5, co.y + 0.5)
            elif ax >= ay:
                loop[uv_layer].uv = (co.y + 0.5, co.z)
            else:
                loop[uv_layer].uv = (co.x + 0.5, co.z)

    for f in bm.faces:
        f.smooth = smooth

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    mesh.materials.append(material)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def add_beveled_box(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    size: tuple[float, float, float],
    *,
    bevel: float = 0.0,
    segments: int = 2,
    rot_euler: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> None:
    """面取り付きボックスを BMesh へ追加する。"""
    sx, sy, sz = size
    ret = bmesh.ops.create_cube(bm, size=1.0)
    verts = ret["verts"]
    bmesh.ops.transform(bm, matrix=Matrix.Diagonal((sx, sy, sz, 1.0)), verts=verts)

    if bevel > 0.0:
        vset = set(verts)
        edges = [e for e in bm.edges if e.verts[0] in vset and e.verts[1] in vset]
        max_b = min(sx, sy, sz) * 0.40
        b_res = bmesh.ops.bevel(
            bm,
            geom=edges,
            offset=min(bevel, max_b),
            segments=segments,
            affect="EDGES",
            clamp_overlap=True,
        )
        verts = [v for v in vset.union(b_res.get("verts", [])) if v.is_valid]

    rx, ry, rz = rot_euler
    if abs(rx) > 1e-6 or abs(ry) > 1e-6 or abs(rz) > 1e-6:
        rot_mat = Euler((rx, ry, rz), "XYZ").to_matrix().to_4x4()
        bmesh.ops.transform(bm, matrix=rot_mat, verts=verts)

    bmesh.ops.transform(bm, matrix=Matrix.Translation(Vector(center)), verts=verts)


def add_cylinder(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    *,
    radius: float,
    depth: float,
    segments: int = 18,
    axis: str = "X",
) -> None:
    """車輪・軸箱・コイルバネ・碍子用の円柱を追加する。"""
    ret = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius,
        depth=depth,
    )
    verts = ret["verts"]
    if axis == "X":
        bmesh.ops.transform(
            bm,
            matrix=Euler((0.0, math.radians(90.0), 0.0), "XYZ").to_matrix().to_4x4(),
            verts=verts,
        )
    elif axis == "Y":
        bmesh.ops.transform(
            bm,
            matrix=Euler((math.radians(90.0), 0.0, 0.0), "XYZ").to_matrix().to_4x4(),
            verts=verts,
        )
    bmesh.ops.transform(bm, matrix=Matrix.Translation(Vector(center)), verts=verts)


def add_lofted_tube(
    bm: bmesh.types.BMesh,
    rings: list[list[tuple[float, float, float]]],
    *,
    cap_start: bool = True,
    cap_end: bool = True,
) -> None:
    """閉じた断面リング列をロフトして水密スカルプト車体シェルを構築する。"""
    if len(rings) < 2:
        return
    n_pts = len(rings[0])
    ring_verts = [[bm.verts.new(Vector(p)) for p in ring] for ring in rings]

    for i in range(len(ring_verts) - 1):
        r0 = ring_verts[i]
        r1 = ring_verts[i + 1]
        for j in range(n_pts):
            jn = (j + 1) % n_pts
            with contextlib.suppress(ValueError):
                bm.faces.new((r0[j], r0[jn], r1[jn], r1[j]))

    if cap_start:
        c0 = sum((v.co for v in ring_verts[0]), Vector((0.0, 0.0, 0.0))) / n_pts
        cv0 = bm.verts.new(c0)
        for j in range(n_pts):
            jn = (j + 1) % n_pts
            with contextlib.suppress(ValueError):
                bm.faces.new((cv0, ring_verts[0][jn], ring_verts[0][j]))

    if cap_end:
        c1 = sum((v.co for v in ring_verts[-1]), Vector((0.0, 0.0, 0.0))) / n_pts
        cv1 = bm.verts.new(c1)
        for j in range(n_pts):
            jn = (j + 1) % n_pts
            with contextlib.suppress(ValueError):
                bm.faces.new((cv1, ring_verts[-1][j], ring_verts[-1][jn]))


def add_thick_surface_patch(
    bm: bmesh.types.BMesh,
    outer_grid: list[list[Vector]],
    inner_grid: list[list[Vector]],
) -> None:
    """2枚の対応グリッドから水密曲面パネル（先頭ガラス・帯等）を構築する。"""
    nv = len(outer_grid)
    nu = len(outer_grid[0])
    out_v = [[bm.verts.new(p) for p in row] for row in outer_grid]
    in_v = [[bm.verts.new(p) for p in row] for row in inner_grid]

    for j in range(nv - 1):
        for i in range(nu - 1):
            with contextlib.suppress(ValueError):
                bm.faces.new((out_v[j][i], out_v[j][i + 1], out_v[j + 1][i + 1], out_v[j + 1][i]))
            with contextlib.suppress(ValueError):
                bm.faces.new((in_v[j][i], in_v[j + 1][i], in_v[j + 1][i + 1], in_v[j][i + 1]))

    for i in range(nu - 1):
        try:
            bm.faces.new((out_v[0][i], in_v[0][i], in_v[0][i + 1], out_v[0][i + 1]))
            bm.faces.new(
                (out_v[nv - 1][i + 1], in_v[nv - 1][i + 1], in_v[nv - 1][i], out_v[nv - 1][i])
            )
        except ValueError:
            pass
    for j in range(nv - 1):
        try:
            bm.faces.new((out_v[j + 1][0], in_v[j + 1][0], in_v[j][0], out_v[j][0]))
            bm.faces.new(
                (out_v[j][nu - 1], in_v[j][nu - 1], in_v[j + 1][nu - 1], out_v[j + 1][nu - 1])
            )
        except ValueError:
            pass


# ==============================================================================
# 共通鉄道部品（ボルスタレス台車・シングルアームパンタグラフ・AU737空調）
# ==============================================================================


def add_rail_bogie(
    bm_bogie: bmesh.types.BMesh,
    *,
    center_y: float,
    wheel_radius: float = 0.43,
    gauge_m: float = 1.067,
    wheelbase_m: float = 2.10,
    is_rubber_agt: bool = False,
) -> None:
    """2軸ボルスタレス台車（鋼鉄車輪・フランジ・軸箱・側梁・空気バネ）を造形する。

    接地厳密保証: 車輪最下端が正確に `Z = 0.0000m` (`center_z = wheel_radius`)。
    """
    cz = wheel_radius
    half_g = gauge_m * 0.5
    half_wb = wheelbase_m * 0.5
    wheel_w = 0.22 if is_rubber_agt else 0.135

    for dy in (-half_wb, half_wb):
        wy = center_y + dy
        # 車軸
        add_cylinder(
            bm_bogie, (0.0, wy, cz), radius=0.085, depth=gauge_m + 0.34, segments=12, axis="X"
        )
        for side in (-1.0, 1.0):
            wx = side * half_g
            # 車輪踏面（最下端 Z = 0.0000m）
            add_cylinder(
                bm_bogie, (wx, wy, cz), radius=wheel_radius, depth=wheel_w, segments=20, axis="X"
            )
            if not is_rubber_agt:
                # 鉄道車輪内フランジ（レール内側へ僅かに張り出すが接地高を狂わせないよう同半径内）
                add_cylinder(
                    bm_bogie,
                    (wx - side * 0.055, wy, cz + 0.01),
                    radius=wheel_radius - 0.01,
                    depth=0.032,
                    segments=18,
                    axis="X",
                )
            # 外側軸箱（アクスルボックス）
            add_beveled_box(
                bm_bogie,
                (side * (half_g + 0.19), wy, cz + 0.02),
                (0.18, 0.34, 0.28),
                bevel=0.025,
                segments=1,
            )

    # 左右台車側梁（サイドフレーム）＆中央空気バネ枕梁
    for side in (-1.0, 1.0):
        add_beveled_box(
            bm_bogie,
            (side * (half_g + 0.18), center_y, cz + 0.14),
            (0.14, wheelbase_m + 0.45, 0.22),
            bevel=0.025,
            segments=1,
        )
        # 空気バネ（エアスプリング）
        add_cylinder(
            bm_bogie,
            (side * (half_g + 0.16), center_y, cz + 0.34),
            radius=0.22,
            depth=0.18,
            segments=14,
            axis="Z",
        )
    # 中心横梁（トランサム）
    add_beveled_box(
        bm_bogie,
        (0.0, center_y, cz + 0.16),
        (gauge_m + 0.30, 0.56, 0.24),
        bevel=0.02,
        segments=1,
    )


def add_single_arm_pantograph(
    bm_roof: bmesh.types.BMesh,
    bm_bogie: bmesh.types.BMesh,
    *,
    center_y: float,
    base_z: float,
    max_top_z: float,
) -> None:
    """JR東日本・私鉄標準のシングルアームパンタグラフ＆碍子台座を構築する。"""
    avail_h = max(0.16, max_top_z - base_z)
    # 碍子（がいし）4本＋ベース枠
    for sx in (-0.42, 0.42):
        for sy in (-0.36, 0.36):
            add_cylinder(
                bm_roof,
                (sx, center_y + sy, base_z + 0.045),
                radius=0.055,
                depth=0.09,
                segments=10,
                axis="Z",
            )
    add_beveled_box(bm_bogie, (0.0, center_y, base_z + 0.10), (0.98, 0.84, 0.05), bevel=0.01)

    # 下枠アーム（斜め後方立ち上がり）＋上枠アーム（前方折り返し）＋舟体（すり板）
    # 全高が必ず max_top_z 以内に収まるよう厳密クランプ（渋谷JRガード架線クリアランス厳守）
    h1 = avail_h * 0.30
    h2 = avail_h * 0.30
    add_beveled_box(
        bm_bogie,
        (0.0, center_y + 0.18, base_z + 0.11 + h1 * 0.45),
        (0.08, 0.78, 0.045),
        bevel=0.008,
        rot_euler=(math.radians(10.0), 0.0, 0.0),
    )
    add_beveled_box(
        bm_bogie,
        (0.0, center_y + 0.12, base_z + 0.11 + h1 + h2 * 0.42),
        (0.52, 0.80, 0.038),
        bevel=0.008,
        rot_euler=(math.radians(-9.0), 0.0, 0.0),
    )
    # 集電舟（ホーン付きダブルすり板、max_top_z - 0.045m 以下に厳密クランプ）
    top_z = min(max_top_z - 0.045, base_z + 0.11 + h1 + h2)
    add_beveled_box(bm_roof, (0.0, center_y - 0.24, top_z), (1.32, 0.15, 0.036), bevel=0.008)


# ==============================================================================
# 車種 1: 通勤電車 (JR東日本 E235/E233系・銀座線・私鉄汎用)
# 基準実寸: W=2.95m, L=18.50m, H=3.45m
# ==============================================================================


def build_commuter_car(
    mats: dict[str, bpy.types.Material],
    *,
    is_lead: bool,
) -> list[bpy.types.Object]:
    """JR E235/E233系ベースの立体通勤電車（先頭車または中間車）を構築する。"""
    ref_w, ref_l, ref_h = COMMUTER_REF
    hw = ref_w * 0.5  # 1.475m
    hl = ref_l * 0.5  # 9.25m

    bm_body = bmesh.new()
    bm_stripe = bmesh.new()
    bm_window = bmesh.new()
    bm_roof = bmesh.new()
    bm_bogie = bmesh.new()
    bm_head = bmesh.new()

    # 車体断面ロフト（幅広裾絞りボディ＋丸みのある肩カントレール＋緩曲面ルーフ）
    z_floor = 0.92
    z_skirt = 0.72
    z_waist = 1.64
    z_cant = 2.94
    z_roof = 3.16  # 残り 0.29m は屋上 AU737 エアコン＆パンタグラフ（全高 3.45m 厳守）

    y_front = -hl + 0.08 if is_lead else -hl + 0.20
    y_rear = hl - 0.20
    y_stations = [
        y_front,
        y_front + (0.28 if is_lead else 0.12),
        y_front + (0.75 if is_lead else 0.35),
        y_rear - 0.35,
        y_rear - 0.12,
        y_rear,
    ]
    rings: list[list[tuple[float, float, float]]] = []
    for idx, y in enumerate(y_stations):
        # 先頭車の前面はわずかに丸み絞り込み＆傾斜を与えて E235 らしい立体顔を形成
        w_fac = 1.0
        z_r_drop = 0.0
        if is_lead and idx == 0:
            w_fac = 0.93
            z_r_drop = 0.09
        elif is_lead and idx == 1:
            w_fac = 0.985
            z_r_drop = 0.02
        elif idx in (0, len(y_stations) - 1):
            w_fac = 0.97

        w_bot = hw * 0.92 * w_fac
        w_max = hw * w_fac
        w_top = hw * 0.89 * w_fac
        zt = z_roof - z_r_drop
        zc = z_cant - z_r_drop * 0.6

        rings.append(
            [
                (0.0, y, z_floor),
                (-w_bot * 0.75, y, z_floor),
                (-w_bot, y, z_floor + 0.06),
                (-w_max, y, z_waist),
                (-w_max * 0.985, y, zc - 0.14),
                (-w_top, y, zc + 0.08),
                (-w_top * 0.54, y, zt - 0.02),
                (0.0, y, zt),
                (w_top * 0.54, y, zt - 0.02),
                (w_top, y, zc + 0.08),
                (w_max * 0.985, y, zc - 0.14),
                (w_max, y, z_waist),
                (w_bot, y, z_floor + 0.06),
                (w_bot * 0.75, y, z_floor),
            ]
        )
    add_lofted_tube(bm_body, rings, cap_start=True, cap_end=True)

    # 先頭車前面造形（E235 特徴の大型ブラックフェイス額縁＋運転台パノラマ窓＋行先表示＋排障器スカート）
    if is_lead:
        # 前面排障器（スカート: 下端 Z=0.34m でレール・台車に十分クリアランス）
        add_beveled_box(
            bm_bogie, (0.0, y_front + 0.22, 0.58), (2.46, 0.42, 0.42), bevel=0.05, segments=2
        )
        # 連結器（密着連結器＋電気連結器）
        add_beveled_box(bm_bogie, (0.0, y_front - 0.04, 0.78), (0.36, 0.28, 0.24), bevel=0.03)
        # ブラックフェイス額縁（前面全体を縁取る黒枠）
        add_beveled_box(
            bm_bogie, (0.0, y_front - 0.015, 2.04), (2.56, 0.09, 1.88), bevel=0.05, segments=2
        )
        # 前面カラー帯枠（E235 のグラデーション枠表現: 路線カラーで光る）
        add_beveled_box(bm_stripe, (0.0, y_front - 0.042, 1.24), (2.44, 0.05, 0.28), bevel=0.02)
        add_beveled_box(bm_stripe, (0.0, y_front - 0.038, 2.86), (2.36, 0.05, 0.14), bevel=0.015)
        # 運転台大型フロントガラス（中央貫通柱で左右2分割風）
        add_beveled_box(
            bm_window, (0.0, y_front - 0.048, 2.08), (2.32, 0.05, 0.92), bevel=0.03, segments=2
        )
        add_beveled_box(bm_bogie, (0.0, y_front - 0.068, 2.08), (0.08, 0.03, 0.94), bevel=0.01)
        # 前面 LED 行先表示器＆左右上部・下部前照灯（ヘッドライト）
        add_beveled_box(bm_head, (0.0, y_front - 0.058, 2.66), (1.36, 0.04, 0.22), bevel=0.015)
        for side in (-1.0, 1.0):
            add_beveled_box(
                bm_head, (side * 0.92, y_front - 0.062, 2.66), (0.30, 0.045, 0.16), bevel=0.02
            )
            add_beveled_box(
                bm_head, (side * 0.94, y_front - 0.060, 1.24), (0.28, 0.045, 0.13), bevel=0.02
            )
    else:
        # 中間車前側 連結幌（貫通幌）
        add_beveled_box(bm_bogie, (0.0, y_front - 0.08, 1.98), (1.28, 0.26, 2.06), bevel=0.04)

    # 後側 連結幌（先頭車・中間車共通）
    add_beveled_box(bm_bogie, (0.0, y_rear + 0.08, 1.98), (1.28, 0.26, 2.06), bevel=0.04)

    # 両側面の4扉（片側4箇所の両開き戸）＆連続客室窓＆路線カラー帯（腰帯＋肩帯）
    door_ys = (-5.75, -1.92, 1.92, 5.75) if not is_lead else (-5.20, -1.70, 1.95, 5.65)
    for side in (-1.0, 1.0):
        sx = side * (hw + 0.008)
        # 路線カラー腰帯（Z=1.42）＆幕板肩帯（Z=2.76）：乗務員扉の後ろ側から綺麗に開始して重なりゼロ
        stripe_y0 = y_front + (1.42 if is_lead else 0.18)
        stripe_y1 = y_rear - 0.18
        body_span_y = stripe_y1 - stripe_y0
        body_mid_y = (stripe_y0 + stripe_y1) * 0.5
        add_beveled_box(bm_stripe, (sx, body_mid_y, 1.44), (0.022, body_span_y, 0.25), bevel=0.006)
        add_beveled_box(bm_stripe, (sx, body_mid_y, 2.78), (0.022, body_span_y, 0.13), bevel=0.005)

        # 4箇所の両開き客用扉（帯より僅かに外側に枠を立ててドア輪郭をくっきり表現）
        for dy in door_ys:
            add_beveled_box(
                bm_bogie, (sx + side * 0.010, dy, 1.90), (0.024, 1.32, 1.84), bevel=0.01
            )
            for leaf in (-0.31, 0.31):
                add_beveled_box(
                    bm_window,
                    (sx + side * 0.020, dy + leaf, 2.12),
                    (0.020, 0.48, 0.86),
                    bevel=0.012,
                )
            add_beveled_box(
                bm_bogie, (sx + side * 0.024, dy, 1.90), (0.014, 0.032, 1.82), bevel=0.004
            )

        # 扉間の大型下降窓（黒サッシ枠＋反射窓ガラス）
        win_spans = (
            [
                (door_ys[0] + 0.78, door_ys[1] - 0.78),
                (door_ys[1] + 0.78, door_ys[2] - 0.78),
                (door_ys[2] + 0.78, door_ys[3] - 0.78),
                (door_ys[3] + 0.78, y_rear - 0.35),
            ]
            if is_lead
            else [
                (y_front + 0.35, door_ys[0] - 0.78),
                (door_ys[0] + 0.78, door_ys[1] - 0.78),
                (door_ys[1] + 0.78, door_ys[2] - 0.78),
                (door_ys[2] + 0.78, door_ys[3] - 0.78),
                (door_ys[3] + 0.78, y_rear - 0.35),
            ]
        )
        for wy0, wy1 in win_spans:
            wlen = wy1 - wy0
            if wlen < 0.35:
                continue
            wmid = (wy0 + wy1) * 0.5
            add_beveled_box(
                bm_bogie, (sx + side * 0.010, wmid, 2.14), (0.022, wlen + 0.06, 0.92), bevel=0.01
            )
            add_beveled_box(
                bm_window, (sx + side * 0.019, wmid, 2.14), (0.020, wlen - 0.04, 0.82), bevel=0.01
            )

        # 先頭車の乗務員室ドア＆小窓
        if is_lead:
            add_beveled_box(
                bm_bogie, (sx + side * 0.010, y_front + 1.05, 1.94), (0.024, 0.60, 1.72), bevel=0.01
            )
            add_beveled_box(
                bm_window,
                (sx + side * 0.020, y_front + 1.05, 2.22),
                (0.020, 0.42, 0.64),
                bevel=0.01,
            )

    # 屋上機器（AU737 集中式冷房装置カバー＋通風器＋列車無線アンテナ / 中間車はパンタグラフ付き）
    add_beveled_box(bm_roof, (0.0, 0.0, z_roof + 0.14), (1.76, 5.20, 0.26), bevel=0.06, segments=2)
    # 冷房放熱ファン暗色グリル2基
    for fy in (-1.35, 1.35):
        add_beveled_box(bm_bogie, (0.0, fy, z_roof + 0.265), (1.16, 1.24, 0.03), bevel=0.01)
    # 屋上ランボード（歩み板）
    for side in (-1.0, 1.0):
        add_beveled_box(
            bm_roof, (side * 1.06, 0.0, z_roof + 0.03), (0.18, ref_l - 1.4, 0.04), bevel=0.01
        )
    if is_lead:
        # 列車無線アンテナ＆WiMAX アンテナ（先頭車屋根前部）
        add_beveled_box(
            bm_roof, (0.0, y_front + 1.45, z_roof + 0.12), (0.34, 0.44, 0.20), bevel=0.03
        )
        add_beveled_box(
            bm_roof, (0.0, y_rear - 2.40, z_roof + 0.10), (1.10, 1.20, 0.16), bevel=0.04
        )
    else:
        # 中間車後部へシングルアームパンタグラフを搭載（全高 <= 3.45m 厳守）
        add_single_arm_pantograph(
            bm_roof, bm_bogie, center_y=5.40, base_z=z_roof - 0.02, max_top_z=ref_h
        )

    # 2軸ボルスタレス台車 × 前後2基 (min_z = 0.0000m 厳密保証) + 床下 VVVF インバータ/SIV/コンプレッサ箱
    add_rail_bogie(bm_bogie, center_y=-6.10, wheel_radius=0.43, gauge_m=1.067)
    add_rail_bogie(bm_bogie, center_y=6.10, wheel_radius=0.43, gauge_m=1.067)
    for by, blen, bw in ((-2.4, 2.2, 2.05), (0.2, 2.4, 2.10), (2.7, 1.9, 1.95)):
        add_beveled_box(
            bm_bogie, (0.0, by, z_skirt - 0.06), (bw, blen, 0.48), bevel=0.03, segments=1
        )

    prefix = "TrainCommuterLead" if is_lead else "TrainCommuterMid"
    objs = [
        finalize_normalized_train_part(
            bm_body, f"{prefix}_Body", mats["commuter_body"], COMMUTER_REF
        ),
        finalize_normalized_train_part(
            bm_stripe, f"{prefix}_Stripe", mats["commuter_stripe"], COMMUTER_REF
        ),
        finalize_normalized_train_part(bm_window, f"{prefix}_Window", mats["window"], COMMUTER_REF),
        finalize_normalized_train_part(bm_roof, f"{prefix}_Roof", mats["roof"], COMMUTER_REF),
        finalize_normalized_train_part(bm_bogie, f"{prefix}_Bogie", mats["bogie"], COMMUTER_REF),
    ]
    if is_lead:
        objs.append(
            finalize_normalized_train_part(
                bm_head, f"{prefix}_Headlight", mats["headlight"], COMMUTER_REF
            )
        )
    else:
        bm_head.free()
    return objs


# ==============================================================================
# 車種 2: 東海道新幹線 N700S系 (先頭車 デュアルスプリームウィングノーズ & 中間車)
# 基準実寸: W=3.35m, L=22.00m, H=3.55m
# ==============================================================================


@dataclass(frozen=True)
class ShinkansenStation:
    y: float
    z_bot: float
    z_mid: float
    z_shld: float
    z_top: float
    hw_bot: float
    hw_mid: float
    hw_shld: float
    hw_top: float


def interpolate_shinkansen(stations: list[ShinkansenStation], y: float) -> ShinkansenStation:
    if y <= stations[0].y:
        return stations[0]
    if y >= stations[-1].y:
        return stations[-1]
    for i in range(len(stations) - 1):
        a, b = stations[i], stations[i + 1]
        if a.y <= y <= b.y:
            t = (y - a.y) / max(b.y - a.y, 1e-6)
            return ShinkansenStation(
                y=y,
                z_bot=a.z_bot + (b.z_bot - a.z_bot) * t,
                z_mid=a.z_mid + (b.z_mid - a.z_mid) * t,
                z_shld=a.z_shld + (b.z_shld - a.z_shld) * t,
                z_top=a.z_top + (b.z_top - a.z_top) * t,
                hw_bot=a.hw_bot + (b.hw_bot - a.hw_bot) * t,
                hw_mid=a.hw_mid + (b.hw_mid - a.hw_mid) * t,
                hw_shld=a.hw_shld + (b.hw_shld - a.hw_shld) * t,
                hw_top=a.hw_top + (b.hw_top - a.hw_top) * t,
            )
    return stations[-1]


def build_shinkansen_car(
    mats: dict[str, bpy.types.Material],
    *,
    is_lead: bool,
) -> list[bpy.types.Object]:
    """東海道新幹線 N700S系（エアロ・デュアルスプリームウィング先頭車 / 中間車）を構築する。"""
    ref_w, ref_l, _ref_h = SHINKANSEN_REF
    hw = ref_w * 0.5  # 1.675m
    hl = ref_l * 0.5  # 11.00m

    bm_body = bmesh.new()
    bm_stripe = bmesh.new()
    bm_window = bmesh.new()
    bm_roof = bmesh.new()
    bm_bogie = bmesh.new()
    bm_head = bmesh.new()

    if is_lead:
        # N700S 象徴の 9.2m ロングダックビル空力ノーズ（滑らかな丸頭先端〜流線形キャノピー）
        stations = [
            ShinkansenStation(-11.00, 0.62, 0.72, 0.82, 0.86, 0.18, 0.26, 0.24, 0.14),
            ShinkansenStation(-10.72, 0.55, 0.76, 0.94, 1.02, 0.52, 0.68, 0.62, 0.36),
            ShinkansenStation(-10.10, 0.50, 0.84, 1.14, 1.26, 0.82, 1.02, 0.94, 0.58),
            ShinkansenStation(-8.80, 0.48, 0.96, 1.40, 1.56, 1.18, 1.38, 1.26, 0.82),
            ShinkansenStation(-7.10, 0.48, 1.08, 1.70, 1.94, 1.40, 1.58, 1.44, 0.98),
            ShinkansenStation(-5.40, 0.48, 1.18, 2.12, 2.54, 1.48, 1.64, 1.50, 1.06),
            ShinkansenStation(-3.60, 0.48, 1.24, 2.74, 3.30, 1.52, 1.67, 1.54, 1.12),
            ShinkansenStation(-1.80, 0.48, 1.28, 2.94, 3.44, 1.54, hw, 1.56, 1.18),
            ShinkansenStation(10.55, 0.48, 1.28, 2.94, 3.44, 1.54, hw, 1.56, 1.18),
            ShinkansenStation(10.84, 0.52, 1.28, 2.90, 3.38, 1.48, hw * 0.97, 1.50, 1.12),
        ]
    else:
        stations = [
            ShinkansenStation(-10.84, 0.52, 1.28, 2.90, 3.38, 1.48, hw * 0.97, 1.50, 1.12),
            ShinkansenStation(-10.55, 0.48, 1.28, 2.94, 3.44, 1.54, hw, 1.56, 1.18),
            ShinkansenStation(10.55, 0.48, 1.28, 2.94, 3.44, 1.54, hw, 1.56, 1.18),
            ShinkansenStation(10.84, 0.52, 1.28, 2.90, 3.38, 1.48, hw * 0.97, 1.50, 1.12),
        ]

    # ボディ上面と運転台キャノピーで完全に同一の断面関数を共有し、浮き・食い込みをゼロにする
    def eval_shinkansen_upper(st: ShinkansenStation, u: float) -> Vector:
        # u ∈ [-1, 1]: u=0 が頂点 (0, z_top), |u|=1 が肩 (hw_shld, z_shld)
        au = abs(u)
        s = -1.0 if u < 0.0 else 1.0
        if au <= 0.58:
            t = au / 0.58
            x = s * (st.hw_top * 0.58 * t)
            z = st.z_top - 0.06 * (t * t)
        else:
            t = (au - 0.58) / 0.42
            x = s * (st.hw_top * 0.58 + (st.hw_shld - st.hw_top * 0.58) * t)
            z = (st.z_top - 0.06) + (st.z_shld - (st.z_top - 0.06)) * (t * t)
        return Vector((x, st.y, z))

    y_samples = sorted(
        {round(st.y, 3) for st in stations}
        | ({round(-11.0 + 9.2 * (k / 20.0), 3) for k in range(21)} if is_lead else set())
    )
    rings: list[list[tuple[float, float, float]]] = []
    for y in y_samples:
        st = interpolate_shinkansen(stations, y)
        p_rm = eval_shinkansen_upper(st, -0.58)
        p_lm = eval_shinkansen_upper(st, 0.58)
        rings.append(
            [
                (0.0, y, st.z_bot + 0.04),
                (-st.hw_bot * 0.65, y, st.z_bot + 0.04),
                (-st.hw_bot, y, st.z_bot + 0.14),
                (-st.hw_mid, y, st.z_mid),
                (-st.hw_mid * 0.985, y, (st.z_mid + st.z_shld) * 0.52),
                (-st.hw_shld, y, st.z_shld),
                (p_rm.x, y, p_rm.z),
                (0.0, y, st.z_top),
                (p_lm.x, y, p_lm.z),
                (st.hw_shld, y, st.z_shld),
                (st.hw_mid * 0.985, y, (st.z_mid + st.z_shld) * 0.52),
                (st.hw_mid, y, st.z_mid),
                (st.hw_bot, y, st.z_bot + 0.14),
                (st.hw_bot * 0.65, y, st.z_bot + 0.04),
            ]
        )
    add_lofted_tube(bm_body, rings, cap_start=True, cap_end=True)

    # 先頭車の曲面キャノピー運転台フロントガラス & ノーズ稜線エアロヘッドライト & 先細りブルー帯
    if is_lead:
        # 曲面キャノピーガラス（eval_shinkansen_upper と完全一致、u ∈ [-0.66, 0.66] でボディ肩の内側に密着）
        nu, nv = 10, 6
        out_g: list[list[Vector]] = []
        in_g: list[list[Vector]] = []
        frit_out: list[list[Vector]] = []
        frit_in: list[list[Vector]] = []
        for j in range(nv + 1):
            tv = j / nv
            yy = -5.75 + (-3.85 - (-5.75)) * tv
            st = interpolate_shinkansen(stations, yy)
            st_n = interpolate_shinkansen(stations, yy + 0.12)
            # 先端側ほどわずかに細くなる流線形キャノピー輪郭
            u_lim_g = 0.58 + 0.12 * math.sin(tv * math.pi * 0.85)
            u_lim_f = u_lim_g + 0.05
            o_row, i_row, fo_row, fi_row = [], [], [], []
            for i in range(nu + 1):
                frac = -1.0 + 2.0 * (i / nu)
                ug = frac * u_lim_g
                uf = frac * u_lim_f
                pg = eval_shinkansen_upper(st, ug)
                pg_y = eval_shinkansen_upper(st_n, ug) - pg
                pg_x = eval_shinkansen_upper(st, ug + 0.02) - eval_shinkansen_upper(st, ug - 0.02)
                ng = pg_x.cross(pg_y)
                if ng.z < 0.0:
                    ng = -ng
                ng.normalize()
                o_row.append(pg + ng * 0.024)
                i_row.append(pg - ng * 0.010)

                pf = eval_shinkansen_upper(st, uf)
                fo_row.append(pf + ng * 0.015)
                fi_row.append(pf - ng * 0.012)
            out_g.append(o_row)
            in_g.append(i_row)
            frit_out.append(fo_row)
            frit_in.append(fi_row)
        add_thick_surface_patch(bm_bogie, frit_out, frit_in)
        add_thick_surface_patch(bm_window, out_g, in_g)

        # N700S 象徴の左右エアロウィング稜線沿い LED ヘッドライト（ノーズ曲面へ厳密に外向き密着）
        for side in (-1.0, 1.0):
            hl_out: list[list[Vector]] = []
            hl_in: list[list[Vector]] = []
            bz_out: list[list[Vector]] = []
            bz_in: list[list[Vector]] = []
            for y_hl in (-8.35, -7.85, -7.35):
                st = interpolate_shinkansen(stations, y_hl)
                o_r, i_r, bo_r, bi_r = [], [], [], []
                for frac in (-1.0, 0.0, 1.0):
                    u_l = side * (0.86 + frac * 0.06)
                    p = eval_shinkansen_upper(st, u_l)
                    n_s = Vector((side * 0.76, -0.25, 0.58)).normalized()
                    o_r.append(p + n_s * 0.032)
                    i_r.append(p - n_s * 0.012)
                    u_b = side * (0.86 + frac * 0.10)
                    pb = eval_shinkansen_upper(st, u_b)
                    bo_r.append(pb + n_s * 0.020)
                    bi_r.append(pb - n_s * 0.015)
                hl_out.append(o_r)
                hl_in.append(i_r)
                bz_out.append(bo_r)
                bz_in.append(bi_r)
            add_thick_surface_patch(bm_bogie, bz_out, bz_in)
            add_thick_surface_patch(bm_head, hl_out, hl_in)

        # 先頭ノーズの流れるような二重コバルトブルー帯（前端をシャープに先細り、y=-1.80で本体帯中心 1.65/1.38 へ段差ゼロ接続）
        for side in (-1.0, 1.0):
            n_st_y = [-8.75, -7.80, -6.50, -4.80, -3.00, -1.80]
            taper_f = [0.18, 0.58, 0.85, 0.96, 1.00, 1.00]
            for center_off, band_h in ((0.37, 0.20), (0.10, 0.09)):
                b_out: list[list[Vector]] = []
                b_in: list[list[Vector]] = []
                for y, tf in zip(n_st_y, taper_f, strict=False):
                    st = interpolate_shinkansen(stations, y)
                    h_loc = band_h * tf
                    z_ctr = st.z_mid + center_off
                    z_lo = z_ctr - h_loc * 0.5
                    z_hi = z_ctr + h_loc * 0.5
                    x_s = side * (st.hw_mid + 0.018)
                    b_out.append([Vector((x_s, y, z_lo)), Vector((x_s, y, z_hi))])
                    b_in.append(
                        [
                            Vector((x_s - side * 0.028, y, z_lo)),
                            Vector((x_s - side * 0.028, y, z_hi)),
                        ]
                    )
                add_thick_surface_patch(bm_stripe, b_out, b_in)

    # 側面 N700S 二重コバルトブルー帯（上太帯 + 下細帯）＆小型丸角客室窓列
    y_body_start = -1.80 if is_lead else -10.55
    y_body_end = 10.55
    span_len = y_body_end - y_body_start
    span_mid = (y_body_start + y_body_end) * 0.5

    for side in (-1.0, 1.0):
        sx = side * (hw + 0.016)
        # 太い上帯＋細い下帯（東海道新幹線の象徴的リバリー）
        add_beveled_box(bm_stripe, (sx, span_mid, 1.65), (0.032, span_len, 0.20), bevel=0.008)
        add_beveled_box(bm_stripe, (sx, span_mid, 1.38), (0.032, span_len, 0.09), bevel=0.005)

        # 小型丸角の新幹線客室窓（1.04m ピッチ）
        w_start = -0.60 if is_lead else -8.80
        w_end = 9.00
        y_cur = w_start
        while y_cur <= w_end:
            add_beveled_box(
                bm_window,
                (sx + side * 0.006, y_cur, 2.24),
                (0.028, 0.62, 0.44),
                bevel=0.06,
                segments=2,
            )
            y_cur += 1.08

        # 乗降デッキドア（車端）
        door_ys = (9.75,) if is_lead else (-9.75, 9.75)
        for dy in door_ys:
            add_beveled_box(
                bm_bogie, (sx + side * 0.004, dy, 1.78), (0.024, 0.82, 1.88), bevel=0.015
            )
            add_beveled_box(
                bm_window,
                (sx + side * 0.012, dy, 2.24),
                (0.022, 0.36, 0.44),
                bevel=0.04,
                segments=2,
            )

    # 車端全周外幌（屋根の丸み肩の内側に美しく収める）
    if not is_lead:
        add_beveled_box(bm_bogie, (0.0, -hl + 0.09, 1.88), (2.68, 0.22, 2.38), bevel=0.08)
    add_beveled_box(bm_bogie, (0.0, hl - 0.09, 1.88), (2.68, 0.22, 2.38), bevel=0.08)

    # 屋上高圧ケーブルカバー＆低騒音パンタグラフカバー（全高 <= 3.55m 厳守）
    if is_lead:
        add_beveled_box(bm_roof, (0.0, 4.20, 3.47), (0.72, 10.4, 0.12), bevel=0.03, segments=2)
    else:
        add_beveled_box(bm_roof, (0.0, 0.0, 3.47), (0.76, 19.8, 0.12), bevel=0.03, segments=2)
        # 空力パンタグラフ遮音板（防音カバー）
        for side in (-1.0, 1.0):
            add_beveled_box(
                bm_roof, (side * 0.72, 4.50, 3.46), (0.14, 2.80, 0.16), bevel=0.04, segments=2
            )

    # 新幹線標準軌 1435mm 台車 × 2基 (min_z = 0.0000m 厳密保証、下部スカート内側に綺麗に収まる)
    bogie_front_y = -4.20 if is_lead else -7.50
    add_rail_bogie(
        bm_bogie, center_y=bogie_front_y, wheel_radius=0.43, gauge_m=1.435, wheelbase_m=2.50
    )
    add_rail_bogie(bm_bogie, center_y=7.50, wheel_radius=0.43, gauge_m=1.435, wheelbase_m=2.50)

    prefix = "TrainShinkansenLead" if is_lead else "TrainShinkansenMid"
    objs = [
        finalize_normalized_train_part(
            bm_body, f"{prefix}_Body", mats["shinkansen_body"], SHINKANSEN_REF
        ),
        finalize_normalized_train_part(
            bm_stripe, f"{prefix}_Stripe", mats["shinkansen_stripe"], SHINKANSEN_REF
        ),
        finalize_normalized_train_part(
            bm_window, f"{prefix}_Window", mats["window"], SHINKANSEN_REF
        ),
        finalize_normalized_train_part(
            bm_roof, f"{prefix}_Roof", mats["shinkansen_roof"], SHINKANSEN_REF
        ),
        finalize_normalized_train_part(bm_bogie, f"{prefix}_Bogie", mats["bogie"], SHINKANSEN_REF),
    ]
    if is_lead:
        objs.append(
            finalize_normalized_train_part(
                bm_head, f"{prefix}_Headlight", mats["headlight"], SHINKANSEN_REF
            )
        )
    else:
        bm_head.free()
    return objs


# ==============================================================================
# 車種 3: ゆりかもめ 7500系 臨海新交通 (先頭展望車 & 中間車)
# 基準実寸: W=2.48m, L=12.50m, H=3.20m
# ==============================================================================


def build_monorail_car(
    mats: dict[str, bpy.types.Material],
    *,
    is_lead: bool,
) -> list[bpy.types.Object]:
    """お台場・臨海副都心を走るゆりかもめ 7500系新交通車両を構築する。"""
    ref_w, ref_l, _ref_h = MONORAIL_REF
    hw = ref_w * 0.5  # 1.24m
    hl = ref_l * 0.5  # 6.25m

    bm_body = bmesh.new()
    bm_stripe = bmesh.new()
    bm_window = bmesh.new()
    bm_roof = bmesh.new()
    bm_bogie = bmesh.new()
    bm_head = bmesh.new()

    z_floor = 0.78
    z_cant = 2.74
    z_roof = 2.98
    y_front = -hl + 0.06 if is_lead else -hl + 0.16
    y_rear = hl - 0.16

    y_stations = (
        [y_front, y_front + 0.42, y_front + 1.05, y_rear - 0.30, y_rear]
        if is_lead
        else [y_front, y_front + 0.25, y_rear - 0.25, y_rear]
    )
    rings: list[list[tuple[float, float, float]]] = []
    for idx, y in enumerate(y_stations):
        w_fac = 0.88 if (is_lead and idx == 0) else (0.97 if (is_lead and idx == 1) else 1.0)
        z_drop = 0.14 if (is_lead and idx == 0) else (0.03 if (is_lead and idx == 1) else 0.0)
        w_bot = hw * 0.92 * w_fac
        w_max = hw * w_fac
        w_top = hw * 0.86 * w_fac
        zt = z_roof - z_drop
        zc = z_cant - z_drop * 0.7
        rings.append(
            [
                (0.0, y, z_floor),
                (-w_bot * 0.74, y, z_floor),
                (-w_bot, y, z_floor + 0.08),
                (-w_max, y, 1.44),
                (-w_max * 0.97, y, zc - 0.12),
                (-w_top, y, zc + 0.08),
                (-w_top * 0.55, y, zt - 0.02),
                (0.0, y, zt),
                (w_top * 0.55, y, zt - 0.02),
                (w_top, y, zc + 0.08),
                (w_max * 0.97, y, zc - 0.12),
                (w_max, y, 1.44),
                (w_bot, y, z_floor + 0.08),
                (w_bot * 0.74, y, z_floor),
            ]
        )
    add_lofted_tube(bm_body, rings, cap_start=True, cap_end=True)

    if is_lead:
        # ゆりかもめ象徴の大型パノラマ前面展望ガラス（上端が前へ飛び出さないようフレームへ完全密着）
        add_beveled_box(
            bm_bogie, (0.0, y_front - 0.005, 1.96), (2.00, 0.08, 1.44), bevel=0.04, segments=2
        )
        add_beveled_box(
            bm_window,
            (0.0, y_front - 0.032, 2.02),
            (1.88, 0.045, 1.18),
            bevel=0.03,
            segments=2,
        )
        add_beveled_box(
            bm_bogie, (0.0, y_front + 0.08, 0.68), (2.06, 0.24, 0.34), bevel=0.04, segments=2
        )
        add_beveled_box(bm_stripe, (0.0, y_front - 0.025, 1.12), (2.00, 0.05, 0.24), bevel=0.02)
        for side in (-1.0, 1.0):
            add_beveled_box(
                bm_head, (side * 0.72, y_front - 0.042, 1.12), (0.34, 0.045, 0.14), bevel=0.02
            )
    else:
        add_beveled_box(bm_bogie, (0.0, y_front - 0.06, 1.82), (1.16, 0.22, 1.92), bevel=0.04)
    add_beveled_box(bm_bogie, (0.0, y_rear + 0.06, 1.82), (1.16, 0.22, 1.92), bevel=0.04)

    # 左右大型展望サイドウィンドウ＆2扉＆シーブルー帯
    span_start = y_front + (0.75 if is_lead else 0.22)
    span_end = y_rear - 0.22
    for side in (-1.0, 1.0):
        sx = side * (hw + 0.014)
        add_beveled_box(
            bm_stripe,
            (sx, (span_start + span_end) * 0.5, 1.24),
            (0.030, span_end - span_start, 0.24),
            bevel=0.008,
        )
        add_beveled_box(
            bm_stripe,
            (sx, (span_start + span_end) * 0.5, 2.66),
            (0.028, span_end - span_start, 0.12),
            bevel=0.006,
        )
        for dy in (-2.45, 2.45):
            add_beveled_box(
                bm_bogie, (sx + side * 0.004, dy, 1.78), (0.026, 1.32, 1.82), bevel=0.01
            )
            for leaf in (-0.31, 0.31):
                add_beveled_box(
                    bm_window,
                    (sx + side * 0.014, dy + leaf, 2.00),
                    (0.022, 0.48, 0.92),
                    bevel=0.012,
                )
        for wy0, wy1 in (
            (span_start + 0.25, -3.25),
            (-1.65, 1.65),
            (3.25, span_end - 0.20),
        ):
            wlen = wy1 - wy0
            if wlen < 0.40:
                continue
            wmid = (wy0 + wy1) * 0.5
            add_beveled_box(
                bm_bogie, (sx + side * 0.004, wmid, 2.02), (0.024, wlen + 0.06, 1.02), bevel=0.01
            )
            add_beveled_box(
                bm_window, (sx + side * 0.014, wmid, 2.02), (0.022, wlen - 0.04, 0.92), bevel=0.01
            )

    # コンパクト屋上空調2基（全高 <= 3.20m 厳守）
    for ay in (-2.2, 2.2):
        add_beveled_box(
            bm_roof, (0.0, ay, z_roof + 0.11), (1.42, 2.40, 0.20), bevel=0.05, segments=2
        )

    # AGT ゴムタイヤ案内台車 × 2基 (min_z = 0.0000m 厳密保証)
    add_rail_bogie(
        bm_bogie,
        center_y=-3.65,
        wheel_radius=0.42,
        gauge_m=1.435,
        wheelbase_m=1.65,
        is_rubber_agt=True,
    )
    add_rail_bogie(
        bm_bogie,
        center_y=3.65,
        wheel_radius=0.42,
        gauge_m=1.435,
        wheelbase_m=1.65,
        is_rubber_agt=True,
    )

    prefix = "TrainMonorailLead" if is_lead else "TrainMonorailMid"
    objs = [
        finalize_normalized_train_part(
            bm_body, f"{prefix}_Body", mats["monorail_body"], MONORAIL_REF
        ),
        finalize_normalized_train_part(
            bm_stripe, f"{prefix}_Stripe", mats["monorail_stripe"], MONORAIL_REF
        ),
        finalize_normalized_train_part(bm_window, f"{prefix}_Window", mats["window"], MONORAIL_REF),
        finalize_normalized_train_part(bm_roof, f"{prefix}_Roof", mats["roof"], MONORAIL_REF),
        finalize_normalized_train_part(bm_bogie, f"{prefix}_Bogie", mats["bogie"], MONORAIL_REF),
    ]
    if is_lead:
        objs.append(
            finalize_normalized_train_part(
                bm_head, f"{prefix}_Headlight", mats["headlight"], MONORAIL_REF
            )
        )
    else:
        bm_head.free()
    return objs


# ==============================================================================
# 360度収束レビュー用レンダリング（実寸復元＋3編成並列展示）
# ==============================================================================


def render_360_review(glb_path: Path, review_dir: Path) -> list[Path]:
    """正規化済み GLB を再インポートし、実寸復元（先頭＋中間2両連結×3路線）して 360°撮影する。"""
    clean_scene()
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    # 3編成を横並びに配置（実寸復元: scale = (W_ref, L_ref, H_ref)）
    # 各編成: 先頭車 (y = -L/2) + 中間車 (y = +L/2 + 0.5)
    placements = {
        "TrainCommuterLead": (-7.5, -9.5, COMMUTER_REF),
        "TrainCommuterMid": (-7.5, 9.5, COMMUTER_REF),
        "TrainShinkansenLead": (0.0, -11.3, SHINKANSEN_REF),
        "TrainShinkansenMid": (0.0, 11.3, SHINKANSEN_REF),
        "TrainMonorailLead": (7.5, -6.5, MONORAIL_REF),
        "TrainMonorailMid": (7.5, 6.5, MONORAIL_REF),
    }
    for obj in list(bpy.data.objects):
        for prefix, (x_off, y_off, (rw, rl, rh)) in placements.items():
            if obj.name.startswith(prefix):
                obj.scale = (rw, rl, rh)
                obj.location = (x_off, y_off, 0.0)
                break

    # スタジオ地面（Z = 0.0）
    bpy.ops.mesh.primitive_plane_add(size=100.0, location=(0.0, 0.0, 0.0))
    ground = bpy.context.active_object
    ground.data.materials.append(
        create_pbr_material("ReviewRailGround", (0.24, 0.26, 0.30, 1.0), roughness=0.88)
    )

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.5
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sun_obj.rotation_euler = (math.radians(44), math.radians(22), math.radians(-36))
    bpy.context.scene.collection.objects.link(sun_obj)

    fill_data = bpy.data.lights.new("Fill", type="AREA")
    fill_data.energy = 2400.0
    fill_data.size = 18.0
    fill_obj = bpy.data.objects.new("Fill", fill_data)
    fill_obj.location = (18.0, -24.0, 14.0)
    fill_obj.rotation_euler = (math.radians(58), 0.0, math.radians(32))
    bpy.context.scene.collection.objects.link(fill_obj)

    rim_data = bpy.data.lights.new("Rim", type="AREA")
    rim_data.energy = 1800.0
    rim_data.size = 18.0
    rim_obj = bpy.data.objects.new("Rim", rim_data)
    rim_obj.location = (-18.0, 26.0, 12.0)
    rim_obj.rotation_euler = (math.radians(-62), 0.0, math.radians(150))
    bpy.context.scene.collection.objects.link(rim_obj)

    world = bpy.context.scene.world or bpy.data.worlds.new("ReviewWorld")
    bpy.context.scene.world = world
    if world.node_tree is not None:
        bg = world.node_tree.nodes.get("Background")
        if bg is not None:
            bg.inputs[0].default_value = (0.64, 0.74, 0.88, 1.0)
            bg.inputs[1].default_value = 0.85

    scene = bpy.context.scene
    engine_items = {item.identifier for item in scene.render.bl_rna.properties["engine"].enum_items}
    if "BLENDER_EEVEE_NEXT" in engine_items:
        scene.render.engine = "BLENDER_EEVEE_NEXT"
    elif "BLENDER_EEVEE" in engine_items:
        scene.render.engine = "BLENDER_EEVEE"
    else:
        scene.render.engine = "CYCLES"
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.image_settings.file_format = "PNG"
    if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
        scene.eevee.taa_render_samples = 16

    cam_data = bpy.data.cameras.new("ReviewCam")
    cam_obj = bpy.data.objects.new("ReviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    views = [
        ("lineup_front_34", (-16.0, -34.0, 9.5), (0.0, -5.0, 1.8), 38.0),
        ("lineup_rear_34", (18.0, 34.0, 10.5), (0.0, 4.0, 1.8), 38.0),
        ("lineup_front", (0.0, -38.0, 3.6), (0.0, -10.0, 1.8), 42.0),
        ("lineup_top", (0.0, -4.0, 42.0), (0.0, 0.0, 1.5), 36.0),
        ("shinkansen_nose", (-5.8, -28.0, 2.6), (0.0, -17.0, 1.7), 42.0),
        ("commuter_front_34", (-14.5, -24.5, 2.8), (-7.5, -14.0, 1.7), 42.0),
        ("monorail_front_34", (13.8, -19.5, 2.6), (7.5, -9.5, 1.6), 42.0),
        ("bogie_pantograph_side", (-18.5, 8.5, 2.2), (-7.5, 8.5, 1.7), 45.0),
    ]

    review_dir.mkdir(parents=True, exist_ok=True)
    out_paths: list[Path] = []
    for label, pos, tgt, lens in views:
        cam_data.lens = lens
        cam_obj.location = Vector(pos)
        cam_obj.rotation_euler = (Vector(tgt) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
        out_file = review_dir / f"urban_trains_{label}.png"
        scene.render.filepath = str(out_file)
        bpy.ops.render.render(write_still=True)
        out_paths.append(out_file)
    return out_paths


def build_all_rail_vehicles(glb_path: Path) -> int:
    """全6アーキタイプ（通勤先頭/中間・新幹線先頭/中間・ゆりかもめ先頭/中間）をビルド＆出力する。"""
    clean_scene()

    mats = {
        "commuter_body": create_pbr_material(
            "TrainCommuterBody",
            (0.85, 0.87, 0.90, 1.0),
            metallic=0.62,
            roughness=0.28,
            coat_weight=0.35,
        ),
        "commuter_stripe": create_pbr_material(
            "TrainCommuterStripe", (0.50, 0.76, 0.25, 1.0), metallic=0.18, roughness=0.34
        ),
        "shinkansen_body": create_pbr_material(
            "TrainShinkansenBody",
            (0.97, 0.98, 0.99, 1.0),
            metallic=0.22,
            roughness=0.20,
            coat_weight=0.85,
        ),
        "shinkansen_stripe": create_pbr_material(
            "TrainShinkansenStripe", (0.11, 0.31, 0.85, 1.0), metallic=0.18, roughness=0.30
        ),
        "shinkansen_roof": create_pbr_material(
            "TrainShinkansenRoof", (0.88, 0.90, 0.94, 1.0), metallic=0.25, roughness=0.45
        ),
        "monorail_body": create_pbr_material(
            "TrainMonorailBody",
            (0.94, 0.96, 0.98, 1.0),
            metallic=0.30,
            roughness=0.26,
            coat_weight=0.55,
        ),
        "monorail_stripe": create_pbr_material(
            "TrainMonorailStripe", (0.05, 0.65, 0.91, 1.0), metallic=0.18, roughness=0.30
        ),
        "window": create_pbr_material(
            "TrainWindowGlass",
            (0.03, 0.06, 0.11, 1.0),
            metallic=0.28,
            roughness=0.06,
            coat_weight=1.0,
            emission_color=(1.0, 0.96, 0.86, 1.0),
            emission_strength=0.06,
        ),
        "roof": create_pbr_material(
            "TrainRoofEquip", (0.58, 0.63, 0.70, 1.0), metallic=0.40, roughness=0.58
        ),
        "bogie": create_pbr_material(
            "TrainBogieUnderframe", (0.12, 0.14, 0.17, 1.0), metallic=0.52, roughness=0.68
        ),
        "headlight": create_pbr_material(
            "TrainHeadlightLED",
            (1.0, 0.99, 0.94, 1.0),
            roughness=0.14,
            emission_color=(1.0, 0.95, 0.78, 1.0),
            emission_strength=2.2,
        ),
    }

    all_objs = [
        *build_commuter_car(mats, is_lead=True),
        *build_commuter_car(mats, is_lead=False),
        *build_shinkansen_car(mats, is_lead=True),
        *build_shinkansen_car(mats, is_lead=False),
        *build_monorail_car(mats, is_lead=True),
        *build_monorail_car(mats, is_lead=False),
    ]

    for prefix in (
        "TrainCommuterLead",
        "TrainCommuterMid",
        "TrainShinkansenLead",
        "TrainShinkansenMid",
        "TrainMonorailLead",
        "TrainMonorailMid",
    ):
        group_objs = [o for o in all_objs if o.name.startswith(prefix)]
        min_z = min(min(v.co.z for v in o.data.vertices) for o in group_objs)
        max_z = max(max(v.co.z for v in o.data.vertices) for o in group_objs)
        min_y = min(min(v.co.y for v in o.data.vertices) for o in group_objs)
        max_y = max(max(v.co.y for v in o.data.vertices) for o in group_objs)
        tris = sum(len(o.data.polygons) for o in group_objs)
        print(
            f"  {prefix}: norm_y=[{min_y:.3f}, {max_y:.3f}], norm_z=[{min_z:.4f}, {max_z:.4f}], "
            f"parts={len(group_objs)}, polys={tris}"
        )

    return export_glb(glb_path, draco=True, draco_level=6)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Blender Tokyo urban rail vehicle GLB.")
    parser.add_argument(
        "--render-review", action="store_true", help="Render 360-degree review PNGs."
    )
    parser.add_argument(
        "--review-dir", type=str, default="", help="Output directory for review PNGs."
    )
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else sys.argv[1:]
    args = parser.parse_args(argv)

    repo_root = resolve_repo_root(__file__)
    glb_path = repo_root / "apps" / "web" / "public" / "models" / "urban_trains.glb"

    size_bytes = build_all_rail_vehicles(glb_path)
    print(f"Exported {glb_path.name}: {size_bytes / 1024:.1f} KB")

    if args.render_review:
        review_dir = (
            Path(args.review_dir)
            if args.review_dir
            else (repo_root / ".cache" / "blender_review_urban_trains")
        )
        paths = render_360_review(glb_path, review_dir)
        print(f"Rendered {len(paths)} review angles into {review_dir}")


if __name__ == "__main__":
    main()
