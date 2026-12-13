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
Blender Procedural Modeling Script: 東京 NPC 交通車両フルラインナップ（4車種）

出力アセット (Draco 圧縮 GLB):
  apps/web/public/models/npc_vehicles.glb

座標規約 (Blender Z-up → glTF Y-up 自動変換):
  - Blender -Y = 車両前方 (+Z in Three.js)
  - Blender +Y = 車両後方 (-Z in Three.js)
  - Blender +Z = 上方向 (+Y in Three.js)、全タイヤ接地面 Z = 0.000m 厳密保証
  - Blender -X = 右側 (JDM 右ハンドル運転席側)、Blender +X = 左側 (歩道・バス乗降ドア側)

収録車種 (各車種は InstancedMesh 統合用に部品別オブジェクトへ分離):
  1. NpcSedan_* (現代日本ファストバックセダン: 4.56m × 1.78m × 1.44m, WB 2.74m)
  2. NpcTaxi_*  (トヨタ JPN TAXI トールワゴン: 4.40m × 1.72m × 1.75m, WB 2.75m, 屋根行灯付き)
  3. NpcVan_*   (トヨタ ハイエース/アルファード系 1BOX: 4.68m × 1.74m × 1.98m, WB 2.62m)
  4. NpcBus_*   (いすゞ エルガ / 日野 ブルーリボン ノンステップ路線バス: 9.40m × 2.42m × 3.05m, WB 4.85m)

360度収束レビュー用レンダリング機能 (`--render-review`) 付き。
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
# PBR マテリアル作成ヘルパー
# ==============================================================================


def create_pbr_material(
    name: str,
    base_color: tuple[float, float, float, float],
    *,
    metallic: float = 0.0,
    roughness: float = 0.5,
    coat_weight: float = 0.0,
    coat_roughness: float = 0.08,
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
    if "Coat Roughness" in bsdf.inputs:
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    if emission_color is not None and "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = emission_color
    if emission_strength > 0.0 and "Emission Strength" in bsdf.inputs:
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def finalize_bmesh_object(
    bm: bmesh.types.BMesh,
    name: str,
    material: bpy.types.Material,
    *,
    smooth: bool = True,
    auto_smooth_deg: float = 36.0,
    merge_dist: float = 0.0012,
) -> bpy.types.Object:
    """BMesh からクリーンな Mesh Object を生成し、法線・自動スムーズ・UV を整備する。"""
    if merge_dist > 0.0 and len(bm.verts) > 0:
        bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=merge_dist)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])

    uv_layer = bm.loops.layers.uv.verify()
    for face in bm.faces:
        n = face.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in face.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                loop[uv_layer].uv = (co.x * 0.5 + 0.5, co.y * 0.5 + 0.5)
            elif ax >= ay:
                loop[uv_layer].uv = (co.y * 0.5 + 0.5, co.z * 0.5 + 0.5)
            else:
                loop[uv_layer].uv = (co.x * 0.5 + 0.5, co.z * 0.5 + 0.5)

    if smooth and auto_smooth_deg < 179.0:
        sharp_rad = math.radians(auto_smooth_deg)
        sharp_edges = [
            e for e in bm.edges if len(e.link_faces) == 2 and e.calc_face_angle(0.0) > sharp_rad
        ]
        if sharp_edges:
            bmesh.ops.split_edges(bm, edges=sharp_edges)

    for f in bm.faces:
        f.smooth = smooth

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    mesh.materials.append(material)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


# ==============================================================================
# 共通 BMesh 形状ビルダ（面取り箱・円柱レンズ・曲面シェル・ホイールアーチ・立体タイヤ）
# ==============================================================================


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
    scale_mat = Matrix.Diagonal((sx, sy, sz, 1.0))
    bmesh.ops.transform(bm, matrix=scale_mat, verts=verts)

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


def add_cylinder_part(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    *,
    radius: float,
    depth: float,
    segments: int = 20,
    axis: str = "Y",
    scale_yz: tuple[float, float] = (1.0, 1.0),
) -> None:
    """丸目ヘッドランプ・ブレーキディスク・ハブキャップ用の滑らかな円柱/楕円柱を追加する。"""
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
    # デフォルト円柱は Z 軸方向。axis に合わせて回転・楕円スケール適用
    if axis == "Y":
        rot = Euler((math.radians(90.0), 0.0, 0.0), "XYZ").to_matrix().to_4x4()
        bmesh.ops.transform(bm, matrix=rot, verts=verts)
        sx, sz = scale_yz
        if abs(sx - 1.0) > 1e-5 or abs(sz - 1.0) > 1e-5:
            bmesh.ops.transform(bm, matrix=Matrix.Diagonal((sx, 1.0, sz, 1.0)), verts=verts)
    elif axis == "X":
        rot = Euler((0.0, math.radians(90.0), 0.0), "XYZ").to_matrix().to_4x4()
        bmesh.ops.transform(bm, matrix=rot, verts=verts)
    bmesh.ops.transform(bm, matrix=Matrix.Translation(Vector(center)), verts=verts)


def add_lofted_tube(
    bm: bmesh.types.BMesh,
    rings: list[list[tuple[float, float, float]]],
    *,
    cap_start: bool = True,
    cap_end: bool = True,
) -> None:
    """閉じた断面リング列をロフトして水密スカルプト曲面シェルを構築する。"""
    if len(rings) < 2:
        return
    n_pts = len(rings[0])
    ring_verts: list[list[bmesh.types.BMVert]] = []
    for ring in rings:
        ring_verts.append([bm.verts.new(Vector(p)) for p in ring])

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
    """2枚の対応グリッド（表面・裏面）から水密な薄肉曲面パネル（ガラス・モール・帯）を張る。"""
    nv = len(outer_grid)
    nu = len(outer_grid[0])
    out_v = [[bm.verts.new(p) for p in row] for row in outer_grid]
    in_v = [[bm.verts.new(p) for p in row] for row in inner_grid]

    # 表面・裏面
    for j in range(nv - 1):
        for i in range(nu - 1):
            with contextlib.suppress(ValueError):
                bm.faces.new((out_v[j][i], out_v[j][i + 1], out_v[j + 1][i + 1], out_v[j + 1][i]))
            with contextlib.suppress(ValueError):
                bm.faces.new((in_v[j][i], in_v[j + 1][i], in_v[j + 1][i + 1], in_v[j][i + 1]))

    # 4辺の側面キャップ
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


@dataclass(frozen=True)
class BodyStation:
    """自動車長手方向（Y: 前 -Y → 後 +Y）の断面プロファイル定義。"""

    y: float
    z_bot: float
    z_mid: float
    z_belt: float
    z_top: float
    hw_bot: float
    hw_mid: float
    hw_belt: float
    hw_top: float


def interpolate_station(stations: list[BodyStation], y: float) -> BodyStation:
    """Y 座標におけるボディ断面を滑らかに線形補間する。"""
    if y <= stations[0].y:
        return stations[0]
    if y >= stations[-1].y:
        return stations[-1]
    for i in range(len(stations) - 1):
        a = stations[i]
        b = stations[i + 1]
        if a.y <= y <= b.y:
            span = max(b.y - a.y, 1e-6)
            t = (y - a.y) / span
            return BodyStation(
                y=y,
                z_bot=a.z_bot + (b.z_bot - a.z_bot) * t,
                z_mid=a.z_mid + (b.z_mid - a.z_mid) * t,
                z_belt=a.z_belt + (b.z_belt - a.z_belt) * t,
                z_top=a.z_top + (b.z_top - a.z_top) * t,
                hw_bot=a.hw_bot + (b.hw_bot - a.hw_bot) * t,
                hw_mid=a.hw_mid + (b.hw_mid - a.hw_mid) * t,
                hw_belt=a.hw_belt + (b.hw_belt - a.hw_belt) * t,
                hw_top=a.hw_top + (b.hw_top - a.hw_top) * t,
            )
    return stations[-1]


def sample_roof_surface_point(
    st: BodyStation,
    u: float,
    roof_crown: float,
) -> Vector:
    """ボディ上面（カントレール〜ルーフ頂点）の正確な曲面座標を u ∈ [-1, 1] で評価する。

    Why 共通評価式を使うか:
    ボディロフトとフロント/リア曲面ガラスが完全に同一の曲面数式を参照することで、
    ラウンド1で発生したボンネット/ルーフ頂点のガラス突き抜けを構造的にゼロにする。
    """
    crown = roof_crown * (1.0 if st.hw_top > 0.35 else 0.5)
    u2 = u * u
    x = u * st.hw_top * 0.98
    z = st.z_top + crown * (1.0 - u2) - 0.045 * u2
    return Vector((x, st.y, z))


def build_sculpted_body_with_arches(
    bm_body: bmesh.types.BMesh,
    bm_trim: bmesh.types.BMesh,
    stations: list[BodyStation],
    *,
    wy_front: float,
    wy_rear: float,
    wheel_z: float,
    arch_radius: float,
    arch_flare_out: float = 0.022,
    arch_flare_thick: float = 0.038,
    nose_taper_y: float = 0.14,
    tail_taper_y: float = 0.12,
    roof_crown: float = 0.032,
) -> None:
    """前後4輪の真の半円ホイールアーチ開口・立体フェンダーフレア・遮光ライナーを備えた
    スカルプト自動車ボディシェルを構築する。
    """
    y_set: set[float] = {round(st.y, 4) for st in stations}
    y_min = stations[0].y
    y_max = stations[-1].y
    y_set.add(round(y_min + nose_taper_y * 0.35, 4))
    y_set.add(round(y_min + nose_taper_y, 4))
    y_set.add(round(y_max - tail_taper_y * 0.35, 4))
    y_set.add(round(y_max - tail_taper_y, 4))

    for wy in (wy_front, wy_rear):
        for k in range(13):
            ang = math.pi * (k / 12.0)
            yy = wy - math.cos(ang) * arch_radius
            if y_min + 0.03 < yy < y_max - 0.03:
                y_set.add(round(yy, 4))
        for dy in (-arch_radius - 0.03, arch_radius + 0.03):
            yy = wy + dy
            if y_min + 0.03 < yy < y_max - 0.03:
                y_set.add(round(yy, 4))

    y_list = sorted(y_set)
    rings: list[list[tuple[float, float, float]]] = []

    for y in y_list:
        st = interpolate_station(stations, y)

        end_w_scale = 1.0
        if y < y_min + nose_taper_y:
            u = max(0.0, (y - y_min) / max(nose_taper_y, 1e-4))
            end_w_scale = 0.84 + 0.16 * math.sin(u * math.pi * 0.5)
        elif y > y_max - tail_taper_y:
            u = max(0.0, (y_max - y) / max(tail_taper_y, 1e-4))
            end_w_scale = 0.86 + 0.14 * math.sin(u * math.pi * 0.5)

        z_side_bot = st.z_bot
        in_arch = False
        for wy in (wy_front, wy_rear):
            dy = abs(y - wy)
            if dy < arch_radius * 0.999:
                arch_z = wheel_z + math.sqrt(max(0.0, arch_radius * arch_radius - dy * dy))
                if arch_z > z_side_bot:
                    z_side_bot = min(arch_z, st.z_belt - 0.05)
                    in_arch = True

        st_scaled = BodyStation(
            y=y,
            z_bot=st.z_bot,
            z_mid=st.z_mid,
            z_belt=st.z_belt,
            z_top=st.z_top,
            hw_bot=st.hw_bot * end_w_scale,
            hw_mid=st.hw_mid * end_w_scale,
            hw_belt=st.hw_belt * end_w_scale,
            hw_top=st.hw_top * end_w_scale,
        )

        z_mid_eff = max(st_scaled.z_mid, z_side_bot + 0.035)
        hw_side_bot = st_scaled.hw_mid if in_arch else st_scaled.hw_bot
        z_under = st_scaled.z_bot + 0.02

        # sample_roof_surface_point と厳密に同一の上面曲線を使う
        p_r_cant = sample_roof_surface_point(st_scaled, -1.0, roof_crown)
        p_r_mid = sample_roof_surface_point(st_scaled, -0.52, roof_crown)
        p_top = sample_roof_surface_point(st_scaled, 0.0, roof_crown)
        p_l_mid = sample_roof_surface_point(st_scaled, 0.52, roof_crown)
        p_l_cant = sample_roof_surface_point(st_scaled, 1.0, roof_crown)

        ring: list[tuple[float, float, float]] = [
            (0.0, y, z_under),
            (-st_scaled.hw_bot * 0.62, y, z_under),
            (-hw_side_bot, y, z_side_bot),
            (-st_scaled.hw_mid, y, z_mid_eff),
            (-st_scaled.hw_belt, y, st_scaled.z_belt),
            (p_r_cant.x, y, p_r_cant.z),
            (p_r_mid.x, y, p_r_mid.z),
            (p_top.x, y, p_top.z),
            (p_l_mid.x, y, p_l_mid.z),
            (p_l_cant.x, y, p_l_cant.z),
            (st_scaled.hw_belt, y, st_scaled.z_belt),
            (st_scaled.hw_mid, y, z_mid_eff),
            (hw_side_bot, y, z_side_bot),
            (st_scaled.hw_bot * 0.62, y, z_under),
        ]
        rings.append(ring)

    add_lofted_tube(bm_body, rings, cap_start=True, cap_end=True)

    # 立体フェンダーフレア＆暗色ホイールハウス遮光ライナー（前後×左右4輪）
    for wy in (wy_front, wy_rear):
        st_w = interpolate_station(stations, wy)
        side_x = st_w.hw_mid
        inner_x = side_x - 0.34
        n_arc = 16

        for side in (-1.0, 1.0):
            flare_rings: list[list[tuple[float, float, float]]] = []
            for k in range(n_arc + 1):
                ang = math.radians(-4.0 + 188.0 * (k / n_arc))
                yy = wy - math.cos(ang) * arch_radius
                zz = max(st_w.z_bot, wheel_z + math.sin(ang) * arch_radius)
                ro_y = wy - math.cos(ang) * (arch_radius + arch_flare_thick)
                ro_z = max(st_w.z_bot, wheel_z + math.sin(ang) * (arch_radius + arch_flare_thick))
                x_in = side * (side_x - 0.025)
                x_out = side * (side_x + arch_flare_out)
                flare_rings.append(
                    [
                        (x_in, yy, zz),
                        (x_out, yy, zz),
                        (x_out, ro_y, ro_z),
                        (x_in, ro_y, ro_z),
                    ]
                )
            add_lofted_tube(bm_trim, flare_rings, cap_start=True, cap_end=True)

            liner_rings: list[list[tuple[float, float, float]]] = []
            r_in = arch_radius - 0.012
            r_out = arch_radius + 0.014
            for k in range(n_arc + 1):
                ang = math.radians(2.0 + 176.0 * (k / n_arc))
                y_in = wy - math.cos(ang) * r_in
                z_in = max(st_w.z_bot + 0.02, wheel_z + math.sin(ang) * r_in)
                y_out = wy - math.cos(ang) * r_out
                z_out = max(st_w.z_bot + 0.02, wheel_z + math.sin(ang) * r_out)
                liner_rings.append(
                    [
                        (side * inner_x, y_in, z_in),
                        (side * (side_x - 0.018), y_in, z_in),
                        (side * (side_x - 0.018), y_out, z_out),
                        (side * inner_x, y_out, z_out),
                    ]
                )
            add_lofted_tube(bm_trim, liner_rings, cap_start=True, cap_end=True)


def add_conformal_end_glass(
    bm_glass: bmesh.types.BMesh,
    bm_trim: bmesh.types.BMesh,
    stations: list[BodyStation],
    *,
    y_start: float,
    y_end: float,
    is_front: bool,
    roof_crown: float = 0.032,
    u_span: float = 0.86,
    v_pad_start: float = 0.06,
    v_pad_end: float = 0.06,
    glass_offset: float = 0.016,
    frit_offset: float = 0.009,
    nu: int = 8,
    nv: int = 5,
) -> None:
    """ボディ断面曲面へ厳密に追従する曲面フロント/リアガラス＋黒セラミック枠を構築する。"""
    st_a = interpolate_station(stations, y_start)
    st_b = interpolate_station(stations, y_end)
    dy = st_b.y - st_a.y
    dz = st_b.z_top - st_a.z_top
    # 外向き法線（フロント: 前上向き、リア: 後上向き）
    n_vec = Vector((0.0, -abs(dz), abs(dy))) if is_front else Vector((0.0, abs(dz), abs(dy)))
    if n_vec.length < 1e-6:
        n_vec = Vector((0.0, -1.0 if is_front else 1.0, 0.2))
    n_vec.normalize()

    def build_patch(
        bm_target: bmesh.types.BMesh,
        u_lim: float,
        vs: float,
        ve: float,
        out_off: float,
        thick: float,
    ) -> None:
        outer_g: list[list[Vector]] = []
        inner_g: list[list[Vector]] = []
        for j in range(nv + 1):
            tv = vs + (ve - vs) * (j / nv)
            y = y_start + (y_end - y_start) * tv
            st = interpolate_station(stations, y)
            out_row: list[Vector] = []
            in_row: list[Vector] = []
            for i in range(nu + 1):
                u = -u_lim + (2.0 * u_lim) * (i / nu)
                p = sample_roof_surface_point(st, u, roof_crown)
                # 横方向曲率の法線寄与をわずかに加えて側面端の食い込みも防止
                n_loc = (n_vec + Vector((u * 0.16, 0.0, 0.0))).normalized()
                out_row.append(p + n_loc * out_off)
                in_row.append(p + n_loc * (out_off - thick))
            outer_g.append(out_row)
            inner_g.append(in_row)
        add_thick_surface_patch(bm_target, outer_g, inner_g)

    # 黒フチ（セラミックプリント枠）を下層に敷き、その上に曲面ガラスを配置
    build_patch(
        bm_trim,
        min(0.93, u_span + 0.04),
        max(0.02, v_pad_start - 0.03),
        min(0.98, 1.0 - v_pad_end + 0.03),
        frit_offset,
        0.010,
    )
    build_patch(
        bm_glass,
        u_span,
        v_pad_start,
        1.0 - v_pad_end,
        glass_offset,
        0.010,
    )


def add_conformal_side_greenhouse(
    bm_glass: bmesh.types.BMesh,
    bm_trim: bmesh.types.BMesh,
    bm_metal: bmesh.types.BMesh,
    stations: list[BodyStation],
    *,
    y_front: float,
    y_rear: float,
    pillar_y_positions: list[float],
    min_cabin_height: float = 0.24,
    t_bot: float = 0.09,
    t_top: float = 0.90,
    glass_offset: float = 0.014,
) -> None:
    """ボディのベルトライン〜カントレール傾斜へ100%追従する左右サイドガラス＆B/Cピラーを構築する。

    Why 断面直接サンプリングするか:
    回転ボックスは符号反転で外へ反り出したり傾斜A/Cピラーから角が突き出たりするが、
    ベルトライン座標 `(hw_belt, z_belt)` とカントレール座標 `(hw_top*0.98, z_top-0.045)` を
    直接補間して外向き法線へオフセットすることで、必ず内傾（タンブルホーム）かつ
    A/Cピラーの輪郭に沿った自動車窓が生成される。
    """
    n_y = 14
    y_samples = [y_front + (y_rear - y_front) * (k / n_y) for k in range(n_y + 1)]

    def eval_wall(y: float, th: float, side: float) -> tuple[Vector, Vector]:
        st = interpolate_station(stations, y)
        x_b = side * st.hw_belt
        z_b = st.z_belt
        x_t = side * st.hw_top * 0.98
        z_t = max(st.z_belt + 0.06, st.z_top - 0.045)
        p = Vector((x_b + (x_t - x_b) * th, y, z_b + (z_t - z_b) * th))
        # 壁面接線 (dx, 0, dz) に対する外向き法線
        dx = x_t - x_b
        dz = z_t - z_b
        n = Vector((dz, 0.0, -dx)) if side > 0.0 else Vector((-dz, 0.0, dx))
        if n.length < 1e-6:
            n = Vector((side, 0.0, 0.0))
        return p, n.normalized()

    for side in (-1.0, 1.0):
        # 1. 曲面サイドガラスパッチ（A/Cピラー端で自然に先細る台形輪郭）
        out_g: list[list[Vector]] = []
        in_g: list[list[Vector]] = []
        valid_ys: list[float] = []
        for y in y_samples:
            st = interpolate_station(stations, y)
            if (st.z_top - 0.045) - st.z_belt >= min_cabin_height:
                valid_ys.append(y)
        if len(valid_ys) < 2:
            continue

        for y in valid_ys:
            out_row: list[Vector] = []
            in_row: list[Vector] = []
            for th in (t_bot, (t_bot + t_top) * 0.5, t_top):
                p, n = eval_wall(y, th, side)
                out_row.append(p + n * glass_offset)
                in_row.append(p + n * (glass_offset - 0.011))
            out_g.append(out_row)
            in_g.append(in_row)
        add_thick_surface_patch(bm_glass, out_g, in_g)

        # 2. ベルトライン下のクロームウェザーストリップモール
        m_out: list[list[Vector]] = []
        m_in: list[list[Vector]] = []
        for y in valid_ys:
            p0, n0 = eval_wall(y, max(0.01, t_bot - 0.055), side)
            p1, n1 = eval_wall(y, t_bot + 0.01, side)
            m_out.append([p0 + n0 * (glass_offset + 0.004), p1 + n1 * (glass_offset + 0.004)])
            m_in.append([p0 + n0 * (glass_offset - 0.008), p1 + n1 * (glass_offset - 0.008)])
        add_thick_surface_patch(bm_metal, m_out, m_in)

        # 3. B/C ピラーブラックアウト仕切り（ガラスより 5mm だけ外側にフラッシュ配置）
        for py in pillar_y_positions:
            p_out: list[list[Vector]] = []
            p_in: list[list[Vector]] = []
            for dy in (-0.038, 0.038):
                out_r: list[Vector] = []
                in_r: list[Vector] = []
                for th in (t_bot - 0.02, t_top + 0.02):
                    p, n = eval_wall(py + dy, th, side)
                    out_r.append(p + n * (glass_offset + 0.005))
                    in_r.append(p + n * (glass_offset - 0.006))
                p_out.append(out_r)
                p_in.append(in_r)
            add_thick_surface_patch(bm_trim, p_out, p_in)


def add_detailed_wheel(
    bm_tire: bmesh.types.BMesh,
    bm_rim: bmesh.types.BMesh,
    *,
    center_x: float,
    center_y: float,
    tire_radius: float,
    tire_width: float,
    spoke_count: int = 10,
    is_bus_wheel: bool = False,
) -> None:
    """ラウンドサイドウォール付き立体タイヤ＋暗色ブレーキディスク＋マルチスポークホイールを造形する。

    接地厳密保証: タイヤ最下端は正確に `Z = 0.000m` (`center_z = tire_radius`)。
    """
    side = -1.0 if center_x < 0.0 else 1.0
    cz = tire_radius
    hw = tire_width * 0.5
    r_rim = tire_radius * (0.56 if is_bus_wheel else 0.66)
    r_tread = tire_radius
    r_shoulder = tire_radius * 0.96

    # 1. タイヤ（24 分割ラウンドトレッド＋サイドウォール環状ロフト）
    n_seg = 24
    prof = [
        (-hw * 0.84, r_rim * 0.98),
        (-hw, r_rim * 1.14),
        (-hw * 0.96, r_shoulder),
        (-hw * 0.42, r_tread),
        (hw * 0.42, r_tread),
        (hw * 0.96, r_shoulder),
        (hw, r_rim * 1.14),
        (hw * 0.84, r_rim * 0.98),
    ]
    n_p = len(prof)
    t_rings: list[list[bmesh.types.BMVert]] = []
    for i in range(n_seg):
        ang = (2.0 * math.pi * i) / n_seg
        ca, sa = math.cos(ang), math.sin(ang)
        t_rings.append(
            [
                bm_tire.verts.new(Vector((center_x + dx, center_y + ca * rad, cz + sa * rad)))
                for dx, rad in prof
            ]
        )
    for i in range(n_seg):
        inext = (i + 1) % n_seg
        for j in range(n_p):
            jn = (j + 1) % n_p
            with contextlib.suppress(ValueError):
                bm_tire.faces.new(
                    (t_rings[i][j], t_rings[i][jn], t_rings[inext][jn], t_rings[inext][j])
                )

    # 2. 暗色インナーブレーキローター＆キャリパー遮光盤（スポークのコントラストと奥行きを演出）
    r_lip_in = r_rim * 0.85
    add_cylinder_part(
        bm_tire,
        (center_x + side * (hw * 0.20 if is_bus_wheel else hw * 0.36), center_y, cz),
        radius=r_lip_in * 0.94,
        depth=hw * 0.36,
        segments=20,
        axis="X",
    )

    # 3. ホイールバレル＆アウターリムリング（メタリック）
    r_hub = r_rim * 0.28
    x_outer = center_x + side * hw * 0.86
    x_inner = center_x - side * hw * 0.66
    rim_prof = [
        (x_inner, r_rim * 0.96),
        (x_outer, r_rim * 0.98),
        (x_outer, r_lip_in),
        (x_inner, r_lip_in),
    ]
    n_rp = len(rim_prof)
    r_rings: list[list[bmesh.types.BMVert]] = []
    for i in range(n_seg):
        ang = (2.0 * math.pi * i) / n_seg
        ca, sa = math.cos(ang), math.sin(ang)
        r_rings.append(
            [
                bm_rim.verts.new(Vector((px, center_y + ca * rad, cz + sa * rad)))
                for px, rad in rim_prof
            ]
        )
    for i in range(n_seg):
        inext = (i + 1) % n_seg
        for j in range(n_rp):
            jn = (j + 1) % n_rp
            with contextlib.suppress(ValueError):
                bm_rim.faces.new(
                    (r_rings[i][j], r_rings[i][jn], r_rings[inext][jn], r_rings[inext][j])
                )

    # 4. センターハブ＆スポーク（またはバス用深リム＆8本ホイールナット）
    add_cylinder_part(
        bm_rim,
        (center_x + side * (hw * 0.45 if is_bus_wheel else hw * 0.68), center_y, cz),
        radius=r_hub * 0.95,
        depth=0.048,
        segments=16,
        axis="X",
    )
    add_cylinder_part(
        bm_tire,
        (center_x + side * (hw * 0.49 if is_bus_wheel else hw * 0.74), center_y, cz),
        radius=r_hub * 0.46,
        depth=0.018,
        segments=14,
        axis="X",
    )

    if is_bus_wheel:
        # 大型路線バス用8本ラグナット環
        lug_r = r_hub * 1.45
        lug_x = center_x + side * hw * 0.46
        for s in range(8):
            ang = (2.0 * math.pi * s) / 8.0
            add_cylinder_part(
                bm_rim,
                (lug_x, center_y + math.cos(ang) * lug_r, cz + math.sin(ang) * lug_r),
                radius=0.016,
                depth=0.045,
                segments=8,
                axis="X",
            )
    else:
        spoke_len = r_lip_in - r_hub * 0.72
        spoke_mid_r = r_hub * 0.72 + spoke_len * 0.5
        spoke_w = max(0.016, r_rim * 0.115)
        spoke_x = center_x + side * hw * 0.70
        for s in range(spoke_count):
            ang = (2.0 * math.pi * s) / spoke_count
            sy = center_y + math.cos(ang) * spoke_mid_r
            sz = cz + math.sin(ang) * spoke_mid_r
            add_beveled_box(
                bm_rim,
                (spoke_x, sy, sz),
                (0.028, spoke_len, spoke_w),
                bevel=0.004,
                segments=1,
                rot_euler=(-ang, 0.0, 0.0),
            )


def add_side_mirrors(
    bm_body: bmesh.types.BMesh,
    bm_trim: bmesh.types.BMesh,
    *,
    x_door: float,
    y_pos: float,
    z_pos: float,
    stalk_len: float = 0.085,
    head_size: tuple[float, float, float] = (0.15, 0.10, 0.10),
) -> None:
    """左右ドアミラー（支持アーム＋流線形ミラーハウジング）を追加する。"""
    for side in (-1.0, 1.0):
        add_beveled_box(
            bm_trim,
            (side * (x_door + stalk_len * 0.45), y_pos, z_pos - 0.02),
            (stalk_len, 0.045, 0.032),
            bevel=0.006,
            segments=1,
        )
        add_beveled_box(
            bm_body,
            (side * (x_door + stalk_len + head_size[0] * 0.35), y_pos + 0.02, z_pos + 0.015),
            head_size,
            bevel=0.022,
            segments=2,
        )


# ==============================================================================
# 車種 1: NpcSedan (現代日本ファストバックセダン: 4.56m × 1.78m × 1.44m)
# ==============================================================================


def build_npc_sedan(mats: dict[str, bpy.types.Material]) -> list[bpy.types.Object]:
    """現代日本のプリウス/クラウン系ファストバックセダンを構築する。"""
    bm_body = bmesh.new()
    bm_glass = bmesh.new()
    bm_trim = bmesh.new()
    bm_metal = bmesh.new()
    bm_head = bmesh.new()
    bm_tail = bmesh.new()

    stations = [
        BodyStation(-2.28, 0.23, 0.44, 0.65, 0.68, 0.72, 0.82, 0.78, 0.64),
        BodyStation(-2.06, 0.20, 0.46, 0.75, 0.78, 0.80, 0.88, 0.85, 0.70),
        BodyStation(-1.37, 0.19, 0.48, 0.84, 0.88, 0.84, 0.89, 0.87, 0.74),
        BodyStation(-1.02, 0.19, 0.50, 0.88, 0.92, 0.84, 0.89, 0.87, 0.74),
        BodyStation(-0.34, 0.19, 0.50, 0.90, 1.41, 0.84, 0.89, 0.86, 0.64),
        BodyStation(0.68, 0.19, 0.50, 0.92, 1.40, 0.84, 0.89, 0.86, 0.63),
        BodyStation(1.56, 0.20, 0.52, 0.94, 1.00, 0.84, 0.89, 0.86, 0.70),
        BodyStation(1.98, 0.22, 0.54, 0.93, 0.96, 0.80, 0.87, 0.84, 0.70),
        BodyStation(2.28, 0.28, 0.56, 0.88, 0.90, 0.72, 0.81, 0.78, 0.64),
    ]
    build_sculpted_body_with_arches(
        bm_body,
        bm_trim,
        stations,
        wy_front=-1.37,
        wy_rear=1.37,
        wheel_z=0.325,
        arch_radius=0.372,
        arch_flare_out=0.018,
    )

    # 100% 曲面追従フロント/リア/サイドグリーンハウスガラス
    add_conformal_end_glass(
        bm_glass, bm_trim, stations, y_start=-1.02, y_end=-0.34, is_front=True, u_span=0.86
    )
    add_conformal_end_glass(
        bm_glass, bm_trim, stations, y_start=0.68, y_end=1.56, is_front=False, u_span=0.84
    )
    add_conformal_side_greenhouse(
        bm_glass,
        bm_trim,
        bm_metal,
        stations,
        y_front=-0.88,
        y_rear=1.36,
        pillar_y_positions=[0.12],
        min_cabin_height=0.22,
    )

    # フロントアンダースポイラー & 大型台形フロントグリル & クロームバー
    add_beveled_box(bm_trim, (0.0, -2.23, 0.34), (1.16, 0.10, 0.24), bevel=0.02, segments=2)
    add_beveled_box(bm_trim, (0.0, -2.26, 0.20), (1.52, 0.12, 0.06), bevel=0.015, segments=1)
    for gz in (0.28, 0.34, 0.40):
        add_beveled_box(bm_metal, (0.0, -2.28, gz), (1.04, 0.02, 0.015), bevel=0.004, segments=1)
    add_beveled_box(bm_metal, (0.0, -2.275, 0.57), (0.14, 0.03, 0.085), bevel=0.015, segments=2)
    add_beveled_box(bm_metal, (0.0, -2.295, 0.39), (0.33, 0.02, 0.165), bevel=0.005, segments=1)

    # リアディフューザー & マフラーカッター & リアナンバー
    add_beveled_box(bm_trim, (0.0, 2.24, 0.31), (1.42, 0.10, 0.16), bevel=0.02, segments=1)
    for sx in (-0.56, 0.56):
        add_cylinder_part(
            bm_metal, (sx, 2.28, 0.28), radius=0.042, depth=0.09, segments=16, axis="Y"
        )
    add_beveled_box(bm_metal, (0.0, 2.285, 0.56), (0.33, 0.02, 0.165), bevel=0.005, segments=1)

    # シャークフィンアンテナ & サイドミラー & ドアハンドル
    add_beveled_box(bm_body, (0.0, 0.52, 1.465), (0.04, 0.18, 0.075), bevel=0.015, segments=2)
    add_side_mirrors(bm_body, bm_trim, x_door=0.86, y_pos=-0.62, z_pos=0.95)
    for side in (-1.0, 1.0):
        for hy in (-0.18, 0.62):
            add_beveled_box(bm_metal, (side * 0.892, hy, 0.82), (0.028, 0.14, 0.030), bevel=0.006)

    # 4輪立体タイヤ & 10本スポークアルミホイール (min_z = 0.000m)
    for wx in (-0.77, 0.77):
        for wy in (-1.37, 1.37):
            add_detailed_wheel(
                bm_trim,
                bm_metal,
                center_x=wx,
                center_y=wy,
                tire_radius=0.325,
                tire_width=0.22,
                spoke_count=10,
            )

    # スカルプト暗色ベゼル＋シャープ LED ヘッドライト（左右、-Y 前方のノーズテーパーに厳密追従）
    for side in (-1.0, 1.0):
        add_beveled_box(
            bm_trim,
            (side * 0.50, -2.238, 0.59),
            (0.36, 0.08, 0.105),
            bevel=0.022,
            segments=2,
            rot_euler=(0.0, 0.0, -side * 0.14),
        )
        add_beveled_box(
            bm_head,
            (side * 0.50, -2.266, 0.595),
            (0.30, 0.045, 0.062),
            bevel=0.014,
            segments=2,
            rot_euler=(0.0, 0.0, -side * 0.14),
        )

    # 暗色ベゼル＋フルワイド横一文字 LED テールランプ（後端幅 1.34m の内側に美しく収める）
    add_beveled_box(bm_trim, (0.0, 2.255, 0.79), (1.28, 0.075, 0.105), bevel=0.02, segments=2)
    add_beveled_box(bm_tail, (0.0, 2.282, 0.79), (1.22, 0.04, 0.052), bevel=0.012, segments=2)
    for side in (-1.0, 1.0):
        add_beveled_box(
            bm_tail,
            (side * 0.53, 2.266, 0.79),
            (0.22, 0.055, 0.080),
            bevel=0.016,
            segments=2,
            rot_euler=(0.0, 0.0, side * 0.12),
        )

    return [
        finalize_bmesh_object(bm_body, "NpcSedan_Body", mats["body"]),
        finalize_bmesh_object(bm_glass, "NpcSedan_Glass", mats["glass"]),
        finalize_bmesh_object(bm_trim, "NpcSedan_Trim", mats["trim"]),
        finalize_bmesh_object(bm_metal, "NpcSedan_Metal", mats["metal"]),
        finalize_bmesh_object(bm_head, "NpcSedan_Headlight", mats["headlight"]),
        finalize_bmesh_object(bm_tail, "NpcSedan_Taillight", mats["taillight"]),
    ]


# ==============================================================================
# 車種 2: NpcTaxi (トヨタ JPN TAXI トールワゴン: 4.40m × 1.72m × 1.75m)
# ==============================================================================


def build_npc_taxi(mats: dict[str, bpy.types.Material]) -> list[bpy.types.Object]:
    """東京の街を象徴するトヨタ JPN TAXI 専用トールワゴンを構築する。"""
    bm_body = bmesh.new()
    bm_glass = bmesh.new()
    bm_trim = bmesh.new()
    bm_metal = bmesh.new()
    bm_head = bmesh.new()
    bm_tail = bmesh.new()
    bm_roof = bmesh.new()

    stations = [
        BodyStation(-2.20, 0.22, 0.48, 0.84, 0.88, 0.72, 0.82, 0.79, 0.68),
        BodyStation(-1.98, 0.19, 0.50, 0.92, 0.96, 0.80, 0.86, 0.84, 0.74),
        BodyStation(-1.38, 0.19, 0.50, 0.96, 1.00, 0.82, 0.86, 0.84, 0.75),
        BodyStation(-1.04, 0.19, 0.50, 0.98, 1.02, 0.82, 0.86, 0.84, 0.75),
        BodyStation(-0.56, 0.19, 0.52, 0.99, 1.71, 0.82, 0.86, 0.84, 0.70),
        BodyStation(1.37, 0.19, 0.52, 1.00, 1.71, 0.82, 0.86, 0.84, 0.70),
        BodyStation(1.90, 0.20, 0.52, 1.00, 1.66, 0.80, 0.85, 0.83, 0.69),
        BodyStation(2.20, 0.24, 0.54, 0.98, 1.04, 0.74, 0.81, 0.78, 0.66),
    ]
    build_sculpted_body_with_arches(
        bm_body,
        bm_trim,
        stations,
        wy_front=-1.38,
        wy_rear=1.37,
        wheel_z=0.315,
        arch_radius=0.362,
        arch_flare_out=0.016,
    )

    add_conformal_end_glass(
        bm_glass, bm_trim, stations, y_start=-1.04, y_end=-0.56, is_front=True, u_span=0.86
    )
    add_conformal_end_glass(
        bm_glass, bm_trim, stations, y_start=1.90, y_end=2.20, is_front=False, u_span=0.84
    )
    add_conformal_side_greenhouse(
        bm_glass,
        bm_trim,
        bm_metal,
        stations,
        y_front=-0.88,
        y_rear=1.86,
        pillar_y_positions=[-0.02, 1.12],
        min_cabin_height=0.34,
    )

    # JPN TAXI クラシック直立グリル＆クローム枠
    add_beveled_box(bm_metal, (0.0, -2.195, 0.68), (0.86, 0.08, 0.34), bevel=0.022, segments=2)
    add_beveled_box(bm_trim, (0.0, -2.215, 0.68), (0.78, 0.07, 0.28), bevel=0.015, segments=1)
    for gz in (0.60, 0.66, 0.72, 0.78):
        add_beveled_box(bm_metal, (0.0, -2.248, gz), (0.74, 0.018, 0.014), bevel=0.003, segments=1)
    add_beveled_box(bm_trim, (0.0, -2.205, 0.32), (1.44, 0.10, 0.16), bevel=0.02, segments=1)
    add_beveled_box(bm_trim, (0.0, 2.195, 0.30), (1.46, 0.10, 0.16), bevel=0.02, segments=1)
    add_beveled_box(bm_metal, (0.0, -2.255, 0.38), (0.33, 0.02, 0.165), bevel=0.005)
    add_beveled_box(bm_metal, (0.0, 2.228, 0.62), (0.33, 0.02, 0.165), bevel=0.005)

    # ドアミラー & スライドドアハンドル
    add_side_mirrors(bm_body, bm_trim, x_door=0.84, y_pos=-0.72, z_pos=1.06)
    for side in (-1.0, 1.0):
        add_beveled_box(bm_metal, (side * 0.862, 0.08, 0.88), (0.028, 0.15, 0.032), bevel=0.006)
        add_beveled_box(bm_metal, (side * 0.862, 0.42, 0.88), (0.028, 0.15, 0.032), bevel=0.006)

    # 4輪タイヤ & 8スポーク 15インチホイール (min_z = 0.000m)
    for wx in (-0.75, 0.75):
        for wy in (-1.38, 1.37):
            add_detailed_wheel(
                bm_trim,
                bm_metal,
                center_x=wx,
                center_y=wy,
                tire_radius=0.315,
                tire_width=0.20,
                spoke_count=8,
            )

    # JPN TAXI 象徴の丸目クラシカルクロームベゼル＋丸型 LED ヘッドランプ
    for side in (-1.0, 1.0):
        add_cylinder_part(
            bm_metal,
            (side * 0.60, -2.18, 0.72),
            radius=0.115,
            depth=0.09,
            segments=20,
            axis="Y",
            scale_yz=(1.05, 0.94),
        )
        add_cylinder_part(
            bm_trim,
            (side * 0.60, -2.21, 0.72),
            radius=0.096,
            depth=0.05,
            segments=20,
            axis="Y",
            scale_yz=(1.05, 0.94),
        )
        add_cylinder_part(
            bm_head,
            (side * 0.60, -2.225, 0.72),
            radius=0.084,
            depth=0.036,
            segments=20,
            axis="Y",
            scale_yz=(1.05, 0.94),
        )

    # 縦型リアコンビネーションテールランプ（暗色ハウジング＋赤LED）
    for side in (-1.0, 1.0):
        add_beveled_box(
            bm_trim, (side * 0.68, 2.175, 0.88), (0.17, 0.09, 0.38), bevel=0.024, segments=2
        )
        add_beveled_box(
            bm_tail, (side * 0.68, 2.205, 0.88), (0.125, 0.05, 0.32), bevel=0.018, segments=2
        )

    # 東京タクシー社名表示灯（行灯）ベース＋滑らかな発光ドーム & 左前「空車」表示灯
    add_beveled_box(bm_trim, (0.0, -0.18, 1.755), (0.48, 0.24, 0.045), bevel=0.01)
    add_beveled_box(bm_roof, (0.0, -0.18, 1.835), (0.42, 0.19, 0.135), bevel=0.032, segments=2)
    # 助手席側（+X）フロントガラス内側の「空車」スーパーサイン
    add_beveled_box(bm_roof, (0.34, -0.96, 1.12), (0.24, 0.055, 0.105), bevel=0.014)

    return [
        finalize_bmesh_object(bm_body, "NpcTaxi_Body", mats["taxi_body"]),
        finalize_bmesh_object(bm_glass, "NpcTaxi_Glass", mats["glass"]),
        finalize_bmesh_object(bm_trim, "NpcTaxi_Trim", mats["trim"]),
        finalize_bmesh_object(bm_metal, "NpcTaxi_Metal", mats["metal"]),
        finalize_bmesh_object(bm_head, "NpcTaxi_Headlight", mats["headlight"]),
        finalize_bmesh_object(bm_tail, "NpcTaxi_Taillight", mats["taillight"]),
        finalize_bmesh_object(bm_roof, "NpcTaxi_RoofSign", mats["taxi_roof"]),
    ]


# ==============================================================================
# 車種 3: NpcVan (トヨタ ハイエース / アルファード系 1BOX: 4.68m × 1.74m × 1.98m)
# ==============================================================================


def build_npc_van(mats: dict[str, bpy.types.Material]) -> list[bpy.types.Object]:
    """日本の商用バン・高級ミニバン（ハイエース/アルファード系 1BOX）を構築する。"""
    bm_body = bmesh.new()
    bm_glass = bmesh.new()
    bm_trim = bmesh.new()
    bm_metal = bmesh.new()
    bm_head = bmesh.new()
    bm_tail = bmesh.new()

    stations = [
        BodyStation(-2.34, 0.24, 0.54, 1.04, 1.10, 0.76, 0.85, 0.83, 0.74),
        BodyStation(-2.06, 0.22, 0.56, 1.12, 1.18, 0.83, 0.87, 0.85, 0.78),
        BodyStation(-1.58, 0.22, 0.56, 1.14, 1.93, 0.84, 0.87, 0.86, 0.76),
        BodyStation(-1.32, 0.22, 0.56, 1.14, 1.95, 0.84, 0.87, 0.86, 0.76),
        BodyStation(1.30, 0.22, 0.56, 1.14, 1.95, 0.84, 0.87, 0.86, 0.76),
        BodyStation(2.14, 0.23, 0.58, 1.14, 1.92, 0.82, 0.86, 0.85, 0.75),
        BodyStation(2.34, 0.26, 0.60, 1.12, 1.24, 0.76, 0.83, 0.81, 0.72),
    ]
    build_sculpted_body_with_arches(
        bm_body,
        bm_trim,
        stations,
        wy_front=-1.32,
        wy_rear=1.30,
        wheel_z=0.345,
        arch_radius=0.392,
        arch_flare_out=0.016,
    )

    add_conformal_end_glass(
        bm_glass, bm_trim, stations, y_start=-2.06, y_end=-1.58, is_front=True, u_span=0.87
    )
    add_conformal_end_glass(
        bm_glass, bm_trim, stations, y_start=2.14, y_end=2.34, is_front=False, u_span=0.85
    )
    add_conformal_side_greenhouse(
        bm_glass,
        bm_trim,
        bm_metal,
        stations,
        y_front=-1.90,
        y_rear=2.10,
        pillar_y_positions=[-0.42, 0.78],
        min_cabin_height=0.34,
    )

    # 迫力ある 1BOX 大型多段クロームフロントグリル & ロアバンパー
    add_beveled_box(bm_trim, (0.0, -2.325, 0.77), (1.06, 0.08, 0.42), bevel=0.02, segments=2)
    for gz in (0.63, 0.71, 0.79, 0.87, 0.95):
        add_beveled_box(bm_metal, (0.0, -2.358, gz), (0.98, 0.025, 0.020), bevel=0.005)
    add_beveled_box(bm_trim, (0.0, -2.325, 0.34), (1.54, 0.12, 0.18), bevel=0.025)
    add_beveled_box(bm_trim, (0.0, 2.325, 0.34), (1.54, 0.12, 0.18), bevel=0.025)
    add_beveled_box(bm_metal, (0.0, -2.368, 0.40), (0.33, 0.02, 0.165), bevel=0.005)
    add_beveled_box(bm_metal, (0.0, 2.35, 0.70), (0.33, 0.02, 0.165), bevel=0.005)

    # スライドドアレール溝・ルーフレール・縦型 1BOX サイドミラー
    for side in (-1.0, 1.0):
        add_beveled_box(bm_trim, (side * 0.872, 1.38, 1.11), (0.018, 1.35, 0.026), bevel=0.004)
        add_beveled_box(bm_trim, (side * 0.68, 0.25, 1.985), (0.04, 3.10, 0.036), bevel=0.008)
    add_side_mirrors(
        bm_body,
        bm_trim,
        x_door=0.86,
        y_pos=-1.68,
        z_pos=1.28,
        stalk_len=0.10,
        head_size=(0.13, 0.11, 0.21),
    )

    # 4輪商用タイヤ＆6スポークホイール (min_z = 0.000m)
    for wx in (-0.75, 0.75):
        for wy in (-1.32, 1.30):
            add_detailed_wheel(
                bm_trim,
                bm_metal,
                center_x=wx,
                center_y=wy,
                tire_radius=0.345,
                tire_width=0.22,
                spoke_count=6,
            )

    # 暗色ベゼル＋大型角目ツイン LED ヘッドライト & 縦型リアテールランプ
    for side in (-1.0, 1.0):
        add_beveled_box(
            bm_trim, (side * 0.64, -2.30, 0.85), (0.30, 0.11, 0.18), bevel=0.026, segments=2
        )
        add_beveled_box(
            bm_head, (side * 0.64, -2.338, 0.85), (0.24, 0.055, 0.125), bevel=0.018, segments=2
        )
        add_beveled_box(
            bm_trim, (side * 0.72, 2.295, 0.94), (0.16, 0.09, 0.48), bevel=0.024, segments=2
        )
        add_beveled_box(
            bm_tail, (side * 0.72, 2.326, 0.94), (0.115, 0.048, 0.42), bevel=0.018, segments=2
        )

    return [
        finalize_bmesh_object(bm_body, "NpcVan_Body", mats["body"]),
        finalize_bmesh_object(bm_glass, "NpcVan_Glass", mats["glass"]),
        finalize_bmesh_object(bm_trim, "NpcVan_Trim", mats["trim"]),
        finalize_bmesh_object(bm_metal, "NpcVan_Metal", mats["metal"]),
        finalize_bmesh_object(bm_head, "NpcVan_Headlight", mats["headlight"]),
        finalize_bmesh_object(bm_tail, "NpcVan_Taillight", mats["taillight"]),
    ]


# ==============================================================================
# 車種 4: NpcBus (いすゞ エルガ / 日野 ブルーリボン ノンステップ路線バス: 9.40m)
# ==============================================================================


def build_npc_bus(mats: dict[str, bpy.types.Material]) -> list[bpy.types.Object]:
    """東京都営バス・東急バス仕様のノンステップ路線バスを構築する。"""
    bm_body = bmesh.new()
    bm_glass = bmesh.new()
    bm_trim = bmesh.new()
    bm_metal = bmesh.new()
    bm_stripe = bmesh.new()
    bm_led = bmesh.new()
    bm_head = bmesh.new()
    bm_tail = bmesh.new()

    # ノンステップ路線バス専用ボディ（前面角の過度な絞り込みを抑え、実車のエルガ輪郭を忠実再現）
    stations = [
        BodyStation(-4.70, 0.34, 0.90, 1.18, 2.94, 1.12, 1.18, 1.18, 1.11),
        BodyStation(-4.52, 0.30, 0.92, 1.18, 3.04, 1.18, 1.21, 1.20, 1.15),
        BodyStation(-2.45, 0.30, 0.92, 1.18, 3.05, 1.19, 1.21, 1.20, 1.15),
        BodyStation(2.40, 0.30, 0.92, 1.18, 3.05, 1.19, 1.21, 1.20, 1.15),
        BodyStation(4.52, 0.32, 0.94, 1.18, 3.03, 1.18, 1.21, 1.20, 1.15),
        BodyStation(4.70, 0.38, 0.96, 1.20, 2.94, 1.12, 1.18, 1.18, 1.11),
    ]
    build_sculpted_body_with_arches(
        bm_body,
        bm_trim,
        stations,
        wy_front=-2.45,
        wy_rear=2.40,
        wheel_z=0.485,
        arch_radius=0.555,
        arch_flare_out=0.014,
        arch_flare_thick=0.048,
        nose_taper_y=0.10,
        tail_taper_y=0.10,
        roof_crown=0.050,
    )

    # 1. 前面大型1枚曲面フロントガラス（Z=1.24〜2.54、前面ノーズより確実に外側へフラッシュ配置）
    add_beveled_box(bm_trim, (0.0, -4.695, 1.90), (2.06, 0.06, 1.32), bevel=0.025, segments=2)
    add_beveled_box(bm_glass, (0.0, -4.718, 1.90), (1.96, 0.045, 1.22), bevel=0.02, segments=2)

    # 前面 LED 行先表示器フレーム＋オレンジ発光パネル（路線番号＋行先）
    add_beveled_box(bm_trim, (0.0, -4.695, 2.75), (1.68, 0.07, 0.32), bevel=0.02)
    add_beveled_box(bm_led, (0.0, -4.728, 2.75), (1.54, 0.032, 0.22), bevel=0.008)

    # 2. 左右大面積ブラックサッシ連続側窓（ボディ傾斜に正確一致させて内傾配置）
    # ボディ側面は z=1.18(hw=1.20) → z=3.00(hw=1.127) なので内傾角は atan2(0.073, 1.82) ≈ 0.04 rad
    bus_tumble = math.atan2(1.20 - 1.127, 3.00 - 1.18)
    # 右側（運転席側 -X）連続窓
    add_beveled_box(
        bm_glass,
        (-1.185, 0.05, 1.96),
        (0.045, 8.62, 1.24),
        bevel=0.015,
        rot_euler=(0.0, bus_tumble, 0.0),
    )
    for py in (-3.65, -2.10, -0.55, 1.00, 2.55, 3.95):
        add_beveled_box(
            bm_trim,
            (-1.198, py, 1.96),
            (0.036, 0.085, 1.28),
            bevel=0.008,
            rot_euler=(0.0, bus_tumble, 0.0),
        )

    # 左側（歩道・乗降ドア側 +X）連続窓 + 前扉(-3.88)・中扉(-0.15) の立体乗降ドア枠
    add_beveled_box(
        bm_glass,
        (1.185, 0.05, 1.96),
        (0.045, 8.62, 1.24),
        bevel=0.015,
        rot_euler=(0.0, -bus_tumble, 0.0),
    )
    for door_y, door_w in ((-3.88, 0.92), (-0.15, 1.16)):
        # 乗降ドア黒ゴム枠（低床ステップ位置 Z=0.34〜2.54）
        add_beveled_box(bm_trim, (1.205, door_y, 1.46), (0.042, door_w + 0.08, 2.22), bevel=0.012)
        add_beveled_box(bm_glass, (1.218, door_y, 1.56), (0.032, door_w - 0.10, 1.86), bevel=0.01)
        add_beveled_box(bm_trim, (1.230, door_y, 1.46), (0.024, 0.042, 2.16), bevel=0.005)
    for py in (-2.25, -1.25, 1.15, 2.65, 4.00):
        add_beveled_box(
            bm_trim,
            (1.198, py, 1.96),
            (0.036, 0.085, 1.28),
            bevel=0.008,
            rot_euler=(0.0, -bus_tumble, 0.0),
        )

    # 左側面（歩道側 +X）オレンジ LED 側面行先表示器
    add_beveled_box(bm_trim, (1.212, -1.28, 2.22), (0.045, 0.96, 0.34), bevel=0.01)
    add_beveled_box(bm_led, (1.232, -1.28, 2.22), (0.022, 0.86, 0.24), bevel=0.006)

    # 3. リアガラス＆リアエンジンルーバー
    add_beveled_box(bm_trim, (0.0, 4.695, 2.08), (1.96, 0.055, 0.96), bevel=0.025, segments=2)
    add_beveled_box(bm_glass, (0.0, 4.716, 2.08), (1.86, 0.038, 0.86), bevel=0.02, segments=2)
    for rz in (0.62, 0.72, 0.82, 0.92, 1.02):
        add_beveled_box(bm_trim, (0.0, 4.722, rz), (1.42, 0.026, 0.028), bevel=0.005)

    # 4. 路線バスカラー帯（都営グリーン / 東急レッドをインスタンスカラーで切替、Zファイト完全ゼロ）
    # 右側面 (-X) 連続帯
    add_beveled_box(bm_stripe, (-1.215, 0.0, 1.06), (0.028, 8.92, 0.32), bevel=0.006)
    # 左側面 (+X) 帯は前扉(-3.88)・中扉(-0.15)の黒枠手前で綺麗に分割して干渉ゼロ
    for y0, y1 in ((-3.36, -0.78), (0.48, 4.46)):
        add_beveled_box(
            bm_stripe, (1.215, (y0 + y1) * 0.5, 1.06), (0.028, y1 - y0, 0.32), bevel=0.006
        )
    # 前面・後面カラー帯（ボディ前後面 -4.70 / +4.70 より明確に 2.2cm 外側、幅はコーナー内側）
    add_beveled_box(bm_stripe, (0.0, -4.722, 1.06), (2.00, 0.032, 0.26), bevel=0.01)
    add_beveled_box(bm_stripe, (0.0, 4.722, 1.24), (2.00, 0.032, 0.26), bevel=0.01)

    # 5. 屋上デンソー大型エアコンユニット＆換気ベンチレーター＆非常口ハッチ
    add_beveled_box(bm_trim, (0.0, -0.15, 3.19), (1.68, 3.45, 0.24), bevel=0.06, segments=2)
    add_beveled_box(bm_stripe, (0.0, -0.15, 3.24), (1.46, 2.95, 0.14), bevel=0.04, segments=2)
    for vy in (-3.05, 2.85):
        add_beveled_box(bm_trim, (0.0, vy, 3.12), (0.78, 0.68, 0.09), bevel=0.02)

    # 6. 日本の路線バス特有の左右ロングアーム突出しサイドミラー（上下ブラケット連結済み）
    # 左歩道側 (+X): Aピラーから前方に突き出し、上下パイプでミラー本体を確実に挟み込む
    add_beveled_box(bm_trim, (1.22, -4.82, 2.38), (0.16, 0.34, 0.035), bevel=0.006)
    add_beveled_box(bm_trim, (1.28, -4.98, 2.18), (0.04, 0.04, 0.42), bevel=0.006)
    add_beveled_box(bm_trim, (1.22, -4.82, 1.98), (0.16, 0.34, 0.035), bevel=0.006)
    add_beveled_box(bm_trim, (1.30, -5.00, 2.16), (0.14, 0.09, 0.34), bevel=0.02, segments=2)
    # 右運転席側 (-X): 横張り出し大型ミラー（上下アーム連結）
    add_beveled_box(bm_trim, (-1.26, -4.52, 2.26), (0.26, 0.045, 0.035), bevel=0.006)
    add_beveled_box(bm_trim, (-1.26, -4.52, 1.88), (0.26, 0.045, 0.035), bevel=0.006)
    add_beveled_box(bm_trim, (-1.36, -4.52, 2.07), (0.14, 0.09, 0.34), bevel=0.02, segments=2)

    # 7. 前後ブラックバンパー＆緑事業用ナンバープレート
    add_beveled_box(bm_trim, (0.0, -4.705, 0.48), (2.22, 0.12, 0.30), bevel=0.028)
    add_beveled_box(bm_trim, (0.0, 4.705, 0.48), (2.22, 0.12, 0.30), bevel=0.028)
    add_beveled_box(bm_metal, (0.0, -4.772, 0.50), (0.44, 0.02, 0.22), bevel=0.006)
    add_beveled_box(bm_metal, (0.0, 4.772, 0.54), (0.44, 0.02, 0.22), bevel=0.006)

    # 8. 大型 22.5 インチ路線バスタイヤ＆深リム8ナットホイール (min_z = 0.000m)
    for wx in (-1.04, 1.04):
        for wy in (-2.45, 2.40):
            add_detailed_wheel(
                bm_trim,
                bm_metal,
                center_x=wx,
                center_y=wy,
                tire_radius=0.485,
                tire_width=0.30,
                is_bus_wheel=True,
            )

    # 9. 前面暗色ベゼル＋LED ヘッドライト＋上部車幅灯 / 後面縦3連 LED テールランプ
    for side in (-1.0, 1.0):
        add_beveled_box(
            bm_trim, (side * 0.80, -4.715, 0.68), (0.36, 0.06, 0.17), bevel=0.02, segments=2
        )
        add_beveled_box(
            bm_head, (side * 0.80, -4.742, 0.68), (0.30, 0.036, 0.11), bevel=0.015, segments=2
        )
        add_beveled_box(
            bm_head, (side * 0.94, -4.69, 2.94), (0.14, 0.06, 0.06), bevel=0.012, segments=2
        )
        add_beveled_box(
            bm_trim, (side * 0.90, 4.71, 0.96), (0.18, 0.06, 0.54), bevel=0.02, segments=2
        )
        add_beveled_box(
            bm_tail, (side * 0.90, 4.738, 0.96), (0.13, 0.036, 0.48), bevel=0.015, segments=2
        )
        add_beveled_box(
            bm_tail, (side * 0.94, 4.69, 2.92), (0.14, 0.06, 0.06), bevel=0.012, segments=2
        )

    return [
        finalize_bmesh_object(bm_body, "NpcBus_Body", mats["bus_body"]),
        finalize_bmesh_object(bm_glass, "NpcBus_Glass", mats["glass"]),
        finalize_bmesh_object(bm_trim, "NpcBus_Trim", mats["trim"]),
        finalize_bmesh_object(bm_metal, "NpcBus_Metal", mats["metal"]),
        finalize_bmesh_object(bm_stripe, "NpcBus_Stripe", mats["bus_stripe"]),
        finalize_bmesh_object(bm_led, "NpcBus_LedDisplay", mats["bus_led"]),
        finalize_bmesh_object(bm_head, "NpcBus_Headlight", mats["headlight"]),
        finalize_bmesh_object(bm_tail, "NpcBus_Taillight", mats["taillight"]),
    ]


# ==============================================================================
# 360度収束レビュー用レンダリング
# ==============================================================================


def render_360_review(glb_path: Path, review_dir: Path) -> list[Path]:
    """4車種を並べて 360度＋接写アングルからレンダリングし、視覚監査画像を出力する。"""
    clean_scene()
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    offsets = {
        "NpcSedan": -5.6,
        "NpcTaxi": -2.4,
        "NpcVan": 0.8,
        "NpcBus": 4.6,
    }
    for obj in list(bpy.data.objects):
        for prefix, x_off in offsets.items():
            if obj.name.startswith(prefix):
                obj.location.x += x_off
                break

    bpy.ops.mesh.primitive_plane_add(size=44.0, location=(0.0, 0.0, 0.0))
    ground = bpy.context.active_object
    ground.data.materials.append(
        create_pbr_material("ReviewGround", (0.26, 0.28, 0.31, 1.0), roughness=0.88)
    )

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.4
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sun_obj.rotation_euler = (math.radians(46), math.radians(20), math.radians(-38))
    bpy.context.scene.collection.objects.link(sun_obj)

    fill_data = bpy.data.lights.new("Fill", type="AREA")
    fill_data.energy = 900.0
    fill_data.size = 10.0
    fill_obj = bpy.data.objects.new("Fill", fill_data)
    fill_obj.location = (8.0, -12.0, 7.0)
    fill_obj.rotation_euler = (math.radians(60), 0.0, math.radians(30))
    bpy.context.scene.collection.objects.link(fill_obj)

    rim_data = bpy.data.lights.new("Rim", type="AREA")
    rim_data.energy = 700.0
    rim_data.size = 10.0
    rim_obj = bpy.data.objects.new("Rim", rim_data)
    rim_obj.location = (-8.0, 12.0, 6.5)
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
        ("lineup_front_34", (-7.5, -13.5, 4.2), (0.0, 0.0, 1.3), 38.0),
        ("lineup_rear_34", (8.5, 13.5, 4.4), (0.0, 0.0, 1.3), 38.0),
        ("lineup_front", (0.0, -16.5, 2.2), (0.0, 0.0, 1.4), 40.0),
        ("lineup_back", (0.0, 16.5, 2.2), (0.0, 0.0, 1.4), 40.0),
        ("lineup_top", (0.0, -4.5, 16.5), (0.0, 0.0, 1.0), 36.0),
        ("sedan_taxi_closeup", (-7.2, -5.8, 1.75), (-4.0, -0.3, 0.9), 42.0),
        ("van_bus_closeup", (6.8, -8.8, 2.3), (3.4, -0.4, 1.45), 38.0),
        ("bus_curb_side", (12.8, -2.5, 1.8), (4.6, 0.0, 1.45), 38.0),
        ("sedan_rear_34", (-8.8, 5.2, 1.75), (-4.2, 0.4, 0.95), 42.0),
    ]

    review_dir.mkdir(parents=True, exist_ok=True)
    out_paths: list[Path] = []
    for label, pos, tgt, lens in views:
        cam_data.lens = lens
        cam_obj.location = Vector(pos)
        cam_obj.rotation_euler = (Vector(tgt) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
        out_file = review_dir / f"npc_vehicles_{label}.png"
        scene.render.filepath = str(out_file)
        bpy.ops.render.render(write_still=True)
        out_paths.append(out_file)
    return out_paths


def build_all_npc_vehicles(glb_path: Path) -> int:
    """全4車種の NPC 車両をビルドし、単一 Draco 圧縮 GLB へエクスポートする。"""
    clean_scene()

    mats = {
        "body": create_pbr_material(
            "NpcBodyPaint", (0.92, 0.94, 0.96, 1.0), metallic=0.68, roughness=0.22, coat_weight=0.8
        ),
        "taxi_body": create_pbr_material(
            "NpcTaxiPaint", (0.11, 0.18, 0.30, 1.0), metallic=0.62, roughness=0.22, coat_weight=0.8
        ),
        "bus_body": create_pbr_material(
            "NpcBusPaint", (0.93, 0.95, 0.97, 1.0), metallic=0.28, roughness=0.34, coat_weight=0.3
        ),
        "bus_stripe": create_pbr_material(
            "NpcBusStripe", (0.10, 0.64, 0.29, 1.0), metallic=0.18, roughness=0.34
        ),
        "glass": create_pbr_material(
            "NpcGlass", (0.04, 0.07, 0.11, 1.0), metallic=0.20, roughness=0.06, coat_weight=1.0
        ),
        "trim": create_pbr_material(
            "NpcTrimRubber", (0.09, 0.10, 0.12, 1.0), metallic=0.12, roughness=0.76
        ),
        "metal": create_pbr_material(
            "NpcChromeAlloy", (0.82, 0.85, 0.89, 1.0), metallic=0.88, roughness=0.20
        ),
        "headlight": create_pbr_material(
            "NpcHeadlightLED",
            (0.98, 0.99, 1.0, 1.0),
            roughness=0.12,
            emission_color=(1.0, 0.97, 0.90, 1.0),
            emission_strength=1.8,
        ),
        "taillight": create_pbr_material(
            "NpcTaillightLED",
            (0.85, 0.08, 0.08, 1.0),
            roughness=0.16,
            emission_color=(1.0, 0.10, 0.10, 1.0),
            emission_strength=1.5,
        ),
        "taxi_roof": create_pbr_material(
            "NpcTaxiRoofLantern",
            (1.0, 0.92, 0.68, 1.0),
            roughness=0.20,
            emission_color=(1.0, 0.72, 0.18, 1.0),
            emission_strength=1.6,
        ),
        "bus_led": create_pbr_material(
            "NpcBusDestLED",
            (1.0, 0.62, 0.12, 1.0),
            roughness=0.20,
            emission_color=(1.0, 0.56, 0.08, 1.0),
            emission_strength=2.2,
        ),
    }

    all_objs = [
        *build_npc_sedan(mats),
        *build_npc_taxi(mats),
        *build_npc_van(mats),
        *build_npc_bus(mats),
    ]

    for prefix in ("NpcSedan", "NpcTaxi", "NpcVan", "NpcBus"):
        group_objs = [o for o in all_objs if o.name.startswith(prefix)]
        min_z = min(min(v.co.z for v in o.data.vertices) for o in group_objs)
        max_z = max(max(v.co.z for v in o.data.vertices) for o in group_objs)
        min_y = min(min(v.co.y for v in o.data.vertices) for o in group_objs)
        max_y = max(max(v.co.y for v in o.data.vertices) for o in group_objs)
        tris = sum(len(o.data.polygons) for o in group_objs)
        print(
            f"  {prefix}: len={max_y - min_y:.2f}m, z=[{min_z:.4f}, {max_z:.2f}]m, "
            f"parts={len(group_objs)}, polys={tris}"
        )

    return export_glb(glb_path, draco=True, draco_level=6)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Blender NPC road vehicle GLB.")
    parser.add_argument(
        "--render-review", action="store_true", help="Render 360-degree review PNGs."
    )
    parser.add_argument(
        "--review-dir", type=str, default="", help="Output directory for review PNGs."
    )
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else sys.argv[1:]
    args = parser.parse_args(argv)

    repo_root = resolve_repo_root(__file__)
    glb_path = repo_root / "apps" / "web" / "public" / "models" / "npc_vehicles.glb"

    size_bytes = build_all_npc_vehicles(glb_path)
    print(f"Exported {glb_path.name}: {size_bytes / 1024:.1f} KB")

    if args.render_review:
        review_dir = (
            Path(args.review_dir)
            if args.review_dir
            else (repo_root / ".cache" / "blender_review_npc_vehicles")
        )
        paths = render_360_review(glb_path, review_dir)
        print(f"Rendered {len(paths)} review angles into {review_dir}")


if __name__ == "__main__":
    main()
