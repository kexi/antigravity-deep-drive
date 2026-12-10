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
Blender Procedural Modeling Script: 東京の多樹種街路樹（ケヤキ・サクラ）＆日本都市街並みプロップ群。

出力アセット (Draco 圧縮 GLB):
1. apps/web/public/models/street_tree_zelkova.glb
   - 表参道・新宿・都道沿いのケヤキ (Zelkova serrata): 箒状 V 字主枝・3D 鋸歯楕円葉クラスター・御影石保護桝
2. apps/web/public/models/street_tree_sakura.glb
   - 桜丘・隅田川・千鳥ヶ淵のソメイヨシノ (Somei-Yoshino Sakura): 横張り枝ぶり・淡桜色 3D 花弁＆若葉クラスター・御影石保護桝
3. apps/web/public/models/urban_street_props.glb
   - Utility_Pole_Unit: 実寸 11.2m 日本のコンクリート電柱（足場ボルト・2段腕金・碍子6連・柱上変圧器・黄黒反射帯・街区板）
   - Vending_Machine_Unit: 実寸 1.83m 日本の飲料自動販売機（3段発光ディスプレイ・立体ボトル列・取り出し口・投入口）
   - Ac_Outdoor_Unit: 実寸 0.88m エアコン室外機（ファンシュラウド・グリル・羽根・配管カバー・防振ブロック）

360度収束レビュー用レンダリング機能 (`--render-review`) 付き。
"""

from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

import bpy

# isort: split
# Why not: bpy 単体 wheel では import bpy 後に bmesh / mathutils が sys.modules へ登録されるため。
import bmesh
from mathutils import Matrix, Vector

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from common.export_utils import export_glb  # noqa: E402
from common.scene_utils import add_box, clean_scene, resolve_repo_root  # noqa: E402


def create_pbr_material(
    name: str,
    base_color: tuple[float, float, float, float],
    *,
    metallic: float = 0.0,
    roughness: float = 0.5,
    subsurface_weight: float = 0.0,
    emission_color: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
) -> bpy.types.Material:
    """Principled BSDF マテリアルを作成する。"""
    mat = bpy.data.materials.new(name=name)
    nodes = mat.node_tree.nodes
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
    if "Base Color" in bsdf.inputs:
        bsdf.inputs["Base Color"].default_value = base_color
    if "Metallic" in bsdf.inputs:
        bsdf.inputs["Metallic"].default_value = metallic
    if "Roughness" in bsdf.inputs:
        bsdf.inputs["Roughness"].default_value = roughness
    if "Subsurface Weight" in bsdf.inputs:
        bsdf.inputs["Subsurface Weight"].default_value = subsurface_weight
    if emission_color is not None and "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = emission_color
    if emission_strength > 0.0 and "Emission Strength" in bsdf.inputs:
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def add_tapered_tube(
    bm: bmesh.types.BMesh,
    uv_layer,
    points: list[Vector],
    radii: list[float],
    *,
    sides: int = 12,
    ridge_amp: float = 0.03,
    is_main_trunk: bool = False,
    mat_idx: int = 0,
) -> None:
    """3D パスに沿ってテーパー付き円筒（幹・枝・電柱・ケーブル等）を生成する。"""
    rings: list[list[tuple[bmesh.types.BMVert, float]]] = []
    ring_vs: list[float] = []
    accum_len = 0.0

    for idx, pt in enumerate(points):
        if idx > 0:
            accum_len += (pt - points[idx - 1]).length
        ring_vs.append(accum_len * 0.6)

        if idx == 0:
            tangent = (points[1] - points[0]).normalized()
        elif idx == len(points) - 1:
            tangent = (points[-1] - points[-2]).normalized()
        else:
            tangent = (points[idx + 1] - points[idx - 1]).normalized()

        up_ref = Vector((1.0, 0.0, 0.0)) if abs(tangent.z) > 0.92 else Vector((0.0, 0.0, 1.0))
        normal = tangent.cross(up_ref).normalized()
        binormal = tangent.cross(normal).normalized()

        r_base = radii[idx]
        ring: list[tuple[bmesh.types.BMVert, float]] = []
        for s in range(sides):
            ang = (2.0 * math.pi * s) / sides
            flare = 0.0
            if is_main_trunk and pt.z < 0.75:
                t = max(0.0, (0.75 - pt.z) / 0.75)
                flare = t * t * 0.13 * (0.55 + 0.45 * math.cos(ang * 5.0))
            ridge = ridge_amp * r_base * math.cos(ang * 7.0 + accum_len * 1.4)
            r = max(0.008, r_base + flare + ridge)
            v = bm.verts.new(pt + (normal * math.cos(ang) + binormal * math.sin(ang)) * r)
            ring.append((v, s / sides))
        rings.append(ring)

    for i in range(len(rings) - 1):
        r0 = rings[i]
        r1 = rings[i + 1]
        v0 = ring_vs[i]
        v1 = ring_vs[i + 1]
        for s in range(sides):
            sn = (s + 1) % sides
            p00, u0 = r0[s]
            p01, u1 = r0[sn]
            p11, _ = r1[sn]
            p10, _ = r1[s]
            u1_eff = 1.0 if sn == 0 else u1
            try:
                f = bm.faces.new((p00, p01, p11, p10))
                f.smooth = True
                f.material_index = mat_idx
                f.loops[0][uv_layer].uv = (u0, v0)
                f.loops[1][uv_layer].uv = (u1_eff, v0)
                f.loops[2][uv_layer].uv = (u1_eff, v1)
                f.loops[3][uv_layer].uv = (u0, v1)
            except ValueError:
                pass


def add_cylinder_z(
    bm: bmesh.types.BMesh,
    center: Vector,
    radius_bottom: float,
    radius_top: float,
    height: float,
    *,
    segments: int = 16,
    mat_idx: int = 0,
    smooth: bool = True,
) -> None:
    """Z 軸方向の円柱（上下キャップ付き）を BMesh へ追加する。"""
    mat = Matrix.Translation(center)
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius_bottom,
        radius2=radius_top,
        depth=height,
        matrix=mat,
    )
    created_verts = set(res["verts"])
    for f in bm.faces:
        if all(v in created_verts for v in f.verts):
            f.material_index = mat_idx
            f.smooth = smooth


def add_leaf_card_3d(
    bm: bmesh.types.BMesh,
    uv_layer,
    origin: Vector,
    forward: Vector,
    up_hint: Vector,
    length: float,
    width: float,
    arch: float,
    mat_idx: int = 0,
) -> None:
    """7頂点・5面の有機的な楕円葉/花弁クラスター片（ひし形感を排除した丸みシルエット）を追加する。"""
    fwd = forward.normalized()
    side = up_hint.cross(fwd)
    if side.length < 1e-5:
        side = Vector((1.0, 0.0, 0.0)).cross(fwd)
    side.normalize()
    up = fwd.cross(side).normalized()
    if up.z < 0.0:
        side.negate()
        up.negate()

    p_base = origin
    p_l1 = origin + fwd * (length * 0.28) - side * (width * 0.44) + up * (width * 0.06)
    p_r1 = origin + fwd * (length * 0.28) + side * (width * 0.44) + up * (width * 0.06)
    p_l2 = origin + fwd * (length * 0.70) - side * (width * 0.38) + up * (width * 0.03)
    p_r2 = origin + fwd * (length * 0.70) + side * (width * 0.38) + up * (width * 0.03)
    p_mid = origin + fwd * (length * 0.50) + up * (length * 0.05)
    p_tip = origin + fwd * length - up * (arch * length)

    vb = bm.verts.new(p_base)
    vl1 = bm.verts.new(p_l1)
    vr1 = bm.verts.new(p_r1)
    vl2 = bm.verts.new(p_l2)
    vr2 = bm.verts.new(p_r2)
    vm = bm.verts.new(p_mid)
    vt = bm.verts.new(p_tip)

    tri_defs = [
        ((vb, vm, vl1), ((0.5, 0.0), (0.5, 0.5), (0.05, 0.28))),
        ((vb, vr1, vm), ((0.5, 0.0), (0.95, 0.28), (0.5, 0.5))),
        ((vl1, vm, vl2), ((0.05, 0.28), (0.5, 0.5), (0.12, 0.70))),
        ((vr1, vr2, vm), ((0.95, 0.28), (0.88, 0.70), (0.5, 0.5))),
        ((vl2, vm, vt), ((0.12, 0.70), (0.5, 0.5), (0.5, 1.0))),
        ((vm, vr2, vt), ((0.5, 0.5), (0.88, 0.70), (0.5, 1.0))),
    ]
    for verts, uvs in tri_defs:
        try:
            f = bm.faces.new(verts)
            f.smooth = True
            f.material_index = mat_idx
            for loop, uv in zip(f.loops, uvs, strict=False):
                loop[uv_layer].uv = uv
        except ValueError:
            pass


def build_tree_guard(
    bm: bmesh.types.BMesh,
    curb_mat_idx: int,
    iron_mat_idx: int,
) -> None:
    """東京の歩道用 御影石植樹桝＆鋳鉄ツリーサークル格子を生成する。"""
    outer = 0.72
    inner = 0.58
    curb_h = 0.08
    # 4辺の御影石縁石
    thickness = outer - inner
    span = outer * 2.0
    add_box(
        bm,
        Vector((0.0, outer - thickness * 0.5, curb_h * 0.5)),
        Vector((span, thickness, curb_h)),
        mat_idx=curb_mat_idx,
    )
    add_box(
        bm,
        Vector((0.0, -(outer - thickness * 0.5), curb_h * 0.5)),
        Vector((span, thickness, curb_h)),
        mat_idx=curb_mat_idx,
    )
    add_box(
        bm,
        Vector((outer - thickness * 0.5, 0.0, curb_h * 0.5)),
        Vector((thickness, inner * 2.0, curb_h)),
        mat_idx=curb_mat_idx,
    )
    add_box(
        bm,
        Vector((-(outer - thickness * 0.5), 0.0, curb_h * 0.5)),
        Vector((thickness, inner * 2.0, curb_h)),
        mat_idx=curb_mat_idx,
    )

    # 鋳鉄グレーチング格子（放射バー）
    for i in range(8):
        ang = (math.pi * i) / 4.0
        cx = math.cos(ang) * 0.42
        cy = math.sin(ang) * 0.42
        bar_len = 0.34
        mat = Matrix.Translation(Vector((cx, cy, 0.032))) @ Matrix.Rotation(ang, 4, "Z")
        res = bmesh.ops.create_cube(bm, size=1.0)
        for v in res["verts"]:
            v.co.x *= bar_len
            v.co.y *= 0.038
            v.co.z *= 0.022
            v.co = mat @ v.co
        vset = set(res["verts"])
        for f in bm.faces:
            if all(v in vset for v in f.verts):
                f.material_index = iron_mat_idx
                f.smooth = False


def build_species_tree(species: str, output_path: Path) -> int:
    """ケヤキ (zelkova) またはソメイヨシノ (sakura) の実寸 3D 街路樹 GLB を生成する。"""
    clean_scene()
    is_zelkova = species == "zelkova"

    bark_mat = create_pbr_material(
        "ZelkovaBark" if is_zelkova else "SakuraBark",
        base_color=(0.24, 0.21, 0.18, 1.0) if is_zelkova else (0.19, 0.12, 0.10, 1.0),
        roughness=0.86,
        metallic=0.02,
    )
    foliage_mat = create_pbr_material(
        "ZelkovaFoliage" if is_zelkova else "SakuraBlossom",
        base_color=(0.12, 0.36, 0.11, 1.0) if is_zelkova else (0.98, 0.72, 0.80, 1.0),
        roughness=0.44 if is_zelkova else 0.48,
        metallic=0.01,
        subsurface_weight=0.45,
    )
    foliage_accent_mat = create_pbr_material(
        "ZelkovaFoliageLight" if is_zelkova else "SakuraYoungLeaf",
        base_color=(0.24, 0.52, 0.16, 1.0) if is_zelkova else (0.99, 0.85, 0.89, 1.0),
        roughness=0.42,
        metallic=0.01,
        subsurface_weight=0.52,
    )
    curb_mat = create_pbr_material(
        "GraniteCurb", base_color=(0.76, 0.77, 0.79, 1.0), roughness=0.62, metallic=0.04
    )
    iron_mat = create_pbr_material(
        "TreeGuardIron", base_color=(0.15, 0.16, 0.18, 1.0), roughness=0.46, metallic=0.76
    )

    root = bpy.data.objects.new(f"{species.capitalize()}TreeRoot", None)
    bpy.context.scene.collection.objects.link(root)

    # --- 1. 幹・枝ネットワーク (Tree_Trunk) ---
    bm_trunk = bmesh.new()
    uv_trunk = bm_trunk.loops.layers.uv.new("UVMap")

    if is_zelkova:
        # ケヤキ: 直立主幹から Z=2.3m 付近で美しい箒状に広がる V 字主枝 8本
        trunk_pts = [
            Vector((0.0, 0.0, -0.15)),
            Vector((0.02, 0.01, 0.85)),
            Vector((-0.02, 0.03, 1.75)),
            Vector((0.01, -0.02, 2.65)),
            Vector((0.0, 0.0, 3.65)),
        ]
        trunk_rad = [0.27, 0.21, 0.18, 0.15, 0.11]
    else:
        # サクラ: やや曲線的な主幹から Z=2.1m 付近で水平〜やや弧を描いて広がる主枝 7本
        trunk_pts = [
            Vector((0.0, 0.0, -0.15)),
            Vector((0.05, -0.03, 0.80)),
            Vector((0.10, 0.04, 1.65)),
            Vector((0.06, 0.07, 2.45)),
            Vector((-0.02, 0.04, 3.20)),
        ]
        trunk_rad = [0.25, 0.20, 0.17, 0.14, 0.09]

    add_tapered_tube(
        bm_trunk, uv_trunk, trunk_pts, trunk_rad, sides=14, is_main_trunk=True, mat_idx=0
    )

    twig_tips: list[tuple[Vector, Vector]] = []
    golden_angle = math.radians(137.508)
    n_primary = 8 if is_zelkova else 7

    for i in range(n_primary):
        az = i * golden_angle + (0.25 if is_zelkova else 0.7)
        # 階段状に高さを散らし、束ねた硬さを解消
        base_z = (
            (2.10 + (i / max(1, n_primary - 1)) * 1.45)
            if is_zelkova
            else (1.95 + (i / max(1, n_primary - 1)) * 1.25)
        )
        base_pt = Vector((math.cos(az) * 0.06, math.sin(az) * 0.06, base_z))
        dir_xy = Vector((math.cos(az), math.sin(az), 0.0))
        ortho_xy = Vector((-math.sin(az), math.cos(az), 0.0))
        sway = 0.26 if i % 2 == 0 else -0.26

        if is_zelkova:
            reach = 2.55 + (i % 3) * 0.32
            top_z = 6.7 + (i % 3) * 0.52
            p1 = (
                base_pt
                + dir_xy * (reach * 0.28)
                + ortho_xy * (sway * 0.4)
                + Vector((0.0, 0.0, (top_z - base_z) * 0.40))
            )
            p2 = (
                base_pt
                + dir_xy * (reach * 0.66)
                + ortho_xy * sway
                + Vector((0.0, 0.0, (top_z - base_z) * 0.78))
            )
            p3 = (
                base_pt
                + dir_xy * reach
                + ortho_xy * (sway * 0.5)
                + Vector((0.0, 0.0, top_z - base_z))
            )
            b_rad = [0.098, 0.066, 0.042, 0.020]
        else:
            reach = 2.85 + (i % 3) * 0.28
            top_z = 5.35 + (i % 3) * 0.44
            p1 = (
                base_pt
                + dir_xy * (reach * 0.34)
                + ortho_xy * (sway * 0.6)
                + Vector((0.0, 0.0, (top_z - base_z) * 0.50))
            )
            p2 = (
                base_pt
                + dir_xy * (reach * 0.74)
                + ortho_xy * (sway * 1.1)
                + Vector((0.0, 0.0, (top_z - base_z) * 0.90))
            )
            p3 = (
                base_pt
                + dir_xy * reach
                + ortho_xy * (sway * 0.7)
                + Vector((0.0, 0.0, (top_z - base_z) * 0.85))
            )
            b_rad = [0.092, 0.062, 0.038, 0.018]

        add_tapered_tube(bm_trunk, uv_trunk, [base_pt, p1, p2, p3], b_rad, sides=8, mat_idx=0)
        twig_tips.append((p2, (p2 - p1).normalized()))
        twig_tips.append((p3, (p3 - p2).normalized()))

        # 各主枝から 3 本の副枝・さらに小枝を分岐させて 360度ボリュームを作る
        for j in range(3):
            sub_start = p1.lerp(p2, 0.35 + j * 0.32)
            sub_az = az + (j - 1) * 0.58
            sub_xy = Vector((math.cos(sub_az), math.sin(sub_az), 0.0))
            sub_len = (1.35 + 0.22 * (j % 2)) if is_zelkova else (1.42 + 0.18 * (j % 2))
            sub_dz = (1.15 if is_zelkova else 0.68) + (j * 0.15)
            s1 = sub_start + sub_xy * (sub_len * 0.55) + Vector((0.0, 0.0, sub_dz * 0.62))
            s2 = sub_start + sub_xy * sub_len + Vector((0.0, 0.0, sub_dz))
            add_tapered_tube(
                bm_trunk, uv_trunk, [sub_start, s1, s2], [0.042, 0.026, 0.013], sides=6, mat_idx=0
            )
            twig_tips.append((s1, (s1 - sub_start).normalized()))
            twig_tips.append((s2, (s2 - s1).normalized()))

            # 副枝からさらに 2 本の先端小枝
            for k in (-1, 1):
                tw_az = sub_az + k * 0.45
                tw_dir = Vector(
                    (math.cos(tw_az), math.sin(tw_az), 0.48 if is_zelkova else 0.18)
                ).normalized()
                tw_end = s2 + tw_dir * (0.72 if is_zelkova else 0.68)
                add_tapered_tube(
                    bm_trunk, uv_trunk, [s2, tw_end], [0.014, 0.008], sides=5, mat_idx=0
                )
                twig_tips.append((tw_end, tw_dir))

    # 頂部クラウン軸（中央上部の抜けを防止）
    crown_top_z = 8.15 if is_zelkova else 6.75
    top_start = trunk_pts[-1]
    for c_idx in range(4):
        c_az = c_idx * (math.pi * 0.5) + 0.4
        c_mid = top_start + Vector(
            (math.cos(c_az) * 0.65, math.sin(c_az) * 0.65, (crown_top_z - top_start.z) * 0.55)
        )
        c_end = top_start + Vector(
            (math.cos(c_az) * 1.15, math.sin(c_az) * 1.15, crown_top_z - top_start.z)
        )
        add_tapered_tube(
            bm_trunk, uv_trunk, [top_start, c_mid, c_end], [0.072, 0.042, 0.016], sides=7, mat_idx=0
        )
        twig_tips.append((c_mid, (c_mid - top_start).normalized()))
        twig_tips.append((c_end, (c_end - c_mid).normalized()))

    trunk_mesh = bpy.data.meshes.new("Tree_Trunk")
    bm_trunk.to_mesh(trunk_mesh)
    bm_trunk.free()
    trunk_mesh.materials.append(bark_mat)
    trunk_obj = bpy.data.objects.new("Tree_Trunk", trunk_mesh)
    trunk_obj.parent = root
    bpy.context.scene.collection.objects.link(trunk_obj)

    # --- 2. 3D 葉・花弁クラスター樹冠 (Tree_Foliage) ---
    bm_foliage = bmesh.new()
    uv_foliage = bm_foliage.loops.layers.uv.new("UVMap")

    leaves_per_tip = 26 if is_zelkova else 28
    for tip_idx, (tip_pos, tip_dir) in enumerate(twig_tips):
        for l_idx in range(leaves_per_tip):
            h_ang = (tip_idx * 23 + l_idx) * golden_angle
            elev = -0.45 + ((l_idx % 6) / 5.0) * 1.35
            radial = Vector((math.cos(h_ang), math.sin(h_ang), elev)).normalized()
            radius_off = (0.08 + (l_idx % 5) * 0.14) * (1.0 if is_zelkova else 1.08)
            leaf_origin = tip_pos + radial * radius_off
            leaf_fwd = (radial * 0.72 + tip_dir * 0.28).normalized()
            leaf_len = (0.24 + (l_idx % 3) * 0.05) if is_zelkova else (0.22 + (l_idx % 3) * 0.05)
            leaf_wid = (0.16 + (l_idx % 2) * 0.04) if is_zelkova else (0.20 + (l_idx % 2) * 0.05)
            mat_slot = 0 if (tip_idx + l_idx) % 3 != 0 else 1
            add_leaf_card_3d(
                bm_foliage,
                uv_foliage,
                leaf_origin,
                leaf_fwd,
                Vector((0.0, 0.0, 1.0)),
                leaf_len,
                leaf_wid,
                arch=0.20 if is_zelkova else 0.15,
                mat_idx=mat_slot,
            )

    foliage_mesh = bpy.data.meshes.new("Tree_Foliage")
    bm_foliage.to_mesh(foliage_mesh)
    bm_foliage.free()
    foliage_mesh.materials.append(foliage_mat)
    foliage_mesh.materials.append(foliage_accent_mat)
    foliage_obj = bpy.data.objects.new("Tree_Foliage", foliage_mesh)
    foliage_obj.parent = root
    bpy.context.scene.collection.objects.link(foliage_obj)

    # --- 3. 植樹桝 (Tree_Guard) ---
    bm_guard = bmesh.new()
    build_tree_guard(bm_guard, curb_mat_idx=0, iron_mat_idx=1)
    guard_mesh = bpy.data.meshes.new("Tree_Guard")
    bm_guard.to_mesh(guard_mesh)
    bm_guard.free()
    guard_mesh.materials.append(curb_mat)
    guard_mesh.materials.append(iron_mat)
    guard_obj = bpy.data.objects.new("Tree_Guard", guard_mesh)
    guard_obj.parent = root
    bpy.context.scene.collection.objects.link(guard_obj)

    return export_glb(output_path, draco=True)


def build_urban_props(output_path: Path) -> int:
    """日本の都市街並みプロップ3種（電柱・自動販売機・エアコン室外機）を1つの Draco GLB に生成する。"""
    clean_scene()

    mats = {
        "concrete": create_pbr_material(
            "PoleConcrete", (0.58, 0.59, 0.57, 1.0), roughness=0.88, metallic=0.02
        ),
        "steel": create_pbr_material(
            "GalvanizedSteel", (0.26, 0.29, 0.33, 1.0), roughness=0.38, metallic=0.78
        ),
        "porcelain": create_pbr_material(
            "InsulatorPorcelain", (0.90, 0.92, 0.94, 1.0), roughness=0.16, metallic=0.05
        ),
        "transformer": create_pbr_material(
            "PoleTransformer", (0.34, 0.39, 0.44, 1.0), roughness=0.46, metallic=0.55
        ),
        "hazard_yellow": create_pbr_material(
            "PoleHazardYellow", (0.94, 0.78, 0.08, 1.0), roughness=0.38, metallic=0.05
        ),
        "hazard_black": create_pbr_material(
            "PoleHazardBlack", (0.08, 0.09, 0.10, 1.0), roughness=0.45, metallic=0.10
        ),
        "address_blue": create_pbr_material(
            "AddressPlateBlue", (0.08, 0.30, 0.62, 1.0), roughness=0.32, metallic=0.18
        ),
        "vm_body_white": create_pbr_material(
            "VendingWhite", (0.91, 0.92, 0.94, 1.0), roughness=0.28, metallic=0.22
        ),
        "vm_accent_red": create_pbr_material(
            "VendingRed", (0.78, 0.10, 0.14, 1.0), roughness=0.24, metallic=0.28
        ),
        "vm_dark": create_pbr_material(
            "VendingDark", (0.12, 0.13, 0.16, 1.0), roughness=0.44, metallic=0.35
        ),
        "vm_display": create_pbr_material(
            "VendingDisplayGlow",
            (0.96, 0.98, 1.0, 1.0),
            roughness=0.12,
            metallic=0.08,
            emission_color=(0.95, 0.97, 1.0, 1.0),
            emission_strength=1.8,
        ),
        "vm_bottle_green": create_pbr_material(
            "BottleGreen", (0.12, 0.52, 0.22, 1.0), roughness=0.20, metallic=0.05
        ),
        "vm_bottle_blue": create_pbr_material(
            "BottleBlue", (0.14, 0.48, 0.85, 1.0), roughness=0.20, metallic=0.05
        ),
        "vm_bottle_amber": create_pbr_material(
            "BottleAmber", (0.76, 0.42, 0.10, 1.0), roughness=0.22, metallic=0.05
        ),
        "ac_ivory": create_pbr_material(
            "AcIvory", (0.82, 0.81, 0.77, 1.0), roughness=0.48, metallic=0.26
        ),
        "ac_grille": create_pbr_material(
            "AcGrilleDark", (0.14, 0.15, 0.17, 1.0), roughness=0.52, metallic=0.45
        ),
    }

    root = bpy.data.objects.new("UrbanStreetPropsRoot", None)
    bpy.context.scene.collection.objects.link(root)

    # --- 1. 日本のコンクリート電柱 (Utility_Pole_Unit: 原点中心, 高さ 11.2m) ---
    bm_pole = bmesh.new()
    # 主柱（地面下 -0.3m 〜 +11.2m, 下径 0.17m → 上径 0.095m）
    add_cylinder_z(
        bm_pole, Vector((0.0, 0.0, 5.45)), 0.17, 0.095, 11.5, segments=16, mat_idx=0, smooth=True
    )
    # 頂部キャップ
    add_cylinder_z(
        bm_pole, Vector((0.0, 0.0, 11.24)), 0.10, 0.08, 0.10, segments=12, mat_idx=1, smooth=True
    )
    # 下部の黄黒反射巻きカバー（Z=0.5m〜1.8m）
    for band in range(6):
        bz = 0.62 + band * 0.20
        m_idx = 4 if band % 2 == 0 else 5
        add_cylinder_z(
            bm_pole,
            Vector((0.0, 0.0, bz)),
            0.168,
            0.166,
            0.19,
            segments=16,
            mat_idx=m_idx,
            smooth=True,
        )
    # 街区表示板（Z=2.65m）
    add_box(bm_pole, Vector((0.175, 0.0, 2.65)), Vector((0.03, 0.22, 0.62)), mat_idx=6)
    # 足場ステップボルト（Z=2.4m〜9.8m 交互配置）
    for step_i in range(16):
        sz = 2.4 + step_i * 0.46
        side_sign = 1.0 if step_i % 2 == 0 else -1.0
        add_box(
            bm_pole, Vector((0.0, side_sign * 0.20, sz)), Vector((0.025, 0.17, 0.025)), mat_idx=1
        )
    # 2段鋼製腕金（クロスアーム: 高圧 Z=10.45m / 低圧 Z=8.95m）＋V字斜めブレース＋磁器碍子
    uv_pole = bm_pole.loops.layers.uv.new("UVMap")
    for arm_z, arm_span in ((10.45, 2.20), (8.95, 1.75)):
        add_box(bm_pole, Vector((0.0, 0.15, arm_z)), Vector((arm_span, 0.08, 0.08)), mat_idx=1)
        # 取り付けバンド
        add_cylinder_z(
            bm_pole, Vector((0.0, 0.0, arm_z)), 0.125, 0.125, 0.12, segments=12, mat_idx=1
        )
        # 左右 V 字支持ブレース（腕金下端 → 主柱下 0.55m）
        for side_s in (-1.0, 1.0):
            add_tapered_tube(
                bm_pole,
                uv_pole,
                [
                    Vector((0.0, 0.12, arm_z - 0.55)),
                    Vector((side_s * arm_span * 0.36, 0.15, arm_z - 0.03)),
                ],
                [0.018, 0.018],
                sides=6,
                ridge_amp=0.0,
                mat_idx=1,
            )
        # 腕金上の碍子 3基
        for ins_x in (-arm_span * 0.42, 0.0, arm_span * 0.42):
            add_cylinder_z(
                bm_pole,
                Vector((ins_x, 0.15, arm_z + 0.11)),
                0.048,
                0.036,
                0.16,
                segments=10,
                mat_idx=2,
            )
            add_cylinder_z(
                bm_pole,
                Vector((ins_x, 0.15, arm_z + 0.08)),
                0.068,
                0.068,
                0.028,
                segments=10,
                mat_idx=2,
            )
    # 柱上変圧器（トランスバケツ: Z=7.65m, 放熱フィン＆高圧リード線付き）
    add_cylinder_z(bm_pole, Vector((0.0, -0.44, 7.65)), 0.24, 0.24, 0.88, segments=16, mat_idx=3)
    add_cylinder_z(bm_pole, Vector((0.0, -0.44, 8.11)), 0.26, 0.25, 0.06, segments=16, mat_idx=1)
    for fin_ang in (-0.8, -0.3, 0.3, 0.8):
        fx = math.sin(fin_ang) * 0.26
        fy = -0.44 - math.cos(fin_ang) * 0.26
        add_box(bm_pole, Vector((fx, fy, 7.65)), Vector((0.03, 0.06, 0.68)), mat_idx=1)
    add_box(bm_pole, Vector((0.0, -0.22, 7.82)), Vector((0.12, 0.24, 0.08)), mat_idx=1)
    add_box(bm_pole, Vector((0.0, -0.22, 7.45)), Vector((0.12, 0.24, 0.08)), mat_idx=1)
    # 変圧器上部ブッシング碍子 2本＋高圧リード線
    for lead_x in (-0.09, 0.09):
        add_cylinder_z(
            bm_pole, Vector((lead_x, -0.44, 8.22)), 0.03, 0.025, 0.18, segments=8, mat_idx=2
        )
        add_tapered_tube(
            bm_pole,
            uv_pole,
            [
                Vector((lead_x, -0.44, 8.31)),
                Vector((lead_x * 2.5, -0.20, 8.70)),
                Vector((lead_x * 5.0, 0.15, 8.98)),
            ],
            [0.010, 0.010, 0.010],
            sides=6,
            ridge_amp=0.0,
            mat_idx=5,
        )

    pole_mesh = bpy.data.meshes.new("Utility_Pole_Unit")
    bm_pole.to_mesh(pole_mesh)
    bm_pole.free()
    for m_key in (
        "concrete",
        "steel",
        "porcelain",
        "transformer",
        "hazard_yellow",
        "hazard_black",
        "address_blue",
    ):
        pole_mesh.materials.append(mats[m_key])
    pole_obj = bpy.data.objects.new("Utility_Pole_Unit", pole_mesh)
    pole_obj.parent = root
    bpy.context.scene.collection.objects.link(pole_obj)

    # --- 2. 日本の自動販売機 (Vending_Machine_Unit: 原点中心, 前面=+Y, 高さ 1.83m) ---
    bm_vm = bmesh.new()
    # 防振脚ベース (Z=0..0.06)
    add_box(bm_vm, Vector((0.0, 0.0, 0.03)), Vector((1.10, 0.66, 0.06)), mat_idx=2)
    # 本体メイン筐体 (W=1.16, D=0.72, H=1.77, Z=0.06..1.83)
    add_box(bm_vm, Vector((0.0, 0.0, 0.945)), Vector((1.16, 0.72, 1.77)), mat_idx=0)
    # 側面＆上部ブランドアクセント帯（赤）
    add_box(bm_vm, Vector((0.0, 0.355, 1.72)), Vector((1.17, 0.03, 0.20)), mat_idx=1)
    add_box(bm_vm, Vector((-0.585, 0.0, 0.945)), Vector((0.02, 0.70, 1.74)), mat_idx=1)
    add_box(bm_vm, Vector((0.585, 0.0, 0.945)), Vector((0.02, 0.70, 1.74)), mat_idx=1)
    # 上部発光ディスプレイバックボード (Z=0.86..1.60)
    add_box(bm_vm, Vector((0.0, 0.352, 1.23)), Vector((1.02, 0.025, 0.72)), mat_idx=3)
    # ディスプレイ枠（ダークフレーム）
    add_box(bm_vm, Vector((0.0, 0.365, 1.60)), Vector((1.06, 0.03, 0.03)), mat_idx=2)
    add_box(bm_vm, Vector((0.0, 0.365, 0.86)), Vector((1.06, 0.03, 0.03)), mat_idx=2)
    add_box(bm_vm, Vector((-0.52, 0.365, 1.23)), Vector((0.03, 0.03, 0.74)), mat_idx=2)
    add_box(bm_vm, Vector((0.52, 0.365, 1.23)), Vector((0.03, 0.03, 0.74)), mat_idx=2)
    # 3段の立体飲料ボトル列（8列 × 3段 = 24本＋ボトルキャップ＋青/赤選択ボタン帯）
    bottle_mats = (4, 5, 6, 1)
    for shelf in range(3):
        sz = 0.99 + shelf * 0.23
        add_box(bm_vm, Vector((0.0, 0.368, sz - 0.072)), Vector((1.00, 0.05, 0.016)), mat_idx=2)
        # つめた〜い（青）/ あったか〜い（赤）ボタン帯
        band_mat = 5 if shelf >= 1 else 1
        add_box(
            bm_vm, Vector((0.0, 0.376, sz - 0.092)), Vector((0.98, 0.016, 0.024)), mat_idx=band_mat
        )
        for col in range(8):
            bx = -0.42 + col * 0.12
            bm_idx = bottle_mats[(shelf * 3 + col) % len(bottle_mats)]
            add_cylinder_z(
                bm_vm, Vector((bx, 0.368, sz)), 0.027, 0.021, 0.12, segments=8, mat_idx=bm_idx
            )
            # ボトルキャップ
            add_cylinder_z(
                bm_vm, Vector((bx, 0.368, sz + 0.070)), 0.013, 0.013, 0.020, segments=8, mat_idx=0
            )
            # 押下ボタン
            add_box(
                bm_vm, Vector((bx, 0.384, sz - 0.092)), Vector((0.048, 0.010, 0.016)), mat_idx=3
            )
    # 取り出し口リセス＆下部コントロール部（コイン投入口・紙幣口・電子マネーリーダー）
    add_box(bm_vm, Vector((-0.08, 0.362, 0.34)), Vector((0.76, 0.04, 0.28)), mat_idx=2)
    add_box(bm_vm, Vector((0.40, 0.365, 0.66)), Vector((0.20, 0.03, 0.32)), mat_idx=2)
    add_box(bm_vm, Vector((0.40, 0.382, 0.74)), Vector((0.12, 0.010, 0.06)), mat_idx=3)
    add_box(bm_vm, Vector((0.40, 0.382, 0.62)), Vector((0.10, 0.012, 0.025)), mat_idx=0)

    vm_mesh = bpy.data.meshes.new("Vending_Machine_Unit")
    bm_vm.to_mesh(vm_mesh)
    bm_vm.free()
    for m_key in (
        "vm_body_white",
        "vm_accent_red",
        "vm_dark",
        "vm_display",
        "vm_bottle_green",
        "vm_bottle_blue",
        "vm_bottle_amber",
    ):
        vm_mesh.materials.append(mats[m_key])
    vm_obj = bpy.data.objects.new("Vending_Machine_Unit", vm_mesh)
    vm_obj.parent = root
    bpy.context.scene.collection.objects.link(vm_obj)

    # --- 3. 業務用エアコン室外機 (Ac_Outdoor_Unit: 原点中心, 前面=+Y, 高さ 0.84m) ---
    bm_ac = bmesh.new()
    # コンクリート防振ブロック 2基 (Z=0..0.09)
    add_box(bm_ac, Vector((-0.30, 0.0, 0.045)), Vector((0.12, 0.36, 0.09)), mat_idx=2)
    add_box(bm_ac, Vector((0.30, 0.0, 0.045)), Vector((0.12, 0.36, 0.09)), mat_idx=2)
    # 筐体本体 (W=0.88, D=0.34, H=0.75, Z=0.09..0.84)
    add_box(bm_ac, Vector((0.0, 0.0, 0.465)), Vector((0.88, 0.34, 0.75)), mat_idx=0)
    # 前面円形ファンガード開口 (左寄り X=-0.12, Z=0.47, Y=+0.17)
    fan_mat = Matrix.Translation(Vector((-0.12, 0.175, 0.47))) @ Matrix.Rotation(
        math.pi * 0.5, 4, "X"
    )
    res_fan = bmesh.ops.create_cone(
        bm_ac,
        cap_ends=True,
        cap_tris=False,
        segments=18,
        radius1=0.24,
        radius2=0.24,
        depth=0.03,
        matrix=fan_mat,
    )
    fset = set(res_fan["verts"])
    for f in bm_ac.faces:
        if all(v in fset for v in f.verts):
            f.material_index = 1
            f.smooth = True
    # 保護グリル横バー 6本
    for g_i in range(6):
        gz = 0.28 + g_i * 0.076
        add_box(bm_ac, Vector((-0.12, 0.192, gz)), Vector((0.46, 0.014, 0.014)), mat_idx=0)
    # 側面配管保護カバー＋天板オーバーハング蓋＋背面アルミ熱交換器フィン帯
    add_box(bm_ac, Vector((0.465, -0.02, 0.36)), Vector((0.07, 0.14, 0.34)), mat_idx=1)
    add_box(bm_ac, Vector((0.0, 0.0, 0.848)), Vector((0.90, 0.36, 0.025)), mat_idx=0)
    add_box(bm_ac, Vector((0.0, -0.172, 0.46)), Vector((0.76, 0.016, 0.56)), mat_idx=1)

    ac_mesh = bpy.data.meshes.new("Ac_Outdoor_Unit")
    bm_ac.to_mesh(ac_mesh)
    bm_ac.free()
    for m_key in ("ac_ivory", "ac_grille", "concrete"):
        ac_mesh.materials.append(mats[m_key])
    ac_obj = bpy.data.objects.new("Ac_Outdoor_Unit", ac_mesh)
    ac_obj.parent = root
    bpy.context.scene.collection.objects.link(ac_obj)

    return export_glb(output_path, draco=True)


def render_360_review_sheet(
    glb_path: Path,
    review_dir: Path,
    stem: str,
    *,
    target_z: float,
    dist: float,
    is_props: bool = False,
) -> list[Path]:
    """出力した GLB を再インポートし、360度マルチアングル PNG をレンダリングする。"""
    clean_scene()
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    # 3点ライティング＋地面プレーン
    bpy.ops.mesh.primitive_plane_add(size=30.0, location=(0.0, 0.0, 0.0))
    ground = bpy.context.active_object
    g_mat = create_pbr_material("ReviewGround", (0.28, 0.30, 0.33, 1.0), roughness=0.92)
    ground.data.materials.append(g_mat)

    if is_props:
        # 3プロップを横に並べて一括 360度確認しやすくする
        for name, x_off in (
            ("Utility_Pole_Unit", -2.2),
            ("Vending_Machine_Unit", 0.0),
            ("Ac_Outdoor_Unit", 1.8),
        ):
            obj = bpy.data.objects.get(name)
            if obj is not None:
                obj.location.x = x_off

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.2
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sun_obj.rotation_euler = (math.radians(48), math.radians(18), math.radians(32))
    bpy.context.scene.collection.objects.link(sun_obj)

    fill_data = bpy.data.lights.new("Fill", type="AREA")
    fill_data.energy = 280.0
    fill_data.size = 6.0
    fill_obj = bpy.data.objects.new("Fill", fill_data)
    fill_obj.location = (-dist * 0.9, -dist * 0.7, target_z + 4.0)
    bpy.context.scene.collection.objects.link(fill_obj)

    world = bpy.context.scene.world
    if world is None:
        world = bpy.data.worlds.new("ReviewWorld")
        bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg is not None:
        bg.inputs[0].default_value = (0.58, 0.72, 0.92, 1.0)
        bg.inputs[1].default_value = 0.85

    scene = bpy.context.scene
    # Blender 5.0 では BLENDER_EEVEE、4.x では BLENDER_EEVEE_NEXT
    engine_items = {item.identifier for item in scene.render.bl_rna.properties["engine"].enum_items}
    if "BLENDER_EEVEE_NEXT" in engine_items:
        scene.render.engine = "BLENDER_EEVEE_NEXT"
    elif "BLENDER_EEVEE" in engine_items:
        scene.render.engine = "BLENDER_EEVEE"
    else:
        scene.render.engine = "CYCLES"

    scene.render.resolution_x = 960
    scene.render.resolution_y = 640
    scene.render.image_settings.file_format = "PNG"
    if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
        scene.eevee.taa_render_samples = 16

    cam_data = bpy.data.cameras.new("ReviewCam")
    cam_obj = bpy.data.objects.new("ReviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    angles = [
        ("front", (0.0, dist, target_z + 0.6), (0.0, 0.0, target_z), 38.0),
        ("back", (0.0, -dist, target_z + 0.6), (0.0, 0.0, target_z), 38.0),
        ("left", (-dist, 0.0, target_z + 0.6), (0.0, 0.0, target_z), 38.0),
        ("right", (dist, 0.0, target_z + 0.6), (0.0, 0.0, target_z), 38.0),
        ("diag_ne", (dist * 0.72, dist * 0.72, target_z + 1.8), (0.0, 0.0, target_z), 38.0),
        ("diag_sw", (-dist * 0.72, -dist * 0.72, target_z + 1.8), (0.0, 0.0, target_z), 38.0),
        ("top", (0.2, dist * 0.45, target_z + dist * 1.15), (0.0, 0.0, target_z), 35.0),
    ]
    if is_props:
        angles.append(("closeup_vm", (0.4, 2.35, 1.1), (0.0, 0.0, 1.0), 42.0))
        angles.append(("closeup_pole_top", (-2.2, 4.2, 9.2), (-2.2, 0.0, 9.0), 40.0))

    review_dir.mkdir(parents=True, exist_ok=True)
    out_paths: list[Path] = []
    for label, pos, tgt, lens in angles:
        cam_data.lens = lens
        cam_obj.location = Vector(pos)
        cam_obj.rotation_euler = (Vector(tgt) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
        out_file = review_dir / f"{stem}_{label}.png"
        scene.render.filepath = str(out_file)
        bpy.ops.render.render(write_still=True)
        out_paths.append(out_file)
    return out_paths


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Generate multi-species Tokyo trees & urban street props GLBs."
    )
    parser.add_argument(
        "--render-review", action="store_true", help="Render 360-degree review PNGs."
    )
    parser.add_argument(
        "--review-dir", type=str, default="", help="Output directory for 360-degree review PNGs."
    )
    args = parser.parse_args()

    repo_root = resolve_repo_root(__file__)
    models_dir = repo_root / "apps" / "web" / "public" / "models"

    zelkova_glb = models_dir / "street_tree_zelkova.glb"
    sakura_glb = models_dir / "street_tree_sakura.glb"
    props_glb = models_dir / "urban_street_props.glb"

    z_bytes = build_species_tree("zelkova", zelkova_glb)
    s_bytes = build_species_tree("sakura", sakura_glb)
    p_bytes = build_urban_props(props_glb)

    print(f"Exported {zelkova_glb.name}: {z_bytes / 1024:.1f} KB")
    print(f"Exported {sakura_glb.name}: {s_bytes / 1024:.1f} KB")
    print(f"Exported {props_glb.name}: {p_bytes / 1024:.1f} KB")

    if args.render_review:
        out_dir = (
            Path(args.review_dir)
            if args.review_dir
            else (repo_root / ".cache" / "blender_review_urban")
        )
        render_360_review_sheet(zelkova_glb, out_dir, "zelkova", target_z=4.2, dist=16.5)
        render_360_review_sheet(sakura_glb, out_dir, "sakura", target_z=3.6, dist=15.0)
        render_360_review_sheet(props_glb, out_dir, "props", target_z=5.2, dist=18.5, is_props=True)
        print(f"Rendered 360-degree review PNGs into {out_dir}")


if __name__ == "__main__":
    main()
