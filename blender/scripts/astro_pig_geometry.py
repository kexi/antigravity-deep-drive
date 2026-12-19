"""宇宙飛行士ブタさんキャラクターの 3D ジオメトリ構築モジュール。

元イラスト（参照画像）のプロポーション・表情・各パーツ比率へ徹底準拠しつつ、
全 360° どの角度からも破綻のない商業デザイナーズトイ級の立体造形を構築する。
座標系: Blender 標準（+Z 上、正面 -Y、正面視で左 -X / 右 +X、1 Unit = 1.0 m）。
接地: 両足の蹄底面が厳密に Z = 0.000 に接地する。
"""

from __future__ import annotations

import math
from typing import Any

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector

# ---------------------------------------------------------------------------
# Shared Character Constants (Reference-Calibrated Ratios)
# ---------------------------------------------------------------------------

HELMET_CENTER = Vector((0.0, 0.0, 0.752))
HELMET_BOTTOM_Z = 0.502
HEAD_CENTER = Vector((0.0, 0.024, 0.712))
HEAD_SCALE = (0.268, 0.226, 0.216)
CHEEK_BLUSH_LOCAL_OFFSETS = ((0.132, -0.188, -0.022), (-0.132, -0.188, -0.022))

# ---------------------------------------------------------------------------
# Scene & Mesh Utilities
# ---------------------------------------------------------------------------


def link_object(
    obj: bpy.types.Object,
    collection: bpy.types.Collection,
    parent: bpy.types.Object | None = None,
) -> bpy.types.Object:
    """オブジェクトをコレクションに登録し、必要なら親子付けする。"""
    for existing_col in list(obj.users_collection):
        existing_col.objects.unlink(obj)
    collection.objects.link(obj)
    if parent is not None:
        obj.parent = parent
    return obj


def set_smooth(mesh: bpy.types.Mesh) -> None:
    """メッシュの全ポリゴンをスムースシェーディングに設定する。"""
    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    mesh.update()


def add_subsurf(
    obj: bpy.types.Object,
    levels: int = 2,
    render_levels: int = 2,
) -> bpy.types.SubsurfModifier:
    """オブジェクトに Subdivision Surface モディファイアを追加する。"""
    mod = obj.modifiers.new(name="Subsurf", type="SUBSURF")
    mod.levels = levels
    mod.render_levels = render_levels
    return mod


def build_lathe_object(
    name: str,
    profile: list[tuple[float, float, float]],
    *,
    segments: int = 48,
    superellipse_p: float = 2.0,
    cap_bottom: bool = True,
    cap_top: bool = True,
    material: bpy.types.Material | None = None,
    collection: bpy.types.Collection,
    parent: bpy.types.Object | None = None,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> bpy.types.Object:
    """楕円またはスーパー楕円断面プロファイル `[(z, rx, ry), ...]` から回転体メッシュを構築する。"""
    bm = bmesh.new()
    rings: list[list[bmesh.types.BMVert]] = []

    for z, rx, ry in profile:
        ring: list[bmesh.types.BMVert] = []
        for i in range(segments):
            angle = (2.0 * math.pi * i) / segments
            ca = math.cos(angle)
            sa = math.sin(angle)
            if superellipse_p != 2.0:
                denom = (abs(ca) ** superellipse_p + abs(sa) ** superellipse_p) ** (
                    1.0 / superellipse_p
                )
                se_scale = 1.0 / max(denom, 1e-6)
                ca *= se_scale
                sa *= se_scale
            ring.append(bm.verts.new((rx * ca, ry * sa, z)))
        rings.append(ring)

    for r_idx in range(len(rings) - 1):
        r0 = rings[r_idx]
        r1 = rings[r_idx + 1]
        for i in range(segments):
            j = (i + 1) % segments
            bm.faces.new((r0[i], r0[j], r1[j], r1[i]))

    has_rings = len(rings) > 0
    if cap_bottom and has_rings:
        z_bot = profile[0][0]
        pole_bot = bm.verts.new((0.0, 0.0, z_bot - 0.002))
        r0 = rings[0]
        for i in range(segments):
            j = (i + 1) % segments
            bm.faces.new((pole_bot, r0[j], r0[i]))

    if cap_top and has_rings:
        z_top = profile[-1][0]
        pole_top = bm.verts.new((0.0, 0.0, z_top + 0.002))
        rt = rings[-1]
        for i in range(segments):
            j = (i + 1) % segments
            bm.faces.new((pole_top, rt[i], rt[j]))

    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    set_smooth(mesh)

    obj = bpy.data.objects.new(name, mesh)
    obj.location = Vector(location)
    if material is not None:
        obj.data.materials.append(material)
    return link_object(obj, collection, parent)


def build_curve_tube(
    name: str,
    points: list[tuple[float, float, float, float]],
    *,
    bevel_depth: float = 0.015,
    bevel_resolution: int = 8,
    resolution_u: int = 24,
    cyclic: bool = False,
    fill_caps: bool = True,
    material: bpy.types.Material | None = None,
    collection: bpy.types.Collection,
    parent: bpy.types.Object | None = None,
) -> bpy.types.Object:
    """制御点 `[(x, y, z, radius_scale), ...]` から滑らかな NURBS チューブを作成する。"""
    curve_data = bpy.data.curves.new(name=name, type="CURVE")
    curve_data.dimensions = "3D"
    curve_data.resolution_u = resolution_u
    curve_data.bevel_depth = bevel_depth
    curve_data.bevel_resolution = bevel_resolution
    curve_data.use_fill_caps = fill_caps

    spline = curve_data.splines.new(type="NURBS")
    spline.points.add(len(points) - 1)
    for idx, (x, y, z, radius) in enumerate(points):
        spline.points[idx].co = (x, y, z, 1.0)
        spline.points[idx].radius = radius
    spline.use_cyclic_u = cyclic
    spline.use_endpoint_u = not cyclic
    spline.order_u = min(4, len(points))

    obj = bpy.data.objects.new(name, curve_data)
    if material is not None:
        obj.data.materials.append(material)
    return link_object(obj, collection, parent)


# ---------------------------------------------------------------------------
# Helmet Surface Mapping & Clean Cube-Sphere Superellipse Topology
# ---------------------------------------------------------------------------


def cube_to_unit_sphere(x: float, y: float, z: float) -> Vector:
    """単位立方体表面の点を歪みの少ない単位球面座標へ写像する。"""
    x2, y2, z2 = x * x, y * y, z * z
    sx = x * math.sqrt(max(0.0, 1.0 - 0.5 * y2 - 0.5 * z2 + (y2 * z2) / 3.0))
    sy = y * math.sqrt(max(0.0, 1.0 - 0.5 * z2 - 0.5 * x2 + (z2 * x2) / 3.0))
    sz = z * math.sqrt(max(0.0, 1.0 - 0.5 * x2 - 0.5 * y2 + (x2 * y2) / 3.0))
    return Vector((sx, sy, sz)).normalized()


def helmet_surface_point(direction: Vector, radial_offset: float = 0.0) -> Vector:
    """単位方向ベクトルから、元イラスト準拠の横広ふっくら丸ドーム（W/H ≈ 1.24）座標を計算する。

    Why not 下半球を浅い球面にして底面を平らに丸め込まないか:
    浅い球面はネック接続部の上で水平の皿状にすぼまって二重段差を生むため、下半球に十分な
    深さ (rz_bot=0.392) を持たせつつ Z=HELMET_BOTTOM_Z でクリーンに切り、太めの 1 段ネックカフへ繋ぐ。
    """
    d = direction.normalized()
    sz = d.z

    cheek_bulge = 1.0 + 0.028 * math.exp(-(((sz + 0.14) / 0.52) ** 2))
    bottom_taper = 1.0 - 0.020 * (max(0.0, -sz - 0.35) ** 1.2)

    rx = 0.346 * cheek_bulge * bottom_taper + radial_offset
    ry = 0.312 * cheek_bulge * bottom_taper + radial_offset
    is_upper_hemisphere = sz >= 0.0
    rz = (0.278 if is_upper_hemisphere else 0.392) + radial_offset

    p = 2.26
    denom = (abs(d.x) ** p + abs(d.y) ** p + abs(d.z) ** p) ** (1.0 / p)
    scale = 1.0 / max(denom, 1e-6)

    px = d.x * scale * rx
    py = d.y * scale * ry
    pz = d.z * scale * rz
    return HELMET_CENTER + Vector((px, py, pz))


def sample_helmet_contour_radii(target_z: float) -> tuple[float, float]:
    """指定高さ `target_z` におけるヘルメット外殻の X / Y 半径を二分探索で精密取得する。"""

    def solve_axis(axis_xy: tuple[float, float]) -> float:
        lo, hi = -0.995, 0.0
        for _ in range(36):
            mid = 0.5 * (lo + hi)
            horiz = math.sqrt(max(0.0, 1.0 - mid * mid))
            pt = helmet_surface_point(Vector((axis_xy[0] * horiz, axis_xy[1] * horiz, mid)))
            is_below_target = pt.z < target_z
            if is_below_target:
                lo = mid
            else:
                hi = mid
        mid = 0.5 * (lo + hi)
        horiz = math.sqrt(max(0.0, 1.0 - mid * mid))
        pt = helmet_surface_point(Vector((axis_xy[0] * horiz, axis_xy[1] * horiz, mid)))
        return math.hypot(pt.x, pt.y)

    return (solve_axis((1.0, 0.0)), solve_axis((0.0, -1.0)))


def warp_front_uv_for_visor(
    u: float,
    v: float,
    r_cut: float,
) -> tuple[float, float]:
    """前面キューブ座標 (u, v) を、額厚め・顎薄め（~3:1）の横長丸角台形スクワークルへ変形する。

    Why not 外周補間の終点を (u, v) にせず (u / r_inf, v / r_inf) のキューブ外縁へ射影するか:
    target_u が隣接リングの r_inf を超えても、境界値からキューブ外縁 (±1.0) へ厳密に単調補間する
    ことで角クワッドの折れ返りや Solidify スパイクを数学的に完全防止するため。
    """
    r_inf = max(abs(u), abs(v))
    if r_inf < 1e-8:
        return (0.0, -0.052)

    angle = math.atan2(v, u)
    ca = math.cos(angle)
    sa = math.sin(angle)
    # 指数 7.2 + 強めの台形テーパーで Subsurf 後も楕円化せず元画像通りの角丸台形ウィンドウを保つ
    exp_n = 7.2
    sq_scale = 1.0 / ((abs(ca) ** exp_n + abs(sa) ** exp_n) ** (1.0 / exp_n))
    sq_u = ca * sq_scale
    sq_v = sa * sq_scale

    # 元イラスト準拠: 上辺フラット・下に向かって緩やかに広がる可愛い角丸台形 (top/bot ≈ 0.89)
    trapezoid_x = 1.0 - 0.105 * sq_v
    target_u = sq_u * 0.850 * trapezoid_x
    target_v = sq_v * 0.720 - 0.025

    is_inside_visor = r_inf <= r_cut
    if is_inside_visor:
        frac = r_inf / r_cut
        return (target_u * frac, target_v * frac - 0.025 * (1.0 - frac))

    s = (r_inf - r_cut) / (1.0 - r_cut)
    border_u = u / r_inf
    border_v = v / r_inf
    outer_u = target_u * (1.0 - s) + border_u * s
    outer_v = target_v * (1.0 - s) + border_v * s
    return (outer_u, outer_v)


def build_helmet_shell_and_visor(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> tuple[bpy.types.Object, bpy.types.Object, bpy.types.Object]:
    """Cube-Sphere トポロジーにより、歪み・二重段差ゼロのヘルメット本体・極細ガスケット・バイザーガラスを生成する。"""
    # grid_n=24 によりバイザー四隅の丸角台形カーブを Subsurf 後もくっきり保持する
    grid_n = 24
    cut_lo = 4
    cut_hi = grid_n - cut_lo  # 20
    r_cut = (cut_hi - cut_lo) / grid_n  # 0.6667

    bm = bmesh.new()
    vert_cache: dict[tuple[int, int, int], bmesh.types.BMVert] = {}

    def _project_helmet_to_z(direction: Vector, target_z: float) -> Vector:
        """水平方位を保ったままヘルメット外表面上の指定高さ `target_z` へ厳密射影する。"""
        horiz_len = math.hypot(direction.x, direction.y)
        if horiz_len <= 1e-6:
            return helmet_surface_point(direction, radial_offset=0.0)
        hx = direction.x / horiz_len
        hy = direction.y / horiz_len
        lo, hi = -0.95, 0.20
        for _ in range(28):
            mid = 0.5 * (lo + hi)
            hr = math.sqrt(max(0.0, 1.0 - mid * mid))
            cand = helmet_surface_point(Vector((hx * hr, hy * hr, mid)))
            if cand.z < target_z:
                lo = mid
            else:
                hi = mid
        mid = 0.5 * (lo + hi)
        hr = math.sqrt(max(0.0, 1.0 - mid * mid))
        return helmet_surface_point(Vector((hx * hr, hy * hr, mid)))

    def _raw_cube_pos(ix: int, iy: int, iz: int) -> tuple[Vector, Vector]:
        x = (2.0 * ix / grid_n) - 1.0
        y = (2.0 * iy / grid_n) - 1.0
        z = (2.0 * iz / grid_n) - 1.0

        is_front_interior = iy == 0 and 0 < ix < grid_n and 0 < iz < grid_n
        if is_front_interior:
            x, z = warp_front_uv_for_visor(x, z, r_cut)

        direction = cube_to_unit_sphere(x, y, z)
        return direction, helmet_surface_point(direction, radial_offset=0.0)

    def get_cube_vert(ix: int, iy: int, iz: int) -> bmesh.types.BMVert:
        key = (ix, iy, iz)
        if key in vert_cache:
            return vert_cache[key]

        direction, pos = _raw_cube_pos(ix, iy, iz)
        # 下部 3 リング (iz = 0, 1, 2) を iz=3 から HELMET_BOTTOM_Z へ厳密単調に等間隔整列し、
        # 反転折れ込みと Solidify 内壁 (Mat_Helmet_Inner) の飛び出しを数学的に完全根絶する
        is_lower_skirt = iz < cut_lo
        if is_lower_skirt:
            _, ref_pos = _raw_cube_pos(ix, iy, cut_lo)
            frac = iz / cut_lo
            target_z = HELMET_BOTTOM_Z + frac * (ref_pos.z - HELMET_BOTTOM_Z)
            pos = _project_helmet_to_z(direction, target_z)

        vert = bm.verts.new(pos)
        vert_cache[key] = vert
        return vert

    def add_quad(
        p0: tuple[int, int, int],
        p1: tuple[int, int, int],
        p2: tuple[int, int, int],
        p3: tuple[int, int, int],
    ) -> None:
        v0 = get_cube_vert(*p0)
        v1 = get_cube_vert(*p1)
        v2 = get_cube_vert(*p2)
        v3 = get_cube_vert(*p3)
        bm.faces.new((v0, v1, v2, v3))

    for a in range(grid_n):
        for b in range(grid_n):
            is_visor_cell = cut_lo <= a < cut_hi and cut_lo <= b < cut_hi
            if not is_visor_cell:
                add_quad((a, 0, b), (a + 1, 0, b), (a + 1, 0, b + 1), (a, 0, b + 1))

            add_quad(
                (a + 1, grid_n, b),
                (a, grid_n, b),
                (a, grid_n, b + 1),
                (a + 1, grid_n, b + 1),
            )
            add_quad((0, a + 1, b), (0, a, b), (0, a, b + 1), (0, a + 1, b + 1))
            add_quad(
                (grid_n, a, b),
                (grid_n, a + 1, b),
                (grid_n, a + 1, b + 1),
                (grid_n, a, b + 1),
            )
            add_quad(
                (a, b, grid_n),
                (a + 1, b, grid_n),
                (a + 1, b + 1, grid_n),
                (a, b + 1, grid_n),
            )

    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))

    # バイザー開口エッジを内側へ 2 段ソフトに巻き込み、ふっくら滑らかなベベル縁を作る
    visor_rim_verts: list[bmesh.types.BMVert] = []
    for (ix, iy, iz), vert in vert_cache.items():
        is_on_visor_edge = iy == 0 and (
            (ix in (cut_lo, cut_hi) and cut_lo <= iz <= cut_hi)
            or (iz in (cut_lo, cut_hi) and cut_lo <= ix <= cut_hi)
        )
        if is_on_visor_edge:
            visor_rim_verts.append(vert)

    visor_rim_edges = [
        e for e in bm.edges if e.is_boundary and all(v in visor_rim_verts for v in e.verts)
    ]

    extrude1 = bmesh.ops.extrude_edge_only(bm, edges=visor_rim_edges)
    verts1 = [elem for elem in extrude1["geom"] if isinstance(elem, bmesh.types.BMVert)]
    edges1 = [elem for elem in extrude1["geom"] if isinstance(elem, bmesh.types.BMEdge)]
    for v in verts1:
        offset_dir = (HELMET_CENTER - v.co).normalized()
        v.co += offset_dir * 0.0055 + Vector((0.0, 0.0055, 0.0))

    extrude2 = bmesh.ops.extrude_edge_only(bm, edges=edges1)
    verts2 = [elem for elem in extrude2["geom"] if isinstance(elem, bmesh.types.BMVert)]
    for v in verts2:
        offset_dir = (HELMET_CENTER - v.co).normalized()
        v.co += offset_dir * 0.0110 + Vector((0.0, 0.0110, 0.0))

    # 底面エッジ (iz == 0) を柔らかい 1 段ベベルでネックカフ上部へ丸く丸め込む
    bottom_rim_verts = [vert for (_, _, iz), vert in vert_cache.items() if iz == 0]
    bottom_rim_edges = [
        e for e in bm.edges if e.is_boundary and all(v in bottom_rim_verts for v in e.verts)
    ]
    bot_ext = bmesh.ops.extrude_edge_only(bm, edges=bottom_rim_edges)
    bot_verts = [elem for elem in bot_ext["geom"] if isinstance(elem, bmesh.types.BMVert)]
    for v in bot_verts:
        v.co.x *= 0.950
        v.co.y *= 0.950
        v.co.z -= 0.0035

    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))

    shell_mesh = bpy.data.meshes.new("Helmet_Shell")
    bm.to_mesh(shell_mesh)
    bm.free()
    set_smooth(shell_mesh)

    shell_obj = bpy.data.objects.new("Helmet_Shell", shell_mesh)
    shell_obj.data.materials.append(mats["helmet_cream"])
    shell_obj.data.materials.append(mats["helmet_inner"])
    link_object(shell_obj, collection, parent)

    solidify = shell_obj.modifiers.new(name="Solidify", type="SOLIDIFY")
    solidify.thickness = 0.018
    solidify.offset = -1.0
    solidify.use_even_offset = False
    solidify.material_offset = 1
    solidify.material_offset_rim = 0
    add_subsurf(shell_obj, levels=2, render_levels=2)

    # 繊細で上品な極細ダークガスケット（内縁奥にすっきり収める）
    ring_coords: list[tuple[int, int]] = []
    for ix in range(cut_lo, cut_hi):
        ring_coords.append((ix, cut_hi))
    for iz in range(cut_hi, cut_lo, -1):
        ring_coords.append((cut_hi, iz))
    for ix in range(cut_hi, cut_lo, -1):
        ring_coords.append((ix, cut_lo))
    for iz in range(cut_lo, cut_hi):
        ring_coords.append((cut_lo, iz))

    gasket_pts: list[tuple[float, float, float, float]] = []
    for ix, iz in ring_coords:
        u = (2.0 * ix / grid_n) - 1.0
        v = (2.0 * iz / grid_n) - 1.0
        wu, wv = warp_front_uv_for_visor(u, v, r_cut)
        direction = cube_to_unit_sphere(wu, -1.0, wv)
        pos = helmet_surface_point(direction, radial_offset=-0.0115)
        gasket_pts.append((pos.x, pos.y, pos.z, 1.0))

    gasket_obj = build_curve_tube(
        "Helmet_VisorGasket",
        gasket_pts,
        bevel_depth=0.0040,
        bevel_resolution=6,
        resolution_u=24,
        cyclic=True,
        fill_caps=False,
        material=mats["helmet_seam"],
        collection=collection,
        parent=parent,
    )

    # 滑らかな曲面のバイザーガラス（内縁・ガスケット奥まで余裕を持って差し込み隙間ゼロ）
    bm_v = bmesh.new()
    v_sub = 18
    v_verts: dict[tuple[int, int], bmesh.types.BMVert] = {}
    for ix in range(v_sub + 1):
        for iz in range(v_sub + 1):
            u = ((2.0 * ix / v_sub) - 1.0) * (r_cut * 1.035)
            v = ((2.0 * iz / v_sub) - 1.0) * (r_cut * 1.035)
            wu, wv = warp_front_uv_for_visor(u, v, r_cut * 1.035)
            direction = cube_to_unit_sphere(wu, -1.0, wv)
            pos = helmet_surface_point(direction, radial_offset=-0.0110)
            v_verts[(ix, iz)] = bm_v.verts.new(pos)

    for ix in range(v_sub):
        for iz in range(v_sub):
            bm_v.faces.new(
                (
                    v_verts[(ix, iz)],
                    v_verts[(ix + 1, iz)],
                    v_verts[(ix + 1, iz + 1)],
                    v_verts[(ix, iz + 1)],
                )
            )
    bmesh.ops.recalc_face_normals(bm_v, faces=list(bm_v.faces))

    visor_mesh = bpy.data.meshes.new("Helmet_VisorGlass")
    bm_v.to_mesh(visor_mesh)
    bm_v.free()
    set_smooth(visor_mesh)

    visor_obj = bpy.data.objects.new("Helmet_VisorGlass", visor_mesh)
    visor_obj.data.materials.append(mats["visor_glass"])
    link_object(visor_obj, collection, parent)
    add_subsurf(visor_obj, levels=2, render_levels=2)

    return shell_obj, gasket_obj, visor_obj


# ---------------------------------------------------------------------------
# Character Part Builders
# ---------------------------------------------------------------------------


def build_helmet_details(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """参照イラスト準拠のコンパクト 1 段ネックカフと完全同心真円の背面通気メダルを構築する。"""
    # シェル外殻の下端 (Z = HELMET_BOTTOM_Z) から直接内側に 1 段だけすっきり降りるネックカフ
    seam_z = HELMET_BOTTOM_Z
    shell_rx, shell_ry = sample_helmet_contour_radii(seam_z)
    cuff_top_rx = shell_rx - 0.007
    cuff_top_ry = shell_ry - 0.007

    neck_profile = [
        # 下端は首輪・太め胴体の上端 (z=0.456) へ滑らかに内巻き密着
        (0.455, cuff_top_rx - 0.032, cuff_top_ry - 0.030),
        (0.458, cuff_top_rx - 0.015, cuff_top_ry - 0.014),
        (0.464, cuff_top_rx - 0.007, cuff_top_ry - 0.007),
        (0.480, cuff_top_rx - 0.002, cuff_top_ry - 0.002),
        (0.495, cuff_top_rx, cuff_top_ry),
        (seam_z, cuff_top_rx - 0.003, cuff_top_ry - 0.003),
        # カフ上端はシェル内部へ深く差し込み、見上げ角度でも隙間ゼロ
        (seam_z + 0.028, cuff_top_rx - 0.022, cuff_top_ry - 0.020),
    ]
    neck_ring = build_lathe_object(
        "Helmet_NeckRing",
        neck_profile,
        segments=64,
        superellipse_p=2.26,
        cap_bottom=False,
        cap_top=False,
        material=mats["helmet_cream"],
        collection=collection,
        parent=parent,
    )
    solid = neck_ring.modifiers.new(name="Solidify", type="SOLIDIFY")
    solid.thickness = 0.020
    solid.offset = -1.0
    add_subsurf(neck_ring, levels=2, render_levels=2)

    # シェル下端とカフ上端の食い込み奥にだけ忍ばせる極細シャドウシーム（浮き・黒帯ゼロ）
    groove_rx = cuff_top_rx - 0.0035
    groove_ry = cuff_top_ry - 0.0035
    groove_profile = [
        (seam_z - 0.0028, groove_rx - 0.001, groove_ry - 0.001),
        (seam_z - 0.0004, groove_rx + 0.0012, groove_ry + 0.0012),
        (seam_z + 0.0020, groove_rx - 0.001, groove_ry - 0.001),
    ]
    groove = build_lathe_object(
        "Helmet_NeckGroove",
        groove_profile,
        segments=64,
        superellipse_p=2.26,
        cap_bottom=False,
        cap_top=False,
        material=mats["helmet_seam"],
        collection=collection,
        parent=parent,
    )
    add_subsurf(groove, levels=1, render_levels=1)

    # 背面フラッシュ通気メダル（局所接平面の厳密実寸円をヘルメット曲面へ射影し真円・同心度 100%）
    back_dir = Vector((0.0, 1.0, -0.14)).normalized()
    back_center = helmet_surface_point(back_dir, radial_offset=0.0)
    back_right = Vector((1.0, 0.0, 0.0))
    back_up = back_right.cross(back_dir).normalized()

    def project_medallion_point(
        radius_m: float,
        angle: float,
        radial_offset: float,
    ) -> Vector:
        tangent_pt = (
            back_center
            + back_right * (radius_m * math.cos(angle))
            + back_up * (radius_m * 0.905 * math.sin(angle))
        )
        ray_dir = (tangent_pt - HELMET_CENTER).normalized()
        return helmet_surface_point(ray_dir, radial_offset=radial_offset)

    cap_rings_spec = [
        (0.0560, -0.0020),
        (0.0555, 0.0012),
        (0.0518, 0.0042),
        (0.0390, 0.0056),
        (0.0200, 0.0062),
    ]
    n_med = 44
    bm_cap = bmesh.new()
    cap_rings: list[list[bmesh.types.BMVert]] = []
    for r_m, r_off in cap_rings_spec:
        ring_v: list[bmesh.types.BMVert] = []
        for i in range(n_med):
            ang = (2.0 * math.pi * i) / n_med
            ring_v.append(bm_cap.verts.new(project_medallion_point(r_m, ang, r_off)))
        cap_rings.append(ring_v)

    for r_idx in range(len(cap_rings) - 1):
        r0 = cap_rings[r_idx]
        r1 = cap_rings[r_idx + 1]
        for i in range(n_med):
            j = (i + 1) % n_med
            bm_cap.faces.new((r0[i], r0[j], r1[j], r1[i]))

    cap_center_vert = bm_cap.verts.new(helmet_surface_point(back_dir, radial_offset=0.0064))
    inner_ring = cap_rings[-1]
    for i in range(n_med):
        j = (i + 1) % n_med
        bm_cap.faces.new((inner_ring[i], inner_ring[j], cap_center_vert))

    bmesh.ops.recalc_face_normals(bm_cap, faces=list(bm_cap.faces))
    cap_mesh = bpy.data.meshes.new("Helmet_BackCap")
    bm_cap.to_mesh(cap_mesh)
    bm_cap.free()
    set_smooth(cap_mesh)

    back_cap = bpy.data.objects.new("Helmet_BackCap", cap_mesh)
    back_cap.data.materials.append(mats["helmet_cream"])
    link_object(back_cap, collection, parent)
    add_subsurf(back_cap, levels=2, render_levels=2)

    back_ring_pts: list[tuple[float, float, float, float]] = []
    for i in range(n_med):
        ang = (2.0 * math.pi * i) / n_med
        pt = project_medallion_point(0.0560, ang, radial_offset=0.0014)
        back_ring_pts.append((pt.x, pt.y, pt.z, 1.0))

    build_curve_tube(
        "Helmet_BackCapRing",
        back_ring_pts,
        bevel_depth=0.0023,
        bevel_resolution=6,
        resolution_u=24,
        cyclic=True,
        fill_caps=False,
        material=mats["helmet_seam"],
        collection=collection,
        parent=parent,
    )


def build_pig_ears(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """小さく低めの位置からちょこんと可愛く覗く丸み小耳（左右とも正面 -Y 内耳・先端滲みゼロ）を構築する。"""
    front_hint = Vector((0.0, -1.0, 0.06)).normalized()

    for side_name, sign in (("L", 1.0), ("R", -1.0)):
        # 元イラスト準拠: やや低めの角度 (Z≈0.44) から小さく丸く飛び出す小耳
        ear_dir = Vector((sign * 0.895, -0.05, 0.44)).normalized()
        base_pos = helmet_surface_point(ear_dir, radial_offset=-0.014)

        ex = ear_dir
        e_front = (front_hint - ex * front_hint.dot(ex)).normalized()
        e_up = ex.cross(e_front).normalized()
        if e_up.z < 0.0:
            e_up = -e_up

        # 短くコロンと丸い愛嬌シルエット（内耳境界ガードリング付きで先端色滲みゼロ）
        sections = [
            # (t_along, depth_front, height_up, up_curve)
            (0.00, 0.028, 0.027, 0.000),
            (0.14, 0.030, 0.029, 0.0015),
            (0.22, 0.030, 0.029, 0.0025),
            (0.28, 0.030, 0.028, 0.0030),
            (0.45, 0.027, 0.024, 0.0030),
            (0.60, 0.023, 0.021, 0.0020),
            (0.68, 0.020, 0.018, 0.0010),
            (0.80, 0.016, 0.015, -0.0005),
            (0.91, 0.011, 0.010, -0.0015),
            (0.97, 0.006, 0.006, -0.0022),
            (1.00, 0.003, 0.003, -0.0025),
        ]
        ear_len = 0.048
        n_ring = 28
        bm = bmesh.new()
        rings: list[list[bmesh.types.BMVert]] = []

        for t, d_front, h_up, up_curve in sections:
            ring: list[bmesh.types.BMVert] = []
            for i in range(n_ring):
                ang = (2.0 * math.pi * i) / n_ring
                cos_f = math.cos(ang)  # +1 が正面 (e_front)
                sin_u = math.sin(ang)  # +1 が上 (e_up)

                l_front = d_front * cos_f
                l_up = h_up * sin_u + up_curve
                is_front_pocket = cos_f > 0.35 and 0.22 < t < 0.68
                if is_front_pocket:
                    pocket_t = math.sin(math.pi * (t - 0.22) / (0.68 - 0.22))
                    pocket_a = (cos_f - 0.35) / 0.65
                    l_front -= 0.0085 * pocket_t * (pocket_a**1.4)

                lx = t * ear_len
                local_vec = ex * lx + e_front * l_front + e_up * l_up
                ring.append(bm.verts.new(local_vec))
            rings.append(ring)

        for r_i in range(len(rings) - 1):
            r0, r1 = rings[r_i], rings[r_i + 1]
            t_mid = 0.5 * (sections[r_i][0] + sections[r_i + 1][0])
            for i in range(n_ring):
                j = (i + 1) % n_ring
                face = bm.faces.new((r0[i], r1[i], r1[j], r0[j]))
                ang_mid = (2.0 * math.pi * (i + 0.5)) / n_ring
                is_inner_cup = math.cos(ang_mid) > 0.62 and 0.26 <= t_mid <= 0.62
                face.material_index = 1 if is_inner_cup else 0

        tip = bm.verts.new(ex * (ear_len + 0.002) + e_up * (-0.0028))
        rt = rings[-1]
        for i in range(n_ring):
            j = (i + 1) % n_ring
            face = bm.faces.new((rt[i], tip, rt[j]))
            face.material_index = 0

        root = bm.verts.new(ex * (-0.004))
        r0 = rings[0]
        for i in range(n_ring):
            j = (i + 1) % n_ring
            face = bm.faces.new((root, r0[j], r0[i]))
            face.material_index = 0

        bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
        ear_mesh = bpy.data.meshes.new(f"Pig_Ear_{side_name}")
        bm.to_mesh(ear_mesh)
        bm.free()
        set_smooth(ear_mesh)

        ear_obj = bpy.data.objects.new(f"Pig_Ear_{side_name}", ear_mesh)
        ear_obj.location = base_pos
        ear_obj.data.materials.append(mats["pig_skin"])
        ear_obj.data.materials.append(mats["pig_inner_ear"])
        link_object(ear_obj, collection, parent)
        add_subsurf(ear_obj, levels=2, render_levels=2)

        # 耳の付け根に密着する極細ソケットパッキン（隙間ゼロ）
        socket_pos = helmet_surface_point(ear_dir, radial_offset=-0.0012)
        socket_pts: list[tuple[float, float, float, float]] = []
        n_sock = 28
        for i in range(n_sock):
            ang = (2.0 * math.pi * i) / n_sock
            p = (
                socket_pos
                + e_front * (0.0285 * math.cos(ang))
                + e_up * (0.0275 * math.sin(ang) + 0.0018)
            )
            socket_pts.append((p.x, p.y, p.z, 1.0))

        build_curve_tube(
            f"Helmet_EarGasket_{side_name}",
            socket_pts,
            bevel_depth=0.0025,
            bevel_resolution=6,
            resolution_u=20,
            cyclic=True,
            fill_caps=False,
            material=mats["helmet_seam"],
            collection=collection,
            parent=parent,
        )


def build_pig_head_and_face(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """元イラスト準拠の優しいぴえん目・二重眉ゼロ・大きい横広豆鼻・バイザー下縁密着おちょぼ口を構築する。"""

    def head_front_y(wx: float, wz: float) -> float:
        """Pig_Head 表面のワールド Y 座標を厳密計算し、眉・口・鼻の浮きをゼロにする。"""
        lx = wx - HEAD_CENTER.x
        lz = wz - HEAD_CENTER.z
        sx, sy, sz = HEAD_SCALE
        cheek_x = 1.0 + 0.060 * math.exp(-(((lz + 0.045) / 0.09) ** 2)) if lz < 0.02 else 1.0
        cheek_y = 1.0 + 0.030 * math.exp(-(((lz + 0.035) / 0.10) ** 2)) if lz < 0.02 else 1.0
        nx = lx / (sx * cheek_x)
        nz = lz / sz
        rem = max(0.02, 1.0 - nx * nx - nz * nz)
        return HEAD_CENTER.y - (sy * cheek_y) * math.sqrt(rem)

    # 1. ふっくら丸顔ベース
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=32, radius=1.0)
    head_obj = bpy.context.active_object
    head_obj.name = "Pig_Head"
    head_obj.scale = HEAD_SCALE
    bpy.ops.object.transform_apply(scale=True)

    bm = bmesh.new()
    bm.from_mesh(head_obj.data)
    for v in bm.verts:
        is_lower_face = v.co.z < 0.02
        if is_lower_face:
            cheek_factor = 1.0 + 0.060 * math.exp(-(((v.co.z + 0.045) / 0.09) ** 2))
            v.co.x *= cheek_factor
            v.co.y *= 1.0 + 0.030 * math.exp(-(((v.co.z + 0.035) / 0.10) ** 2))
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    bm.to_mesh(head_obj.data)
    bm.free()

    head_obj.location = HEAD_CENTER
    set_smooth(head_obj.data)
    head_obj.data.materials.append(mats["pig_face"])
    link_object(head_obj, collection, parent)
    add_subsurf(head_obj, levels=1, render_levels=2)

    def _brow_arch_z(u_norm: float) -> float:
        """目頭 (u=-1) で上向きに反り、中央で丸く窪み、目尻 (u=+1) で水平に抜ける優しいカモメ曲線。"""
        t = 0.5 * (u_norm + 1.0)
        base_drop = 0.056 - 0.030 * (t**0.72)
        soft_dip = -0.0065 * math.sin(math.pi * t)
        outer_lift = 0.0045 * (max(0.0, t - 0.55) / 0.45) ** 1.6
        return base_drop + soft_dip + outer_lift

    def _brow_z_at_local_x(lx: float, eye_sign: float) -> float:
        """目ローカル X 座標に対応する困り眉の中心 Z 高さを返す。"""
        u_norm = max(-1.0, min(1.0, (eye_sign * lx - 0.012) / 0.050))
        return _brow_arch_z(u_norm)

    # 2. 無垢で優しいぴえん目（白目余白広め pupil/sclera ≈ 0.58）＋柔らかな単一困り眉
    for side_name, sign in (("L", 1.0), ("R", -1.0)):
        eye_x = sign * 0.102
        eye_z = 0.770
        eye_y = head_front_y(eye_x, eye_z) - 0.008
        eye_center = Vector((eye_x, eye_y, eye_z))
        eye_rot = Euler((-0.070, 0.0, sign * 0.15), "XYZ")
        eye_mat = Matrix.Translation(eye_center) @ eye_rot.to_matrix().to_4x4()

        # 白目ドーム（困り眉 _brow_arch_z より上の頂点を眉裏〜Pig_Head 内部へ滑らかに引き込み、
        # 別パーツのまぶたパッチ無しで 100% シームレスな額・まぶた面を実現する）
        bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=28, radius=1.0)
        sclera = bpy.context.active_object
        sclera.name = f"Pig_EyeSclera_{side_name}"
        sclera.scale = (0.056, 0.025, 0.056)
        bpy.ops.object.transform_apply(scale=True)

        bm_sc = bmesh.new()
        bm_sc.from_mesh(sclera.data)
        for v in bm_sc.verts:
            zb = _brow_z_at_local_x(v.co.x, sign)
            is_above_brow = v.co.z > zb
            if is_above_brow:
                excess = v.co.z - zb
                # 眉ラインから上へ飛び出さず、眉の裏側を通って Pig_Head 内側 (+Y) へ綺麗に潜らせる
                v.co.z = zb + 0.0015 * math.tanh(excess / 0.012)
                v.co.y += 0.016 + 0.45 * excess
        bmesh.ops.recalc_face_normals(bm_sc, faces=list(bm_sc.faces))
        bm_sc.to_mesh(sclera.data)
        bm_sc.free()

        sclera.matrix_world = eye_mat
        set_smooth(sclera.data)
        sclera.data.materials.append(mats["eye_sclera"])
        link_object(sclera, collection, parent)

        # 困り眉の下側だけを結ぶオープンな馬蹄／U字アイライン（両端は眉の裏へ綺麗に収まり上飛び出しゼロ）
        r_rim = 0.0555
        # 右側 (cos > 0) と左側 (cos < 0) それぞれの眉交点角を二分探索で求める
        lo_r, hi_r = -0.2, 0.48 * math.pi
        for _ in range(28):
            mid = 0.5 * (lo_r + hi_r)
            if r_rim * math.sin(mid) < _brow_z_at_local_x(r_rim * math.cos(mid), sign):
                lo_r = mid
            else:
                hi_r = mid
        ang_right = 0.5 * (lo_r + hi_r)

        lo_l, hi_l = 0.52 * math.pi, math.pi + 0.2
        for _ in range(28):
            mid = 0.5 * (lo_l + hi_l)
            if r_rim * math.sin(mid) > _brow_z_at_local_x(r_rim * math.cos(mid), sign):
                lo_l = mid
            else:
                hi_l = mid
        ang_left = 0.5 * (lo_l + hi_l)

        # 下半周 (ang_left -> 3π/2 -> 2π + ang_right) を滑らかにトレースし、両端をわずかに眉裏へ潜らせる
        ang_start = ang_left - 0.03
        ang_end = 2.0 * math.pi + ang_right + 0.03
        n_rim_pts = 28
        rim_pts: list[tuple[float, float, float, float]] = []
        for idx in range(n_rim_pts):
            t_r = idx / (n_rim_pts - 1)
            ang = ang_start + t_r * (ang_end - ang_start)
            lx = r_rim * math.cos(ang)
            lz = r_rim * math.sin(ang)
            # 両端だけわずかに後方 (+Y) へ逃がして眉チューブの裏へシームレスに接続
            end_tuck = 0.0045 if idx in (0, n_rim_pts - 1) else 0.0
            wp = eye_mat @ Vector((lx, -0.0122 + end_tuck, lz))
            rad_scale = 0.72 if idx in (0, n_rim_pts - 1) else 1.0
            rim_pts.append((wp.x, wp.y, wp.z, rad_scale))

        build_curve_tube(
            f"Pig_EyeRim_{side_name}",
            rim_pts,
            bevel_depth=0.0038,
            bevel_resolution=8,
            resolution_u=28,
            material=mats["ink_navy_gloss"],
            collection=collection,
            parent=parent,
        )

        # 白目余白がしっかり見える愛らしい瞳 (0.0325 / 0.056 = 0.580)
        bpy.ops.mesh.primitive_uv_sphere_add(segments=32, ring_count=18, radius=1.0)
        pupil = bpy.context.active_object
        pupil.name = f"Pig_EyePupil_{side_name}"
        pupil.scale = (0.0325, 0.015, 0.0325)
        bpy.ops.object.transform_apply(scale=True)
        pupil.matrix_world = eye_mat @ Matrix.Translation((-sign * 0.0015, -0.0175, -0.0030))
        set_smooth(pupil.data)
        pupil.data.materials.append(mats["ink_navy_gloss"])
        link_object(pupil, collection, parent)

        # 瞳のキャッチライト（元イラスト準拠の右下丸ドット）
        bpy.ops.mesh.primitive_uv_sphere_add(segments=20, ring_count=12, radius=1.0)
        hl = bpy.context.active_object
        hl.name = f"Pig_EyeHighlight_{side_name}"
        hl.scale = (0.0094, 0.0044, 0.0094)
        bpy.ops.object.transform_apply(scale=True)
        hl.matrix_world = eye_mat @ Matrix.Translation((0.0090, -0.0305, -0.0068))
        set_smooth(hl.data)
        hl.data.materials.append(mats["eye_highlight"])
        link_object(hl, collection, parent)

        # 元イラスト通りの優しいカモメ／S字カーブの困り眉（目の上 18% を優しく覆い、目尻で水平に抜ける）
        brow_pts: list[tuple[float, float, float, float]] = []
        n_brow = 9
        for ib in range(n_brow):
            u_norm = (2.0 * ib / (n_brow - 1)) - 1.0
            lx = sign * (0.012 + 0.051 * u_norm)
            lz = _brow_arch_z(u_norm)
            rad_norm = min(1.0, math.hypot(lx / 0.062, lz / 0.062))
            ly = -0.0255 * math.sqrt(max(0.0, 1.0 - 0.68 * rad_norm * rad_norm)) - 0.0020
            rad_scale = 0.56 if ib in (0, n_brow - 1) else 0.94 + 0.08 * (1.0 - abs(u_norm))
            wp = eye_mat @ Vector((lx, ly, lz))
            brow_pts.append((wp.x, wp.y, wp.z, rad_scale))
        build_curve_tube(
            f"Pig_EyeBrowMain_{side_name}",
            brow_pts,
            bevel_depth=0.0068,
            bevel_resolution=8,
            material=mats["ink_navy_matte"],
            collection=collection,
            parent=parent,
        )

        # 元イラスト準拠: バイザー上縁外角から先端だけわずかに覗く額の短い線（本眉とは十分離し二重眉ゼロ）
        fore_raw = [
            (sign * 0.100, 0.903, 0.48),
            (sign * 0.128, 0.886, 0.92),
            (sign * 0.152, 0.870, 0.50),
        ]
        fore_pts = [(fx, head_front_y(fx, fz) - 0.0025, fz, rad) for fx, fz, rad in fore_raw]
        build_curve_tube(
            f"Pig_ForeheadBrow_{side_name}",
            fore_pts,
            bevel_depth=0.0064,
            bevel_resolution=8,
            material=mats["ink_navy_matte"],
            collection=collection,
            parent=parent,
        )

    # 3. 横シワ影ゼロの C2 連続・大きめ横広豆クッション型ブタ鼻（目下すぐ近くへ +8mm 寄せ）
    bpy.ops.mesh.primitive_uv_sphere_add(segments=56, ring_count=36, radius=1.0)
    snout = bpy.context.active_object
    snout.name = "Pig_Snout"
    snout.scale = (0.098, 0.056, 0.071)
    bpy.ops.object.transform_apply(scale=True)

    bm_s = bmesh.new()
    bm_s.from_mesh(snout.data)
    for v in bm_s.verts:
        # 上側が可愛くすぼまり下側がぷっくり広い横広豆クッションシルエット
        taper = 1.0 - 0.15 * (v.co.z / 0.071)
        v.co.x *= taper
        # 前面フラット化は C2 連続関数で行い、鼻前面の横段差影を完全根絶する
        front_t = max(0.0, (-v.co.y - 0.020) / 0.036)
        if front_t > 0.0:
            v.co.y += 0.0155 * (front_t * front_t) / (1.0 + 0.65 * front_t)
        # 鼻下中央の豆くぼみも滑らかなガウス重みで連続適用し、横シワ影を一切出さない
        lower_w = math.exp(-(((v.co.z + 0.071) / 0.026) ** 2))
        notch = 0.0050 * lower_w * math.exp(-((v.co.x / 0.038) ** 2))
        v.co.z += notch
        # 左右の大きめ鼻孔位置をうっすら内側へ凹ませてしっとり馴染ませる
        if v.co.y < -0.022:
            for sign in (-1.0, 1.0):
                dx = (v.co.x - sign * 0.036) / 0.023
                dz = (v.co.z + 0.005) / 0.015
                dimple = math.exp(-(dx * dx + dz * dz))
                v.co.y += 0.0054 * dimple
    bmesh.ops.recalc_face_normals(bm_s, faces=list(bm_s.faces))
    bm_s.to_mesh(snout.data)
    bm_s.free()

    snout_z = 0.666
    snout_y = head_front_y(0.0, snout_z) + 0.010
    snout_center = Vector((0.0, snout_y, snout_z))
    snout.location = snout_center
    set_smooth(snout.data)
    snout.data.materials.append(mats["pig_snout"])
    link_object(snout, collection, parent)
    add_subsurf(snout, levels=2, render_levels=2)

    # 大きめではっきり可愛い逆U字三日月鼻孔 ⌒ ⌒（鼻のくぼみへしっとり収める）
    nostril_front_y = snout_y - 0.0412
    for side_name, sign in (("L", 1.0), ("R", -1.0)):
        cx = sign * 0.036
        nostril_pts = [
            (cx - 0.0185, nostril_front_y + 0.0040, snout_z - 0.0125, 0.44),
            (cx - 0.0075, nostril_front_y - 0.0004, snout_z - 0.0005, 0.98),
            (cx + 0.0075, nostril_front_y - 0.0004, snout_z - 0.0005, 0.98),
            (cx + 0.0185, nostril_front_y + 0.0040, snout_z - 0.0125, 0.44),
        ]
        build_curve_tube(
            f"Pig_Nostril_{side_name}",
            nostril_pts,
            bevel_depth=0.0070,
            bevel_resolution=8,
            material=mats["ink_navy_matte"],
            collection=collection,
            parent=parent,
        )

    # 4. 鼻の直下かつバイザー下縁スレスレにピタッと寄り添う半円ドーム型の困りおちょぼ口 ∩
    mouth_z = 0.568
    mouth_front_y = head_front_y(0.0, mouth_z)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=36, ring_count=20, radius=1.0)
    mouth = bpy.context.active_object
    mouth.name = "Pig_Mouth"
    mouth.scale = (0.056, 0.018, 0.029)
    bpy.ops.object.transform_apply(scale=True)

    bm_m = bmesh.new()
    bm_m.from_mesh(mouth.data)
    for v in bm_m.verts:
        is_lower_mouth = v.co.z < -0.006
        if is_lower_mouth:
            v.co.z = -0.006 + (v.co.z + 0.006) * 0.30
        v.co.y += 0.010 * ((v.co.x / 0.056) ** 2)
    bmesh.ops.recalc_face_normals(bm_m, faces=list(bm_m.faces))
    bm_m.to_mesh(mouth.data)
    bm_m.free()

    mouth.location = Vector((0.0, mouth_front_y - 0.005, mouth_z))
    set_smooth(mouth.data)
    mouth.data.materials.append(mats["ink_navy_matte"])
    link_object(mouth, collection, parent)


def build_headset_microphone(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """大きめ丸ボタンマウント（r≈0.045）・深く大きく弧を描くブーム・大きめ斜めスポンジ先端を構築する。"""
    # 元イラスト準拠: 左頬のクリーム縁上（やや下げめ・正面から大きく綺麗な丸に見える位置）
    mount_dir = Vector((-0.73, -0.67, -0.135)).normalized()
    mount_pos = helmet_surface_point(mount_dir, radial_offset=0.003)

    # 1. 目と近い存在感の大径ふっくら黒マウントボタン (r = 0.045)
    mount_profile = [
        (-0.014, 0.041, 0.041),
        (0.000, 0.045, 0.045),
        (0.013, 0.044, 0.044),
        (0.021, 0.034, 0.034),
        (0.026, 0.015, 0.015),
    ]
    mount_obj = build_lathe_object(
        "Mic_Mount",
        mount_profile,
        segments=40,
        cap_bottom=True,
        cap_top=True,
        material=mats["mic_plastic"],
        collection=collection,
        parent=parent,
    )
    mount_obj.location = mount_pos
    mount_aim = (mount_dir + Vector((0.0, -0.28, 0.0))).normalized()
    mount_obj.rotation_euler = mount_aim.to_track_quat("Z", "Y").to_euler()
    add_subsurf(mount_obj, levels=2, render_levels=2)

    # 2. より下へ大きく優雅に湾曲するブームアーム（大きい鼻の左下すぐ脇へ導き口は隠さない）
    boom_start = mount_pos + mount_dir * 0.012
    boom_end = Vector((-0.120, -0.344, 0.598))
    boom_pts = [
        (boom_start.x, boom_start.y, boom_start.z, 1.08),
        (-0.252, -0.296, 0.658, 0.96),
        (-0.205, -0.330, 0.623, 0.92),
        (-0.158, -0.344, 0.605, 0.95),
        (boom_end.x, boom_end.y, boom_end.z, 1.00),
    ]
    build_curve_tube(
        "Mic_Boom",
        boom_pts,
        bevel_depth=0.0070,
        bevel_resolution=8,
        material=mats["mic_plastic"],
        collection=collection,
        parent=parent,
    )

    # 3. 大きめでふっくら斜め傾きカプセル型の黒スポンジ先端（鼻の左下すぐ脇、口はクリア）
    tangent = (boom_end - Vector((-0.158, -0.344, 0.605))).normalized()
    tip_profile = [
        (-0.036, 0.016, 0.016),
        (-0.027, 0.026, 0.026),
        (-0.011, 0.028, 0.028),
        (0.013, 0.028, 0.028),
        (0.028, 0.025, 0.025),
        (0.037, 0.013, 0.013),
    ]
    tip_obj = build_lathe_object(
        "Mic_FoamTip",
        tip_profile,
        segments=36,
        cap_bottom=True,
        cap_top=True,
        material=mats["mic_foam"],
        collection=collection,
        parent=parent,
    )
    tip_obj.location = boom_end + tangent * 0.018
    tip_obj.rotation_euler = tangent.to_track_quat("Z", "Y").to_euler()
    add_subsurf(tip_obj, levels=2, render_levels=2)


def _body_radii_at_z(z: float) -> tuple[float, float]:
    """どっしりふっくらした胴体プロファイルから指定高さ `z` での `(rx, ry)` を線形補間する。"""
    samples = [
        (0.112, 0.190, 0.165),
        (0.145, 0.252, 0.214),
        (0.205, 0.292, 0.242),
        (0.275, 0.300, 0.248),
        (0.345, 0.292, 0.240),
        (0.405, 0.280, 0.228),
        (0.456, 0.265, 0.215),
        (0.486, 0.246, 0.200),
        (0.518, 0.222, 0.182),
    ]
    if z <= samples[0][0]:
        return (samples[0][1], samples[0][2])
    for idx in range(len(samples) - 1):
        z0, rx0, ry0 = samples[idx]
        z1, rx1, ry1 = samples[idx + 1]
        if z0 <= z <= z1:
            t = (z - z0) / (z1 - z0)
            return (rx0 + (rx1 - rx0) * t, ry0 + (ry1 - ry0) * t)
    return (samples[-1][1], samples[-1][2])


def _build_collar_ribbon(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """左右・背面側をネックカフ内側へ収め、両肩のピンク肌を出しつつ胸元中央 ~60% だけに U 字で覗く首輪を構築する。"""
    n_path = 64
    n_sec = 20
    thick_radial = 0.0068
    half_height = 0.0145

    bm = bmesh.new()
    rings: list[list[bmesh.types.BMVert]] = []

    for i in range(n_path):
        ang = (2.0 * math.pi * i) / n_path
        ca = math.cos(ang)
        sa = math.sin(ang)
        # 両肩・背面は Z=0.490 でネックカフ (下縁 Z=0.457) の内側へ完全に収め、
        # 正面中央 ~58% だけ急峻な U 指数 (** 4.2) で Z=0.409 へ可愛く垂らし両肩ピンク肌を露出する
        front_factor = max(0.0, -sa) ** 4.2
        cz = 0.490 - 0.081 * front_factor
        body_rx, body_ry = _body_radii_at_z(cz)
        cx = (body_rx + 0.0005) * ca
        cy = (body_ry + 0.0012) * sa

        out_dir = Vector((ca / max(body_rx, 1e-4), sa / max(body_ry, 1e-4), 0.0)).normalized()
        up_dir = Vector((0.0, 0.0, 1.0))

        ring: list[bmesh.types.BMVert] = []
        for j in range(n_sec):
            phi = (2.0 * math.pi * j) / n_sec
            cp = math.cos(phi)
            sp = math.sin(phi)
            se_s = 1.0 / ((abs(cp) ** 2.6 + abs(sp) ** 2.6) ** (1.0 / 2.6))
            rad_off = cp * se_s * thick_radial
            z_off = sp * se_s * half_height
            pos = Vector((cx, cy, cz)) + out_dir * rad_off + up_dir * z_off
            ring.append(bm.verts.new(pos))
        rings.append(ring)

    for i in range(n_path):
        r0 = rings[i]
        r1 = rings[(i + 1) % n_path]
        for j in range(n_sec):
            jn = (j + 1) % n_sec
            bm.faces.new((r0[j], r0[jn], r1[jn], r1[j]))

    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    mesh = bpy.data.meshes.new("Collar_Band")
    bm.to_mesh(mesh)
    bm.free()
    set_smooth(mesh)

    collar_obj = bpy.data.objects.new("Collar_Band", mesh)
    collar_obj.data.materials.append(mats["collar_red"])
    link_object(collar_obj, collection, parent)
    add_subsurf(collar_obj, levels=1, render_levels=2)


def _build_golden_bell(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """元イラスト通りの黒いスリット無しのクリーンで明るい丸いゴールド鈴を構築する。

    Why not 黒い鍵穴スリット (Collar_BellSlit / Collar_BellKeyhole) を載せないか:
    元イラストの鈴は明るくプレーンな丸い金色チャームであり、黒い鍵穴が小さな目・顔に見えて
    元イラストの印象から乖離するため、クリーンな丸玉＋繊細な吊り環のみで構成する。
    """
    collar_front_ry = _body_radii_at_z(0.408)[1]
    bell_center = Vector((0.0, -(collar_front_ry + 0.014), 0.365))
    bell_scale = Vector((0.037, 0.032, 0.037))

    bpy.ops.mesh.primitive_uv_sphere_add(segments=44, ring_count=28, radius=1.0)
    bell = bpy.context.active_object
    bell.name = "Collar_Bell"
    bell.scale = bell_scale
    bpy.ops.object.transform_apply(scale=True)
    bell.location = bell_center
    set_smooth(bell.data)
    bell.data.materials.append(mats["bell_gold"])
    link_object(bell, collection, parent)

    # 首輪下部へ綺麗に噛み合う繊細な吊り下げリング
    bpy.ops.mesh.primitive_torus_add(
        major_radius=0.0110,
        minor_radius=0.0028,
        major_segments=28,
        minor_segments=10,
    )
    bell_ring = bpy.context.active_object
    bell_ring.name = "Collar_BellRing"
    bell_ring.rotation_euler = Euler((0.0, math.pi * 0.5, 0.0), "XYZ")
    bpy.ops.object.transform_apply(rotation=True)
    bell_ring.location = Vector((0.0, -(collar_front_ry + 0.010), 0.404))
    set_smooth(bell_ring.data)
    bell_ring.data.materials.append(mats["bell_gold"])
    link_object(bell_ring, collection, parent)


def _build_seamless_arms_and_hands(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """太いずんぐり胴体ラインの内側に自然に収まり、元画像のように脇に柔らかく寄り添う腕を構築する。"""
    for side_name, sign in (("L", 1.0), ("R", -1.0)):
        # (z_world, center_x_mag, center_y, rx, ry)
        # 外側輪郭を胴体幅 (~0.302) の範囲内にほぼ収めつつ、お腹前面脇に柔らかい縦の境界ラインを造形
        arm_sections = [
            (0.178, 0.256, -0.056, 0.025, 0.028),
            (0.194, 0.256, -0.054, 0.039, 0.044),
            (0.228, 0.254, -0.050, 0.048, 0.055),
            (0.275, 0.250, -0.044, 0.052, 0.060),
            (0.322, 0.240, -0.036, 0.048, 0.055),
            (0.362, 0.226, -0.026, 0.042, 0.048),
            (0.396, 0.212, -0.016, 0.032, 0.038),
            (0.422, 0.198, -0.008, 0.020, 0.025),
        ]
        n_ring = 36
        bm = bmesh.new()
        rings: list[list[bmesh.types.BMVert]] = []
        for z, cx_mag, cy, rx, ry in arm_sections:
            ring: list[bmesh.types.BMVert] = []
            for i in range(n_ring):
                ang = (2.0 * math.pi * i) / n_ring
                vx = sign * (cx_mag + rx * math.cos(ang))
                vy = cy + ry * math.sin(ang)
                ring.append(bm.verts.new((vx, vy, z)))
            rings.append(ring)

        for r_idx in range(len(rings) - 1):
            r0, r1 = rings[r_idx], rings[r_idx + 1]
            for i in range(n_ring):
                j = (i + 1) % n_ring
                bm.faces.new((r0[i], r0[j], r1[j], r1[i]))

        bot_z, bot_cx, bot_cy, _, _ = arm_sections[0]
        pole_bot = bm.verts.new((sign * bot_cx, bot_cy, bot_z - 0.004))
        for i in range(n_ring):
            j = (i + 1) % n_ring
            bm.faces.new((pole_bot, rings[0][j], rings[0][i]))

        top_z, top_cx, top_cy, _, _ = arm_sections[-1]
        pole_top = bm.verts.new((sign * top_cx, top_cy, top_z + 0.004))
        for i in range(n_ring):
            j = (i + 1) % n_ring
            bm.faces.new((pole_top, rings[-1][i], rings[-1][j]))

        bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
        arm_mesh = bpy.data.meshes.new(f"Pig_Arm_{side_name}")
        bm.to_mesh(arm_mesh)
        bm.free()
        set_smooth(arm_mesh)

        arm_obj = bpy.data.objects.new(f"Pig_Arm_{side_name}", arm_mesh)
        arm_obj.data.materials.append(mats["pig_skin"])
        link_object(arm_obj, collection, parent)
        add_subsurf(arm_obj, levels=2, render_levels=2)

        # 可愛い小型の二股ブタ蹄ミトン（外前方へ ~33° 振って正面・3/4からもキュートに）
        mitt_yaw = sign * 0.58
        cos_m = math.cos(mitt_yaw)
        sin_m = math.sin(mitt_yaw)
        base_hand = Vector((sign * 0.256, -0.058, 0.170))
        for toe_idx, toe_step in enumerate((-0.016, 0.016)):
            bpy.ops.mesh.primitive_uv_sphere_add(segments=26, ring_count=16, radius=1.0)
            mitt = bpy.context.active_object
            mitt.name = f"Pig_HandTip_{side_name}_{toe_idx}"
            mitt.scale = (0.025, 0.031, 0.027)
            bpy.ops.object.transform_apply(scale=True)
            offset = Vector((toe_step * cos_m, toe_step * sin_m, 0.0))
            mitt.location = base_hand + offset
            mitt.rotation_euler = Euler((-0.10, sign * 0.10, mitt_yaw), "XYZ")
            set_smooth(mitt.data)
            mitt.data.materials.append(mats["pig_hoof"])
            link_object(mitt, collection, parent)


def _build_legs_and_hooves(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """太め胴体を安定して支えるぷっくり短い足と、Z=0.000 に厳密接地する二股蹄を構築する。"""
    for side_name, sign in (("L", 1.0), ("R", -1.0)):
        leg_profile = [
            (0.022, 0.056, 0.058),
            (0.048, 0.070, 0.073),
            (0.090, 0.079, 0.081),
            (0.138, 0.086, 0.088),
            (0.192, 0.094, 0.094),
        ]
        leg = build_lathe_object(
            f"Pig_Leg_{side_name}",
            leg_profile,
            segments=36,
            cap_bottom=True,
            cap_top=True,
            material=mats["pig_skin"],
            collection=collection,
            parent=parent,
            location=(sign * 0.130, 0.004, 0.0),
        )
        leg.rotation_euler = Euler((0.0, 0.0, -sign * 0.10), "XYZ")
        add_subsurf(leg, levels=2, render_levels=2)

        hoof_center_z = 0.020
        for toe_idx, toe_off in enumerate((-0.022, 0.022)):
            bpy.ops.mesh.primitive_uv_sphere_add(segments=32, ring_count=20, radius=1.0)
            hoof = bpy.context.active_object
            hoof.name = f"Pig_Hoof_{side_name}_{toe_idx}"
            hoof.scale = (0.034, 0.059, 0.031)
            bpy.ops.object.transform_apply(scale=True)

            bm_h = bmesh.new()
            bm_h.from_mesh(hoof.data)
            for v in bm_h.verts:
                if v.co.z < -hoof_center_z:
                    v.co.z = -hoof_center_z
            bmesh.ops.recalc_face_normals(bm_h, faces=list(bm_h.faces))
            bm_h.to_mesh(hoof.data)
            bm_h.free()

            hoof.location = Vector((sign * 0.130 + toe_off, -0.008, hoof_center_z))
            hoof.rotation_euler = Euler((0.0, 0.0, -sign * 0.10), "XYZ")
            set_smooth(hoof.data)
            hoof.data.materials.append(mats["pig_hoof"])
            link_object(hoof, collection, parent)


def _build_curly_pig_tail(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """正面から渦全体が胴体左脇にくっきり見え、側面・背面も絡みやトゲの無い 1.38 回転 3D くるりん尻尾を構築する。

    Why not 1.75〜2 回転を長い Y ピッチで巻かないか:
    巻き数を増やして Y 奥行きを伸ばすと側面視でトゲ状の WWW ジグザグになり背面も絡んで見えるため、
    1.38 回転をコンパクトな Y ピッチ (0.036m) に凝縮し、渦中心を体左脇外 (X=-0.348) へ出して
    正面視で「3」欠けゼロ・全 360° でぷっくり滑らかな螺旋に仕上げる。
    """
    tail_pts: list[tuple[float, float, float, float]] = [
        # 胴体背面下部 (ry≈0.246) に沿って滑らかに左脇外側へ抜ける
        (0.000, 0.224, 0.244, 1.18),
        (-0.095, 0.244, 0.252, 1.04),
        (-0.195, 0.252, 0.266, 0.96),
        (-0.286, 0.256, 0.284, 0.90),
        (-0.334, 0.259, 0.304, 0.85),
    ]

    # 渦全体が体左脇 (x=-0.292) の外側にくっきり収まるコンパクトな 1.18 回転 3D 渦巻き
    # 内右端 ≈ -0.348 + 0.041 = -0.307 (体から 1.5cm クリア) / 外左端 θ=-3π で上向き接線に完全連続
    coil_center_x = -0.348
    coil_center_z = 0.346
    n_coil = 20
    for idx in range(n_coil):
        u = idx / (n_coil - 1)
        theta = -0.64 * math.pi - u * (2.36 * math.pi)
        # 序盤 0.044 → 中盤 0.030 のきゅっと詰まった中心渦 → 終盤 0.046 で外左端へ滑らかに開く
        inner_pinch = math.sin(math.pi * min(1.0, u / 0.80))
        outer_flare = max(0.0, (u - 0.72) / 0.28) ** 1.4
        r_loop = 0.044 - 0.015 * inner_pinch + 0.002 * outer_flare
        px = coil_center_x + r_loop * math.cos(theta)
        pz = coil_center_z + r_loop * math.sin(theta)
        py = 0.260 + 0.034 * u
        rad = 0.84 - 0.34 * u
        tail_pts.append((px, py, pz, rad))

    # 元イラスト同様、外左端 (-0.394, 0.346) の上向き接線からわずかに内側（右）へカーブする可愛い `(` 跳ね先
    tail_pts.extend(
        [
            (-0.395, 0.299, 0.372, 0.44),
            (-0.392, 0.306, 0.396, 0.34),
            (-0.376, 0.313, 0.415, 0.26),
        ]
    )

    build_curve_tube(
        "Pig_Tail",
        tail_pts,
        bevel_depth=0.0170,
        bevel_resolution=12,
        resolution_u=52,
        material=mats["pig_skin"],
        collection=collection,
        parent=parent,
    )


def build_pig_body_and_accessories(
    mats: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
    parent: bpy.types.Object,
) -> None:
    """どっしりふっくら胴体・フラット首輪・クリーン丸金鈴・一体感ある手足・コンパクト `@` 渦尻尾を構築する。"""
    body_profile = [
        (0.112, 0.190, 0.165),
        (0.145, 0.252, 0.214),
        (0.205, 0.292, 0.242),
        (0.275, 0.300, 0.248),
        (0.345, 0.292, 0.240),
        (0.405, 0.280, 0.228),
        (0.456, 0.265, 0.215),
        (0.486, 0.246, 0.200),
        (0.518, 0.222, 0.182),
    ]
    body_obj = build_lathe_object(
        "Pig_Body",
        body_profile,
        segments=60,
        cap_bottom=True,
        cap_top=True,
        material=mats["pig_skin"],
        collection=collection,
        parent=parent,
    )
    add_subsurf(body_obj, levels=2, render_levels=2)

    _build_collar_ribbon(mats, collection, parent)
    _build_golden_bell(mats, collection, parent)
    _build_seamless_arms_and_hands(mats, collection, parent)
    _build_legs_and_hooves(mats, collection, parent)
    _build_curly_pig_tail(mats, collection, parent)


# ---------------------------------------------------------------------------
# Public Entry Point
# ---------------------------------------------------------------------------


def build_character(
    mats: dict[str, bpy.types.Material],
    char_col: bpy.types.Collection,
) -> dict[str, Any]:
    """AstroPigRoot と全キャラクターパーツを `char_col` 内に構築してメタデータを返す。"""
    root = bpy.data.objects.new("AstroPigRoot", None)
    root.empty_display_type = "PLAIN_AXES"
    root.empty_display_size = 0.25
    link_object(root, char_col)

    build_helmet_shell_and_visor(mats, char_col, root)
    build_helmet_details(mats, char_col, root)
    build_pig_ears(mats, char_col, root)
    build_pig_head_and_face(mats, char_col, root)
    build_headset_microphone(mats, char_col, root)
    build_pig_body_and_accessories(mats, char_col, root)

    bpy.context.view_layer.update()
    return {
        "root_name": root.name,
        "objects_count": len(char_col.objects),
        "object_names": sorted(o.name for o in char_col.objects),
        "helmet_center": tuple(HELMET_CENTER),
        "head_center": tuple(HEAD_CENTER),
        "cheek_blush_local_offsets": CHEEK_BLUSH_LOCAL_OFFSETS,
    }
