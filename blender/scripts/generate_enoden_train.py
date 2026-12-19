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
Blender Procedural Modeling Script: 江ノ島電鉄 300形 (305F) 2両連接レトロ電車

出力アセット (Draco 圧縮 GLB):
  apps/web/public/models/enoden_300_train.glb

座標規約 (Blender Z-up → glTF/Three.js Y-up 自動変換):
  - 実寸スケール (1 unit = 1.0m)
  - 進行方向 (前面 305号車 鎌倉側): Blender -Y → glTF/Three.js +Z
  - 後面 (355号車 藤沢側): Blender +Y → glTF/Three.js -Z
  - 上方向: Blender +Z → glTF/Three.js +Y
  - レール上面 (車輪踏面底面): z = 0.000m (glTF y = 0.000m) 厳密接地
  - 狭軌 1.067m (車輪中心 x = ±0.5335m)
  - 全長 25.40m (連結器先端間)、車体幅 2.40m、屋根頂 3.74m、パンタグラフ摺板頂 5.150m

主要オブジェクト名 (ランタイム制御用):
  - HeadlightFront (前面 -Y_blender / +Z_gltf 暖色ヘッドライト)
  - HeadlightRear (後面 +Y_blender / -Z_gltf テール/反対側ヘッドライト)
  - InteriorLight (車内天井蛍光灯ストリップ)
  - EnodenTrain_Body / EnodenTrain_Trim / EnodenTrain_Windows / EnodenTrain_Interior /
    EnodenTrain_Roof / EnodenTrain_Pantograph / EnodenTrain_Bogies /
    EnodenTrain_Bellows / EnodenTrain_Rollsigns / EnodenTrain_TailLights

360度収束レビュー用レンダリング機能 (`--render-review`) 付き。
"""

from __future__ import annotations

import argparse
import json
import math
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


def make_pbr_mat(
    name: str,
    base_color: tuple[float, float, float, float] = (1.0, 1.0, 1.0, 1.0),
    *,
    metallic: float = 0.0,
    roughness: float = 0.5,
    emission_color: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    coat_weight: float = 0.0,
    coat_roughness: float = 0.05,
    alpha: float = 1.0,
    ior: float = 1.45,
) -> bpy.types.Material:
    """Blender 5.x/多言語環境でも確実に Principled BSDF を解決する PBR マテリアル作成ヘルパー。"""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = base_color
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    if "IOR" in bsdf.inputs:
        bsdf.inputs["IOR"].default_value = ior
    if "Alpha" in bsdf.inputs:
        bsdf.inputs["Alpha"].default_value = alpha
    if alpha < 1.0 and hasattr(mat, "surface_render_method"):
        mat.surface_render_method = "BLENDED"
    if "Coat Weight" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
    if "Coat Roughness" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    if emission_color is not None and emission_strength > 0.0:
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = emission_color
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


from common.export_utils import export_glb  # noqa: E402
from common.scene_utils import clean_scene, resolve_repo_root  # noqa: E402

create_pbr_material = make_pbr_mat

CAR_WIDTH = 2.40
HALF_W = CAR_WIDTH * 0.5  # 1.20m
GAUGE = 1.067
HALF_GAUGE = GAUGE * 0.5  # 0.5335m
WHEEL_RADIUS = 0.43  # 車輪直径 860mm -> 底面 z = 0.000m
WHEEL_WIDTH = 0.125

CAR_OUTER_Y = 12.35  # 車体先端面 (連結器含め ±12.70m -> 全長 25.40m)
CAR_INNER_Y = 0.44  # 連接幌接続面
COUPLER_TIP_Y = 12.70

BODY_BOTTOM_Z = 0.78
STRIPE_Z0 = 1.80
STRIPE_Z1 = 1.845
CREAM_TOP_Z = 2.86
CANTRAIL_TOP_Z = 2.94
ROOF_PEAK_Z = 3.74
FLOOR_Z = 0.96
PANTO_TOP_Z = 5.150

# 各車体における窓・扉の Y 座標 (中心 0 基準からの絶対値)
# 乗務員扉: 10.65〜11.20, 乗降扉: 8.15〜9.40, 2.75〜4.00
DOOR_ZONES = (
    (8.15, 9.40),
    (2.75, 4.00),
)
WINDOW_ZONES = (
    (9.75, 10.45),  # 戸袋/先頭寄り小窓
    (6.25, 7.75),  # 2連側窓
    (4.45, 5.95),  # 2連側窓
    (0.95, 2.40),  # 連接寄り2連側窓
)
WIN_Z0 = 2.00
WIN_Z1 = 2.68


# ==============================================================================
# テクスチャ生成 (uv + Pillow で鮮明な日本語行先幕・車番・下部ウェザリングを生成して pack)
# ==============================================================================


def _generate_train_textures(out_dir: Path) -> dict[str, Path]:
    """PIL を別プロセス (uv run --offline --with pillow) で実行し、行先幕・車番・塗装テクスチャを生成する。"""
    helper_code = r"""
import json, math, random, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

out_dir = Path(sys.argv[1])
out_dir.mkdir(parents=True, exist_ok=True)

def load_jp_font(size):
    candidates = [
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
        "/Library/Fonts/Arial Unicode.ttf",
    ]
    for p in candidates:
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()

def load_latin_bold(size):
    candidates = [
        "/System/Library/Fonts/Supplemental/Arial Black.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Supplemental/GillSans.ttc",
    ]
    for p in candidates:
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return load_jp_font(size)

paths = {}

# 1. 行先方向幕 (鎌倉 / 藤沢)
for key, kanji, romaji, bg in [
    ("rollsign_kamakura", "鎌倉", "KAMAKURA", (16, 26, 40)),
    ("rollsign_fujisawa", "藤沢", "FUJISAWA", (16, 26, 40)),
]:
    img = Image.new("RGBA", (512, 192), bg + (255,))
    draw = ImageDraw.Draw(img)
    # 上下枠 & 蛍光灯バックライトの微かな暖色グラデーション
    for y in range(192):
        t = abs(y - 96) / 96.0
        glow = int(18 * (1.0 - t * t))
        draw.line([(0, y), (511, y)], fill=(bg[0] + glow, bg[1] + glow + 4, bg[2] + glow + 6, 255))
    draw.rectangle([4, 4, 507, 187], outline=(215, 206, 178, 255), width=4)
    # 左側に江ノ電らしい緑アクセント帯
    draw.rectangle([16, 16, 40, 175], fill=(32, 118, 72, 255))
    f_jp = load_jp_font(96)
    f_en = load_latin_bold(24)
    draw.text((272, 74), kanji, font=f_jp, fill=(248, 245, 232, 255), anchor="mm")
    draw.text((272, 148), romaji, font=f_en, fill=(218, 224, 210, 255), anchor="mm")
    p = out_dir / f"{key}.png"
    img.save(p)
    paths[key] = str(p)

# 2. 車番プレート (305 / 355)
for key, num in [("num_305", "305"), ("num_355", "355")]:
    img = Image.new("RGBA", (256, 128), (27, 77, 51, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle([6, 6, 249, 121], outline=(218, 179, 78, 255), width=4)
    f_num = load_latin_bold(74)
    draw.text((128, 66), num, font=f_num, fill=(242, 224, 152, 255), anchor="mm")
    p = out_dir / f"{key}.png"
    img.save(p)
    paths[key] = str(p)

# 3. 江ノ電下部ボディ塗装テクスチャ (深いグリーン + 微かな潮風・ブレーキダスト・雨垂れ)
rng = random.Random(305)
gw, gh = 512, 256
g_img = Image.new("RGBA", (gw, gh), (27, 77, 51, 255))
g_px = g_img.load()
for y in range(gh):
    v = y / (gh - 1)  # 0=上(帯付近), 1=下(スカート裾)
    # 下端に向けてわずかに潮風くすみ＋ブレーキダスト暗色化
    dust = max(0.0, (v - 0.58) / 0.42) ** 1.6
    salt = max(0.0, (v - 0.72) / 0.28)
    for x in range(gw):
        streak = 0.03 * math.sin(x * 0.19) + 0.02 * math.sin(x * 0.67 + 1.3)
        panel_seam = -8 if (x % 128) < 2 else 0
        n = (rng.random() - 0.5) * 6.0
        r = 27 + dust * 22 + salt * 14 + streak * 40 + n + panel_seam
        g = 77 - dust * 16 + salt * 10 + streak * 32 + n + panel_seam
        b = 51 - dust * 14 + salt * 12 + streak * 28 + n + panel_seam
        g_px[x, y] = (
            max(10, min(255, int(r))),
            max(18, min(255, int(g))),
            max(14, min(255, int(b))),
            255,
        )
p = out_dir / "enoden_green_weathered.jpg"
g_img.convert("RGB").save(p, "JPEG", quality=88)
paths["green_weathered"] = str(p)

# 4. クリーム帯テクスチャ (温かみのあるレトロクリーム + ごく薄い窓下汚れ)
c_img = Image.new("RGBA", (512, 256), (239, 227, 194, 255))
c_px = c_img.load()
for y in range(gh):
    v = y / (gh - 1)
    top_shade = max(0.0, (0.14 - v) / 0.14) * 18.0
    bot_stain = max(0.0, (v - 0.78) / 0.22) * 12.0
    for x in range(gw):
        s = 4.0 * math.sin(x * 0.11 + 0.4) * (1.0 - v * 0.4)
        n = (rng.random() - 0.5) * 4.0
        r = 239 - top_shade - bot_stain + s + n
        g = 227 - top_shade * 1.05 - bot_stain * 1.15 + s + n
        b = 194 - top_shade * 1.15 - bot_stain * 1.35 + s * 0.6 + n
        c_px[x, y] = (
            max(120, min(255, int(r))),
            max(115, min(255, int(g))),
            max(95, min(255, int(b))),
            255,
        )
p = out_dir / "enoden_cream_weathered.jpg"
c_img.convert("RGB").save(p, "JPEG", quality=88)
paths["cream_weathered"] = str(p)

# 5. 木製床板テクスチャ (305F 名物の木床)
w_img = Image.new("RGBA", (256, 512), (120, 82, 46, 255))
w_draw = ImageDraw.Draw(w_img)
plank_w = 16
for i in range(0, 256, plank_w):
    tone = rng.randint(-12, 12)
    w_draw.rectangle([i, 0, i + plank_w - 2, 511], fill=(122 + tone, 84 + tone // 2, 48 + tone // 3, 255))
    w_draw.line([(i + plank_w - 1, 0), (i + plank_w - 1, 511)], fill=(68, 44, 24, 255), width=2)
p = out_dir / "enoden_wood_floor.jpg"
w_img.convert("RGB").save(p, "JPEG", quality=85)
paths["wood_floor"] = str(p)

print(json.dumps(paths))
"""
    res = subprocess.run(
        ["uv", "run", "--offline", "--with", "pillow", "python3", "-c", helper_code, str(out_dir)],
        check=True,
        capture_output=True,
        text=True,
    )
    raw = json.loads(res.stdout.strip().splitlines()[-1])
    return {k: Path(v) for k, v in raw.items()}


def create_textured_pbr_material(
    name: str,
    image_path: Path,
    *,
    roughness: float = 0.24,
    metallic: float = 0.0,
    coat_weight: float = 0.0,
    coat_roughness: float = 0.06,
    emission_strength: float = 0.0,
    extension: str = "REPEAT",
) -> bpy.types.Material:
    """画像をパック済みの Principled BSDF マテリアルを作成する。"""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")

    img = bpy.data.images.load(str(image_path), check_existing=True)
    img.pack()

    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = img
    tex.extension = extension
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])

    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    if "Coat Weight" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
    if "Coat Roughness" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    if emission_strength > 0.0 and "Emission Color" in bsdf.inputs:
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Emission Color"])
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


# ==============================================================================
# BMesh 共通ジオメトリヘルパー
# ==============================================================================


def add_uv_box(
    bm: bmesh.types.BMesh,
    uv_layer,
    center: Vector,
    size: Vector,
    *,
    mat_idx: int = 0,
    smooth: bool = False,
) -> list[bmesh.types.BMFace]:
    """簡易ボックス投影 UV 付きの直方体を追加する。"""
    hx, hy, hz = size.x * 0.5, size.y * 0.5, size.z * 0.5
    v = [
        bm.verts.new(center + Vector((-hx, -hy, -hz))),
        bm.verts.new(center + Vector((hx, -hy, -hz))),
        bm.verts.new(center + Vector((hx, hy, -hz))),
        bm.verts.new(center + Vector((-hx, hy, -hz))),
        bm.verts.new(center + Vector((-hx, -hy, hz))),
        bm.verts.new(center + Vector((hx, -hy, hz))),
        bm.verts.new(center + Vector((hx, hy, hz))),
        bm.verts.new(center + Vector((-hx, hy, hz))),
    ]
    defs = [
        ((0, 3, 2, 1), "xy"),
        ((4, 5, 6, 7), "xy"),
        ((0, 1, 5, 4), "xz"),
        ((2, 3, 7, 6), "xz"),
        ((0, 4, 7, 3), "yz"),
        ((1, 2, 6, 5), "yz"),
    ]
    faces: list[bmesh.types.BMFace] = []
    for idxs, plane in defs:
        f = bm.faces.new(tuple(v[i] for i in idxs))
        f.material_index = mat_idx
        f.smooth = smooth
        for loop in f.loops:
            co = loop.vert.co - center
            if plane == "xy":
                loop[uv_layer].uv = (
                    (co.x / max(size.x, 1e-4)) + 0.5,
                    (co.y / max(size.y, 1e-4)) + 0.5,
                )
            elif plane == "xz":
                loop[uv_layer].uv = (
                    (co.x / max(size.x, 1e-4)) + 0.5,
                    (co.z / max(size.z, 1e-4)) + 0.5,
                )
            else:
                loop[uv_layer].uv = (
                    (co.y / max(size.y, 1e-4)) + 0.5,
                    (co.z / max(size.z, 1e-4)) + 0.5,
                )
        faces.append(f)
    return faces


def add_cylinder_between(
    bm: bmesh.types.BMesh,
    p0: Vector,
    p1: Vector,
    radius: float,
    *,
    segments: int = 10,
    mat_idx: int = 0,
    smooth: bool = True,
) -> None:
    """2点間を円筒パイプ/ロッドで接続する。"""
    vec = p1 - p0
    length = vec.length
    if length < 1e-5:
        return
    mid = (p0 + p1) * 0.5
    quat = Vector((0.0, 0.0, 1.0)).rotation_difference(vec.normalized())
    mat = Matrix.Translation(mid) @ quat.to_matrix().to_4x4()
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius,
        depth=length,
        matrix=mat,
    )
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = smooth


def add_cylinder_x(
    bm: bmesh.types.BMesh,
    center: Vector,
    radius: float,
    length: float,
    *,
    segments: int = 20,
    mat_idx: int = 0,
    smooth: bool = True,
) -> None:
    """X軸方向の円柱（車輪・車軸・コイルばね等）を追加する。"""
    mat = Matrix.Translation(center) @ Matrix.Rotation(math.pi * 0.5, 4, "Y")
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius,
        depth=length,
        matrix=mat,
    )
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = smooth


def add_cylinder_y(
    bm: bmesh.types.BMesh,
    center: Vector,
    radius: float,
    length: float,
    *,
    segments: int = 16,
    mat_idx: int = 0,
    smooth: bool = True,
) -> None:
    """Y軸方向の円柱（前照灯ベゼル・尾灯・タンク等）を追加する。"""
    mat = Matrix.Translation(center) @ Matrix.Rotation(math.pi * 0.5, 4, "X")
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius,
        depth=length,
        matrix=mat,
    )
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = smooth


def finalize_object(
    bm: bmesh.types.BMesh,
    name: str,
    materials: list[bpy.types.Material],
    *,
    auto_smooth_deg: float = 38.0,
    smooth: bool = True,
    merge_dist: float = 0.0005,
) -> bpy.types.Object:
    """BMesh からクリーンな法線・マテリアル付き Mesh Object を作成する。"""
    if merge_dist > 0.0 and len(bm.verts) > 0:
        bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=merge_dist)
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
    for mat in materials:
        mesh.materials.append(mat)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


# ==============================================================================
# 車体シェル (湘南顔 2枚窓・窓開口付き実体壁・屋根・ゴールド帯・ドア)
# ==============================================================================


def _nose_profile_xy(t: float, nose_sign: float) -> tuple[float, float]:
    """湘南顔のゆるやかな流線型フロント平面曲線 (t in [-1, 1], nose_sign = -1 front / +1 rear)。"""
    x = t * HALF_W
    # 中央をわずかに前へ出し、両肩を滑らかにアール成形 (0.36m 曲線)
    bow = 0.16 * (1.0 - t * t)
    corner = 0.24 * (max(0.0, abs(t) - 0.72) / 0.28) ** 2.1
    y_abs = (CAR_OUTER_Y - 0.22) + bow - corner
    return x, nose_sign * y_abs


def _build_band_strip(
    bm: bmesh.types.BMesh,
    uv_layer,
    x: float,
    y0: float,
    y1: float,
    z0: float,
    z1: float,
    thickness: float,
    side_sign: float,
    mat_idx: int,
    *,
    u_scale: float = 0.32,
) -> None:
    """側壁の1パネル (窓開口の外側・上下ピラー・ドア等) を厚み付きで生成する。"""
    x_out = side_sign * x
    x_in = side_sign * (x - thickness)
    cx = (x_out + x_in) * 0.5
    cy = (y0 + y1) * 0.5
    cz = (z0 + z1) * 0.5
    sx = abs(x_out - x_in)
    sy = abs(y1 - y0)
    sz = abs(z1 - z0)
    if sy < 1e-4 or sz < 1e-4:
        return
    faces = add_uv_box(bm, uv_layer, Vector((cx, cy, cz)), Vector((sx, sy, sz)), mat_idx=mat_idx)
    # 側面の UV を車体全長方向へ連続マッピングしてテクスチャ流れを整える
    for f in faces:
        if abs(f.normal.x) > 0.7:
            for loop in f.loops:
                co = loop.vert.co
                u = (co.y + CAR_OUTER_Y) * u_scale
                # Blender 画像テクスチャは v=1 が上、v=0 が下
                v = (co.z - z0) / max(sz, 1e-4)
                loop[uv_layer].uv = (u, v)


def _build_shonan_nose(
    bm_body: bmesh.types.BMesh,
    uv_body,
    bm_win: bmesh.types.BMesh,
    uv_win,
    bm_trim: bmesh.types.BMesh,
    uv_trim,
    nose_sign: float,
    *,
    mat_green: int,
    mat_cream: int,
    mat_gold: int,
    mat_rubber: int,
    mat_chrome: int,
    mat_dark: int,
    mat_glass: int,
) -> None:
    """丸みのある湘南顔2枚窓フロント/リアフェースをロフト生成する。"""
    segs = 18
    t_vals = [-1.0 + 2.0 * i / segs for i in range(segs + 1)]

    def add_curved_band(
        z0: float,
        z1: float,
        r0: float,
        r1: float,
        mat_idx: int = mat_green,
        *,
        u_v_mode: str = "band",
    ) -> None:
        rings_out = []
        rings_in = []
        inset = 0.08
        for t in t_vals:
            x, y = _nose_profile_xy(t, nose_sign)
            y0 = y + nose_sign * r0
            y1 = y + nose_sign * r1
            vo0 = bm_body.verts.new(Vector((x, y0, z0)))
            vo1 = bm_body.verts.new(Vector((x, y1, z1)))
            vi0 = bm_body.verts.new(Vector((x * 0.94, y0 - nose_sign * inset, z0)))
            vi1 = bm_body.verts.new(Vector((x * 0.94, y1 - nose_sign * inset, z1)))
            rings_out.append((vo0, vo1, (t + 1.0) * 0.5))
            rings_in.append((vi0, vi1))
        for i in range(segs):
            o00, o01, u0 = rings_out[i]
            o10, o11, u1 = rings_out[i + 1]
            i00, i01 = rings_in[i]
            i10, i11 = rings_in[i + 1]
            if nose_sign < 0:
                f_out = bm_body.faces.new((o00, o10, o11, o01))
                f_in = bm_body.faces.new((i10, i00, i01, i11))
                f_bot = bm_body.faces.new((i00, i10, o10, o00))
                f_top = bm_body.faces.new((o01, o11, i11, i01))
            else:
                f_out = bm_body.faces.new((o10, o00, o01, o11))
                f_in = bm_body.faces.new((i00, i10, i11, i01))
                f_bot = bm_body.faces.new((o00, o10, i10, i00))
                f_top = bm_body.faces.new((i01, i11, o11, o01))
            for f in (f_out, f_in, f_bot, f_top):
                f.material_index = mat_idx
                f.smooth = True
            for loop in f_out.loops:
                co = loop.vert.co
                u = u0 if abs(co.x - o00.co.x) < 1e-4 else u1
                v = 0.0 if abs(co.z - z0) < 1e-4 else 1.0
                if u_v_mode == "full":
                    v = (co.z - BODY_BOTTOM_Z) / (CREAM_TOP_Z - BODY_BOTTOM_Z)
                loop[uv_body].uv = (u, v)

    # 下部グリーン面板 (ごくわずかな後退テーパーなし、頑丈なスカート上端まで)
    add_curved_band(BODY_BOTTOM_Z, STRIPE_Z0, 0.0, 0.0)
    # 細ゴールド帯
    add_curved_band(STRIPE_Z0, STRIPE_Z1, 0.008, 0.008, mat_gold)
    # 上部クリーム帯 (窓をくり抜いた形状にするため、窓下帯・上幕板帯・左右ピラー・中央ピラーで構成)
    add_curved_band(STRIPE_Z1, WIN_Z0 + 0.02, 0.0, -0.012, mat_cream)
    add_curved_band(WIN_Z1 + 0.04, CANTRAIL_TOP_Z, -0.06, -0.085, mat_cream)
    # 額縁グリーン上縁
    add_curved_band(CANTRAIL_TOP_Z, CANTRAIL_TOP_Z + 0.06, -0.085, -0.105, mat_green)

    # 湘南顔の窓上〜屋根先丸み帽 (おでこ)
    brow_steps = 6
    brow_rings = []
    for k in range(brow_steps + 1):
        ang = (k / brow_steps) * math.pi * 0.5
        z_b = CANTRAIL_TOP_Z + 0.06 + math.sin(ang) * (ROOF_PEAK_Z - CANTRAIL_TOP_Z - 0.06)
        r_b = -0.105 - (1.0 - math.cos(ang)) * 0.56
        ring = []
        for t in t_vals:
            x, y = _nose_profile_xy(t, nose_sign)
            # 屋根幅は上へ行くほどわずかに丸まる
            x_s = x * (1.0 - 0.08 * (1.0 - math.cos(ang)))
            ring.append(bm_body.verts.new(Vector((x_s, y + nose_sign * r_b, z_b))))
        brow_rings.append(ring)
    for k in range(brow_steps):
        for i in range(segs):
            v00, v10 = brow_rings[k][i], brow_rings[k][i + 1]
            v11, v01 = brow_rings[k + 1][i + 1], brow_rings[k + 1][i]
            f = bm_body.faces.new((v00, v10, v11, v01) if nose_sign < 0 else (v10, v00, v01, v11))
            f.material_index = mat_green if k < 2 else mat_cream
            f.smooth = True

    # 左右コーナーピラー & 中央ピラー (湘南顔2枚窓)
    for t0, t1 in [(-1.0, -0.78), (-0.06, 0.06), (0.78, 1.0)]:
        sub_segs = 4
        ts = [t0 + (t1 - t0) * j / sub_segs for j in range(sub_segs + 1)]
        col_out = []
        col_in = []
        for t in ts:
            x, y = _nose_profile_xy(t, nose_sign)
            vo0 = bm_body.verts.new(Vector((x, y - nose_sign * 0.012, WIN_Z0 + 0.02)))
            vo1 = bm_body.verts.new(Vector((x, y - nose_sign * 0.06, WIN_Z1 + 0.04)))
            vi0 = bm_body.verts.new(Vector((x * 0.94, y - nose_sign * 0.09, WIN_Z0 + 0.02)))
            vi1 = bm_body.verts.new(Vector((x * 0.94, y - nose_sign * 0.13, WIN_Z1 + 0.04)))
            col_out.append((vo0, vo1))
            col_in.append((vi0, vi1))
        for j in range(sub_segs):
            o00, o01 = col_out[j]
            o10, o11 = col_out[j + 1]
            i00, i01 = col_in[j]
            i10, i11 = col_in[j + 1]
            if nose_sign < 0:
                quads = [
                    (o00, o10, o11, o01),
                    (i10, i00, i01, i11),
                ]
                if j == 0:
                    quads.append((o00, o01, i01, i00))
                if j == sub_segs - 1:
                    quads.append((i10, i11, o11, o10))
            else:
                quads = [
                    (o10, o00, o01, o11),
                    (i00, i10, i11, i01),
                ]
                if j == 0:
                    quads.append((i00, i01, o01, o00))
                if j == sub_segs - 1:
                    quads.append((o10, o11, i11, i10))
            for q in quads:
                try:
                    f = bm_body.faces.new(q)
                    f.material_index = mat_cream
                    f.smooth = True
                except ValueError:
                    pass

    # 2枚窓ガラス & ゴムガスケット枠 & ワイパー
    for side in (-1, 1):
        t_a = 0.075 if side > 0 else -0.77
        t_b = 0.77 if side > 0 else -0.075
        w_segs = 6
        ws = [t_a + (t_b - t_a) * j / w_segs for j in range(w_segs + 1)]
        w_ring = []
        for t in ws:
            x, y = _nose_profile_xy(t, nose_sign)
            v0 = bm_win.verts.new(Vector((x, y - nose_sign * 0.042, WIN_Z0 + 0.04)))
            v1 = bm_win.verts.new(Vector((x, y - nose_sign * 0.085, WIN_Z1 + 0.02)))
            w_ring.append((v0, v1))
        for j in range(w_segs):
            v00, v01 = w_ring[j]
            v10, v11 = w_ring[j + 1]
            f = bm_win.faces.new((v00, v10, v11, v01) if nose_sign < 0 else (v10, v00, v01, v11))
            f.material_index = mat_glass
            f.smooth = True
            for loop in f.loops:
                loop[uv_win].uv = (0.5, 0.5)

        # ゴム枠上下 & 左右
        xa, ya = _nose_profile_xy(t_a, nose_sign)
        xb, yb = _nose_profile_xy(t_b, nose_sign)
        xm, ym = _nose_profile_xy((t_a + t_b) * 0.5, nose_sign)
        add_cylinder_between(
            bm_trim,
            Vector((xa, ya - nose_sign * 0.036, WIN_Z0 + 0.04)),
            Vector((xb, yb - nose_sign * 0.036, WIN_Z0 + 0.04)),
            0.022,
            segments=8,
            mat_idx=mat_rubber,
        )
        add_cylinder_between(
            bm_trim,
            Vector((xa, ya - nose_sign * 0.078, WIN_Z1 + 0.02)),
            Vector((xb, yb - nose_sign * 0.078, WIN_Z1 + 0.02)),
            0.022,
            segments=8,
            mat_idx=mat_rubber,
        )
        add_cylinder_between(
            bm_trim,
            Vector((xa, ya - nose_sign * 0.036, WIN_Z0 + 0.04)),
            Vector((xa, ya - nose_sign * 0.078, WIN_Z1 + 0.02)),
            0.022,
            segments=8,
            mat_idx=mat_rubber,
        )
        add_cylinder_between(
            bm_trim,
            Vector((xb, yb - nose_sign * 0.036, WIN_Z0 + 0.04)),
            Vector((xb, yb - nose_sign * 0.078, WIN_Z1 + 0.02)),
            0.022,
            segments=8,
            mat_idx=mat_rubber,
        )
        # ワイパーブレード
        wp_base = Vector((xm, ym - nose_sign * 0.015, WIN_Z0 + 0.015))
        wp_tip = Vector((xm + side * 0.24, ym - nose_sign * 0.048, WIN_Z0 + 0.44))
        add_cylinder_between(bm_trim, wp_base, wp_tip, 0.010, segments=6, mat_idx=mat_dark)

    # 中央丸型ヘッドライトの流線型ハウジング & クロームリング (発光レンズを遮蔽しないよう背面オフセット)
    hl_y = nose_sign * (CAR_OUTER_Y - 0.14)
    hl_z = 3.16
    add_cylinder_y(
        bm_trim,
        Vector((0.0, hl_y - nose_sign * 0.13, hl_z)),
        0.165,
        0.36,
        segments=22,
        mat_idx=mat_green,
    )
    add_cylinder_y(
        bm_trim,
        Vector((0.0, hl_y + nose_sign * 0.04, hl_z)),
        0.158,
        0.04,
        segments=22,
        mat_idx=mat_chrome,
    )

    # 下部スカート & 排障器 (カウキャッチャー) 枠 & 前面手すり
    skirt_y = nose_sign * (CAR_OUTER_Y - 0.19)
    add_uv_box(
        bm_trim, uv_trim, Vector((0.0, skirt_y, 0.62)), Vector((1.72, 0.18, 0.30)), mat_idx=mat_dark
    )
    add_uv_box(
        bm_trim,
        uv_trim,
        Vector((0.0, skirt_y + nose_sign * 0.09, 0.78)),
        Vector((1.95, 0.14, 0.09)),
        mat_idx=mat_dark,
    )
    # ジャンパ栓 & ステップ手すり (尾灯と干渉しない内側位置 x=±0.58)
    for side in (-1, 1):
        _, hy_rail = _nose_profile_xy(side * 0.48, nose_sign)
        add_cylinder_between(
            bm_trim,
            Vector((side * 0.58, hy_rail + nose_sign * 0.025, 0.85)),
            Vector((side * 0.58, hy_rail + nose_sign * 0.025, 1.58)),
            0.014,
            segments=8,
            mat_idx=mat_chrome,
        )
        # 尾灯ベゼル枠 (手すりの外側 x=±0.86)
        _, wy = _nose_profile_xy(side * 0.72, nose_sign)
        add_cylinder_y(
            bm_trim,
            Vector((side * 0.86, wy + nose_sign * 0.008, 1.24)),
            0.076,
            0.045,
            segments=16,
            mat_idx=mat_chrome,
        )

    # 密着連結器 (Shibata coupler)
    c_base = nose_sign * (CAR_OUTER_Y - 0.12)
    c_mid = nose_sign * (CAR_OUTER_Y + 0.16)
    c_head = nose_sign * (COUPLER_TIP_Y - 0.08)
    add_uv_box(
        bm_trim,
        uv_trim,
        Vector((0.0, (c_base + c_mid) * 0.5, 0.68)),
        Vector((0.20, abs(c_mid - c_base), 0.16)),
        mat_idx=mat_dark,
    )
    add_uv_box(
        bm_trim, uv_trim, Vector((0.0, c_head, 0.68)), Vector((0.36, 0.22, 0.28)), mat_idx=mat_dark
    )


def _build_car_body(
    bm_body: bmesh.types.BMesh,
    uv_body,
    bm_win: bmesh.types.BMesh,
    uv_win,
    bm_trim: bmesh.types.BMesh,
    uv_trim,
    bm_roof: bmesh.types.BMesh,
    uv_roof,
    car_sign: float,
    *,
    mat_green: int,
    mat_cream: int,
    mat_gold: int,
    mat_rubber: int,
    mat_chrome: int,
    mat_dark: int,
    mat_glass: int,
    mat_roof_canvas: int,
    mat_ac: int,
) -> None:
    """1両分の側壁・ドア・2連窓・妻面・アーチ屋根・屋上空調・ベンチレータを生成する。"""
    y_outer = car_sign * (CAR_OUTER_Y - 0.22)
    y_inner = car_sign * CAR_INNER_Y
    y_min = min(y_outer, y_inner)
    y_max = max(y_outer, y_inner)
    car_len = y_max - y_min
    car_cy = (y_min + y_max) * 0.5
    wall_t = 0.085

    # 左右側壁
    for side in (-1.0, 1.0):
        # 1. 下部グリーンパネル (全通し)
        _build_band_strip(
            bm_body,
            uv_body,
            HALF_W,
            y_min,
            y_max,
            BODY_BOTTOM_Z,
            STRIPE_Z0,
            wall_t,
            side,
            mat_green,
        )
        # 2. ゴールド細帯
        _build_band_strip(
            bm_body,
            uv_body,
            HALF_W + 0.006,
            y_min,
            y_max,
            STRIPE_Z0,
            STRIPE_Z1,
            0.020,
            side,
            mat_gold,
        )
        # 3. クリーム下部帯 (帯上端〜窓下)
        _build_band_strip(
            bm_body, uv_body, HALF_W, y_min, y_max, STRIPE_Z1, WIN_Z0, wall_t, side, mat_cream
        )
        # 4. クリーム上部幕板 (窓上〜雨樋)
        _build_band_strip(
            bm_body, uv_body, HALF_W, y_min, y_max, WIN_Z1, CREAM_TOP_Z, wall_t, side, mat_cream
        )
        # 5. 上縁グリーン帯 & 雨樋モール
        _build_band_strip(
            bm_body,
            uv_body,
            HALF_W,
            y_min,
            y_max,
            CREAM_TOP_Z,
            CANTRAIL_TOP_Z,
            wall_t,
            side,
            mat_green,
        )
        _build_band_strip(
            bm_trim,
            uv_trim,
            HALF_W + 0.022,
            y_min,
            y_max,
            CANTRAIL_TOP_Z - 0.015,
            CANTRAIL_TOP_Z + 0.022,
            0.04,
            side,
            mat_cream,
        )

        # 窓・扉ゾーンの座標を絶対値 -> 実際の符号付き区間へ展開
        openings: list[tuple[float, float, str]] = []
        for a, b in WINDOW_ZONES:
            ya, yb = sorted((car_sign * a, car_sign * b))
            openings.append((ya, yb, "win"))
        for a, b in DOOR_ZONES:
            ya, yb = sorted((car_sign * a, car_sign * b))
            openings.append((ya, yb, "door"))
        openings.sort(key=lambda item: item[0])

        cursor = y_min
        for ya, yb, kind in openings:
            if ya > cursor + 0.005:
                # 窓・扉の間のピラー (クリーム)
                _build_band_strip(
                    bm_body, uv_body, HALF_W, cursor, ya, WIN_Z0, WIN_Z1, wall_t, side, mat_cream
                )
            if kind == "win":
                # 透明ガラス
                x_g = side * (HALF_W - 0.035)
                faces = add_uv_box(
                    bm_win,
                    uv_win,
                    Vector((x_g, (ya + yb) * 0.5, (WIN_Z0 + WIN_Z1) * 0.5)),
                    Vector((0.014, yb - ya - 0.03, WIN_Z1 - WIN_Z0 - 0.03)),
                    mat_idx=mat_glass,
                )
                for f in faces:
                    f.smooth = False
                # 窓アルミサッシ枠 (外周 + 連窓中桟)
                frame_x = side * (HALF_W - 0.016)
                for z_bar in (WIN_Z0 + 0.016, WIN_Z1 - 0.016):
                    add_uv_box(
                        bm_trim,
                        uv_trim,
                        Vector((frame_x, (ya + yb) * 0.5, z_bar)),
                        Vector((0.036, yb - ya, 0.028)),
                        mat_idx=mat_rubber,
                    )
                for y_bar in (ya + 0.016, yb - 0.016):
                    add_uv_box(
                        bm_trim,
                        uv_trim,
                        Vector((frame_x, y_bar, (WIN_Z0 + WIN_Z1) * 0.5)),
                        Vector((0.036, 0.028, WIN_Z1 - WIN_Z0)),
                        mat_idx=mat_rubber,
                    )
                if (yb - ya) > 1.0:
                    # 2連サッシの縦中桟 + 上段開閉桟
                    add_uv_box(
                        bm_trim,
                        uv_trim,
                        Vector((frame_x, (ya + yb) * 0.5, (WIN_Z0 + WIN_Z1) * 0.5)),
                        Vector((0.032, 0.042, WIN_Z1 - WIN_Z0)),
                        mat_idx=mat_chrome,
                    )
                    add_uv_box(
                        bm_trim,
                        uv_trim,
                        Vector((frame_x, (ya + yb) * 0.5, WIN_Z1 - 0.19)),
                        Vector((0.024, yb - ya - 0.04, 0.022)),
                        mat_idx=mat_chrome,
                    )
            else:
                # 両開きレトロ客用扉 (わずかに引っ込んだ立体感 + 扉ガラス2枚)
                d_mid = (ya + yb) * 0.5
                d_in = HALF_W - 0.032
                _build_band_strip(
                    bm_body,
                    uv_body,
                    d_in,
                    ya,
                    yb,
                    BODY_BOTTOM_Z + 0.04,
                    STRIPE_Z0,
                    0.045,
                    side,
                    mat_green,
                )
                _build_band_strip(
                    bm_body,
                    uv_body,
                    d_in + 0.005,
                    ya,
                    yb,
                    STRIPE_Z0,
                    STRIPE_Z1,
                    0.02,
                    side,
                    mat_gold,
                )
                _build_band_strip(
                    bm_body, uv_body, d_in, ya, yb, STRIPE_Z1, WIN_Z0 + 0.04, 0.045, side, mat_cream
                )
                _build_band_strip(
                    bm_body,
                    uv_body,
                    d_in,
                    ya,
                    yb,
                    WIN_Z1 - 0.04,
                    CREAM_TOP_Z - 0.04,
                    0.045,
                    side,
                    mat_cream,
                )
                # 扉中央ゴム合わせ目
                add_uv_box(
                    bm_trim,
                    uv_trim,
                    Vector((side * (d_in + 0.008), d_mid, (BODY_BOTTOM_Z + CREAM_TOP_Z) * 0.5)),
                    Vector((0.026, 0.036, CREAM_TOP_Z - BODY_BOTTOM_Z - 0.08)),
                    mat_idx=mat_rubber,
                )
                # 左右の扉窓
                for d_pair in ((ya + 0.07, d_mid - 0.07), (d_mid + 0.07, yb - 0.07)):
                    dy0, dy1 = d_pair
                    add_uv_box(
                        bm_win,
                        uv_win,
                        Vector((side * (d_in - 0.005), (dy0 + dy1) * 0.5, (WIN_Z0 + WIN_Z1) * 0.5)),
                        Vector((0.012, dy1 - dy0 - 0.02, WIN_Z1 - WIN_Z0 - 0.10)),
                        mat_idx=mat_glass,
                    )
                    # 扉左右ピラー
                    _build_band_strip(
                        bm_body,
                        uv_body,
                        d_in,
                        dy0 - 0.07,
                        dy0,
                        WIN_Z0 + 0.04,
                        WIN_Z1 - 0.04,
                        0.045,
                        side,
                        mat_cream,
                    )
                    _build_band_strip(
                        bm_body,
                        uv_body,
                        d_in,
                        dy1,
                        dy1 + 0.07,
                        WIN_Z0 + 0.04,
                        WIN_Z1 - 0.04,
                        0.045,
                        side,
                        mat_cream,
                    )
                    add_uv_box(
                        bm_trim,
                        uv_trim,
                        Vector((side * (d_in + 0.004), (dy0 + dy1) * 0.5, WIN_Z0 + 0.04)),
                        Vector((0.028, dy1 - dy0, 0.024)),
                        mat_idx=mat_rubber,
                    )
                    add_uv_box(
                        bm_trim,
                        uv_trim,
                        Vector((side * (d_in + 0.004), (dy0 + dy1) * 0.5, WIN_Z1 - 0.04)),
                        Vector((0.028, dy1 - dy0, 0.024)),
                        mat_idx=mat_rubber,
                    )
                # ステップ縁金属プレート
                add_uv_box(
                    bm_trim,
                    uv_trim,
                    Vector((side * (HALF_W + 0.004), d_mid, BODY_BOTTOM_Z + 0.02)),
                    Vector((0.05, yb - ya, 0.03)),
                    mat_idx=mat_chrome,
                )
            cursor = yb

        if y_max > cursor + 0.005:
            _build_band_strip(
                bm_body, uv_body, HALF_W, cursor, y_max, WIN_Z0, WIN_Z1, wall_t, side, mat_cream
            )

    # 連接側妻壁 (左右のみ、中央は貫通路 1.0m 開口)
    for side in (-1.0, 1.0):
        add_uv_box(
            bm_body,
            uv_body,
            Vector((side * 0.85, y_inner, (BODY_BOTTOM_Z + STRIPE_Z0) * 0.5)),
            Vector((0.70, 0.09, STRIPE_Z0 - BODY_BOTTOM_Z)),
            mat_idx=mat_green,
        )
        add_uv_box(
            bm_body,
            uv_body,
            Vector((side * 0.85, y_inner, (STRIPE_Z1 + CANTRAIL_TOP_Z) * 0.5)),
            Vector((0.70, 0.09, CANTRAIL_TOP_Z - STRIPE_Z1)),
            mat_idx=mat_cream,
        )
    add_uv_box(
        bm_body,
        uv_body,
        Vector((0.0, y_inner, 2.75)),
        Vector((1.05, 0.09, 0.42)),
        mat_idx=mat_cream,
    )

    # ------------------------------------------------------------------
    # アーチ屋根 (滑らかな14分割円弧断面 — 湘南顔おでこ角からの飛び出しを防止)
    # ------------------------------------------------------------------
    arc_segs = 14
    roof_y0 = y_min + (0.28 if car_sign < 0 else 0.0)
    roof_y1 = y_max - (0.28 if car_sign > 0 else 0.0)
    roof_ring_a = []
    roof_ring_b = []
    for k in range(arc_segs + 1):
        u = k / arc_segs
        ang = (u - 0.5) * math.pi  # -pi/2 .. +pi/2
        x = math.sin(ang) * (HALF_W - 0.005)
        z = CANTRAIL_TOP_Z + (math.cos(ang) ** 0.72) * (ROOF_PEAK_Z - CANTRAIL_TOP_Z)
        roof_ring_a.append((bm_roof.verts.new(Vector((x, roof_y0, z))), u))
        roof_ring_b.append((bm_roof.verts.new(Vector((x, roof_y1, z))), u))
    for k in range(arc_segs):
        va0, ua0 = roof_ring_a[k]
        va1, ua1 = roof_ring_a[k + 1]
        vb1, _ = roof_ring_b[k + 1]
        vb0, _ = roof_ring_b[k]
        f = bm_roof.faces.new((va0, va1, vb1, vb0))
        f.material_index = mat_roof_canvas
        f.smooth = True
        f.loops[0][uv_roof].uv = (ua0, 0.0)
        f.loops[1][uv_roof].uv = (ua1, 0.0)
        f.loops[2][uv_roof].uv = (ua1, 1.0)
        f.loops[3][uv_roof].uv = (ua0, 1.0)
    # 連接側屋根断面キャップ
    cap_verts = [v for v, _ in (roof_ring_a if car_sign > 0 else roof_ring_b)]
    if car_sign < 0:
        cap_verts = list(reversed(cap_verts))
    f_cap = bm_roof.faces.new(cap_verts)
    f_cap.material_index = mat_roof_canvas

    # 屋上ランボード (歩み板)
    for side in (-0.82, 0.82):
        add_uv_box(
            bm_roof,
            uv_roof,
            Vector((side, car_cy, 3.60)),
            Vector((0.18, car_len - 1.2, 0.045)),
            mat_idx=mat_dark,
        )

    # 屋上空調装置 (AU 集中冷房キセ + ルーバー + 2連ファン)
    ac_y = car_sign * 6.8
    add_uv_box(
        bm_roof, uv_roof, Vector((0.0, ac_y, 3.84)), Vector((1.56, 3.20, 0.34)), mat_idx=mat_ac
    )
    add_uv_box(
        bm_roof, uv_roof, Vector((0.0, ac_y, 4.02)), Vector((1.42, 3.04, 0.06)), mat_idx=mat_ac
    )
    for fy in (-0.80, 0.80):
        add_cylinder_x_z = Matrix.Translation(Vector((0.0, ac_y + fy, 4.055)))
        res = bmesh.ops.create_cone(
            bm_roof,
            cap_ends=True,
            cap_tris=False,
            segments=18,
            radius1=0.46,
            radius2=0.44,
            depth=0.045,
            matrix=add_cylinder_x_z,
        )
        for vert in res["verts"]:
            for f in vert.link_faces:
                f.material_index = mat_dark
                f.smooth = True
    # 側面ルーバー桟
    for side in (-0.79, 0.79):
        for k in range(5):
            lz = 3.74 + k * 0.046
            add_uv_box(
                bm_roof,
                uv_roof,
                Vector((side, ac_y, lz)),
                Vector((0.03, 2.75, 0.018)),
                mat_idx=mat_dark,
            )

    # グローブ型ベンチレータ (空調前後)
    vent_ys = (car_sign * 9.8, car_sign * 4.2) if car_sign > 0 else (car_sign * 9.8,)
    for vy in vent_ys:
        add_uv_box(
            bm_roof, uv_roof, Vector((0.0, vy, 3.81)), Vector((0.52, 0.48, 0.20)), mat_idx=mat_ac
        )
        add_uv_box(
            bm_roof,
            uv_roof,
            Vector((0.0, vy, 3.93)),
            Vector((0.64, 0.56, 0.06)),
            mat_idx=mat_roof_canvas,
        )

    # 床下機器ボックス & ブレーキエアタンク
    for eq_y, eq_l, eq_w, eq_h in [
        (car_sign * 4.4, 1.85, 1.75, 0.46),
        (car_sign * 9.6, 1.35, 1.60, 0.40),
    ]:
        add_uv_box(
            bm_trim,
            uv_trim,
            Vector((0.0, eq_y, 0.56)),
            Vector((eq_w, eq_l, eq_h)),
            mat_idx=mat_dark,
        )
    add_cylinder_y(
        bm_trim, Vector((0.52, car_sign * 2.5, 0.55)), 0.18, 1.35, segments=14, mat_idx=mat_dark
    )
    add_cylinder_y(
        bm_trim, Vector((-0.52, car_sign * 2.5, 0.55)), 0.18, 1.35, segments=14, mat_idx=mat_dark
    )


def _build_interior(
    bm_int: bmesh.types.BMesh,
    uv_int,
    bm_light: bmesh.types.BMesh,
    uv_light,
    car_sign: float,
    *,
    mat_wood: int,
    mat_seat: int,
    mat_steel: int,
    mat_strap: int,
    mat_cream: int,
    mat_light: int,
) -> None:
    """木製床・ロングシート・立席ポール・つり革・天井蛍光灯の車内空間を生成する。"""
    y0, y1 = sorted((car_sign * CAR_INNER_Y, car_sign * (CAR_OUTER_Y - 0.52)))
    length = y1 - y0
    cy = (y0 + y1) * 0.5

    # 305F 名物の木板フロア
    add_uv_box(
        bm_int,
        uv_int,
        Vector((0.0, cy, FLOOR_Z - 0.08)),
        Vector((2.24, length, 0.16)),
        mat_idx=mat_wood,
    )

    # 内張天井
    add_uv_box(
        bm_int,
        uv_int,
        Vector((0.0, cy, 3.30)),
        Vector((1.95, length - 0.2, 0.06)),
        mat_idx=mat_cream,
    )

    # 左右ロングシート (扉の隙間を避けて配置)
    seat_spans = ((1.0, 2.55), (4.20, 7.95), (9.55, 10.65))
    for side in (-1.0, 1.0):
        for a, b in seat_spans:
            sa, sb = sorted((car_sign * a, car_sign * b))
            sl = sb - sa
            scy = (sa + sb) * 0.5
            # 座面 & 背もたれ
            add_uv_box(
                bm_int,
                uv_int,
                Vector((side * 0.88, scy, FLOOR_Z + 0.36)),
                Vector((0.46, sl, 0.14)),
                mat_idx=mat_seat,
            )
            add_uv_box(
                bm_int,
                uv_int,
                Vector((side * 1.06, scy, FLOOR_Z + 0.68)),
                Vector((0.12, sl, 0.54)),
                mat_idx=mat_seat,
            )
            # 座席端パイプ
            for end_y in (sa + 0.04, sb - 0.04):
                add_cylinder_between(
                    bm_int,
                    Vector((side * 0.68, end_y, FLOOR_Z)),
                    Vector((side * 0.68, end_y, 3.28)),
                    0.018,
                    segments=8,
                    mat_idx=mat_steel,
                )

        # つり革レール & つり革リング (外から窓越しにシルエットが映る！)
        rail_x = side * 0.54
        add_cylinder_between(
            bm_int,
            Vector((rail_x, y0 + 0.5, 2.66)),
            Vector((rail_x, y1 - 0.6, 2.66)),
            0.013,
            segments=8,
            mat_idx=mat_steel,
        )
        n_straps = 14
        for i in range(n_straps):
            sy = y0 + 0.8 + i * ((length - 1.7) / max(1, n_straps - 1))
            add_uv_box(
                bm_int,
                uv_int,
                Vector((rail_x, sy, 2.55)),
                Vector((0.018, 0.024, 0.16)),
                mat_idx=mat_strap,
            )
            add_uv_box(
                bm_int,
                uv_int,
                Vector((rail_x, sy, 2.43)),
                Vector((0.022, 0.085, 0.085)),
                mat_idx=mat_strap,
            )

    # 天井の暖色蛍光灯ストリップ (InteriorLight)
    for side in (-0.34, 0.34):
        add_uv_box(
            bm_light,
            uv_light,
            Vector((side, cy, 3.24)),
            Vector((0.11, length - 1.6, 0.045)),
            mat_idx=0,
        )


def _build_bogie(
    bm_bogie: bmesh.types.BMesh,
    uv_bogie,
    center_y: float,
    *,
    is_jakobs: bool,
    mat_dark: int,
    mat_wheel_tread: int,
    mat_spring: int,
) -> None:
    """狭軌 1.067m の詳細台車 (車輪踏面厳密接地 z=0.000m, 台車枠・軸箱・コイルばね・枕梁) を生成する。"""
    wb = 0.825  # 軸距 1.65m
    axle_ys = (center_y - wb, center_y + wb)

    for ay in axle_ys:
        # 車軸
        add_cylinder_x(
            bm_bogie,
            Vector((0.0, ay, WHEEL_RADIUS)),
            0.075,
            GAUGE + 0.34,
            segments=14,
            mat_idx=mat_dark,
        )
        for side in (-1.0, 1.0):
            wx = side * HALF_GAUGE
            # 車輪踏面 (底面 z = WHEEL_RADIUS - WHEEL_RADIUS = 0.0000m!)
            add_cylinder_x(
                bm_bogie,
                Vector((wx, ay, WHEEL_RADIUS)),
                WHEEL_RADIUS,
                WHEEL_WIDTH,
                segments=26,
                mat_idx=mat_wheel_tread,
            )
            # 内側フランジ
            fx = wx - side * (WHEEL_WIDTH * 0.5 + 0.015)
            add_cylinder_x(
                bm_bogie,
                Vector((fx, ay, WHEEL_RADIUS)),
                WHEEL_RADIUS + 0.025,
                0.028,
                segments=24,
                mat_idx=mat_wheel_tread,
            )
            # 輪心プレート (黒塗装)
            add_cylinder_x(
                bm_bogie,
                Vector((wx + side * 0.015, ay, WHEEL_RADIUS)),
                WHEEL_RADIUS * 0.78,
                WHEEL_WIDTH * 0.85,
                segments=20,
                mat_idx=mat_dark,
            )
            # 軸箱
            ax_x = side * (HALF_GAUGE + 0.24)
            add_uv_box(
                bm_bogie,
                uv_bogie,
                Vector((ax_x, ay, WHEEL_RADIUS + 0.02)),
                Vector((0.20, 0.26, 0.26)),
                mat_idx=mat_dark,
            )

    # 台車側枠 & コイルばね
    frame_len = 2.28 if is_jakobs else 2.15
    for side in (-1.0, 1.0):
        fx = side * (HALF_GAUGE + 0.25)
        add_uv_box(
            bm_bogie,
            uv_bogie,
            Vector((fx, center_y, 0.55)),
            Vector((0.16, frame_len, 0.20)),
            mat_idx=mat_dark,
        )
        # 枕ばね (2連コイルばね表現)
        for sy in (-0.16, 0.16):
            mat_s = Matrix.Translation(Vector((fx, center_y + sy, 0.67)))
            res = bmesh.ops.create_cone(
                bm_bogie,
                cap_ends=True,
                cap_tris=False,
                segments=14,
                radius1=0.095,
                radius2=0.095,
                depth=0.22,
                matrix=mat_s,
            )
            for vert in res["verts"]:
                for f in vert.link_faces:
                    f.material_index = mat_spring
                    f.smooth = True

    # 枕梁 (ボルスタ) & 主電動機ハウジング
    add_uv_box(
        bm_bogie,
        uv_bogie,
        Vector((0.0, center_y, 0.68)),
        Vector((1.55, 0.52, 0.24)),
        mat_idx=mat_dark,
    )
    add_cylinder_x(
        bm_bogie, Vector((0.0, center_y - 0.36, 0.44)), 0.20, 0.72, segments=14, mat_idx=mat_dark
    )


def _build_bellows(
    bm_bellows: bmesh.types.BMesh,
    uv_bellows,
    *,
    mat_rubber: int,
) -> None:
    """連接部の蛇腹貫通幌 (プリーツ10段) を生成する。"""
    n_pleats = 9
    y0, y1 = -0.48, 0.48
    for i in range(n_pleats):
        py = y0 + (y1 - y0) * (i + 0.5) / n_pleats
        scale = 1.0 if i % 2 == 0 else 0.93
        add_uv_box(
            bm_bellows,
            uv_bellows,
            Vector((0.0, py, 2.02)),
            Vector((2.04 * scale, 0.095, 2.42 * scale)),
            mat_idx=mat_rubber,
        )
        # 上部丸屋根幌
        add_uv_box(
            bm_bellows,
            uv_bellows,
            Vector((0.0, py, 3.28)),
            Vector((1.72 * scale, 0.095, 0.28 * scale)),
            mat_idx=mat_rubber,
        )


def _build_diamond_pantograph(
    bm_panto: bmesh.types.BMesh,
    uv_panto,
    center_y: float,
    *,
    mat_steel: int,
    mat_insulator: int,
    mat_copper: int,
) -> None:
    """クラシックな菱形パンタグラフを生成 (摺板上面厳密 y_gltf = z_blender = 5.150m)。"""
    base_z = 3.74
    top_z = PANTO_TOP_Z - 0.025  # 摺板厚み0.05mの上面が厳密に5.150m
    mid_z = (base_z + top_z) * 0.5 + 0.05
    half_x = 0.62
    knee_y = 0.72

    # 碍子 4本 & ベースフレーム
    for sx in (-0.54, 0.54):
        for sy in (-0.42, 0.42):
            mat_i = Matrix.Translation(Vector((sx, center_y + sy, base_z - 0.02)))
            res = bmesh.ops.create_cone(
                bm_panto,
                cap_ends=True,
                cap_tris=False,
                segments=12,
                radius1=0.068,
                radius2=0.052,
                depth=0.22,
                matrix=mat_i,
            )
            for vert in res["verts"]:
                for f in vert.link_faces:
                    f.material_index = mat_insulator
                    f.smooth = True
    add_uv_box(
        bm_panto,
        uv_panto,
        Vector((0.0, center_y, base_z + 0.09)),
        Vector((1.24, 0.96, 0.07)),
        mat_idx=mat_steel,
    )

    # 下枠・上枠アーム (菱形)
    for sx in (-half_x, half_x):
        for sy_sign in (-1.0, 1.0):
            p_base = Vector((sx * 0.85, center_y + sy_sign * 0.16, base_z + 0.12))
            p_knee = Vector((sx, center_y + sy_sign * knee_y, mid_z))
            p_top = Vector((sx * 0.72, center_y + sy_sign * 0.08, top_z - 0.05))
            add_cylinder_between(bm_panto, p_base, p_knee, 0.024, segments=8, mat_idx=mat_steel)
            add_cylinder_between(bm_panto, p_knee, p_top, 0.020, segments=8, mat_idx=mat_steel)

    # 水平クロスバー & 関節ブレース
    for sy_sign in (-1.0, 1.0):
        add_cylinder_between(
            bm_panto,
            Vector((-half_x, center_y + sy_sign * knee_y, mid_z)),
            Vector((half_x, center_y + sy_sign * knee_y, mid_z)),
            0.018,
            segments=8,
            mat_idx=mat_steel,
        )
    # 対角トラス筋交い
    add_cylinder_between(
        bm_panto,
        Vector((-half_x, center_y - knee_y, mid_z)),
        Vector((half_x, center_y + knee_y, mid_z)),
        0.013,
        segments=6,
        mat_idx=mat_steel,
    )
    add_cylinder_between(
        bm_panto,
        Vector((half_x, center_y - knee_y, mid_z)),
        Vector((-half_x, center_y + knee_y, mid_z)),
        0.013,
        segments=6,
        mat_idx=mat_steel,
    )

    # 集電舟 (ダブルシュー摺板 + 先端ホーン、上面が厳密に z=5.150m)
    shoe_z = PANTO_TOP_Z - 0.020
    for dy in (-0.09, 0.09):
        add_uv_box(
            bm_panto,
            uv_panto,
            Vector((0.0, center_y + dy, shoe_z)),
            Vector((1.28, 0.048, 0.040)),
            mat_idx=mat_copper,
        )
        for sx in (-1.0, 1.0):
            add_cylinder_between(
                bm_panto,
                Vector((sx * 0.64, center_y + dy, shoe_z)),
                Vector((sx * 0.84, center_y + dy, shoe_z - 0.075)),
                0.016,
                segments=8,
                mat_idx=mat_steel,
            )


def _create_quad_plate(
    name: str,
    center: Vector,
    width: float,
    height: float,
    normal_axis: str,
    material: bpy.types.Material,
) -> bpy.types.Object:
    """単一クアッドの方向幕・車番プレート (UV正立保証) を生成する。"""
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    hw, hh = width * 0.5, height * 0.5
    if normal_axis == "-Y":
        pts = [
            Vector((center.x - hw, center.y, center.z - hh)),
            Vector((center.x + hw, center.y, center.z - hh)),
            Vector((center.x + hw, center.y, center.z + hh)),
            Vector((center.x - hw, center.y, center.z + hh)),
        ]
    elif normal_axis == "+Y":
        pts = [
            Vector((center.x + hw, center.y, center.z - hh)),
            Vector((center.x - hw, center.y, center.z - hh)),
            Vector((center.x - hw, center.y, center.z + hh)),
            Vector((center.x + hw, center.y, center.z + hh)),
        ]
    elif normal_axis == "+X":
        pts = [
            Vector((center.x, center.y - hw, center.z - hh)),
            Vector((center.x, center.y + hw, center.z - hh)),
            Vector((center.x, center.y + hw, center.z + hh)),
            Vector((center.x, center.y - hw, center.z + hh)),
        ]
    else:  # "-X"
        pts = [
            Vector((center.x, center.y + hw, center.z - hh)),
            Vector((center.x, center.y - hw, center.z - hh)),
            Vector((center.x, center.y - hw, center.z + hh)),
            Vector((center.x, center.y + hw, center.z + hh)),
        ]
    verts = [bm.verts.new(p) for p in pts]
    f = bm.faces.new(verts)
    f.loops[0][uv].uv = (0.0, 0.0)
    f.loops[1][uv].uv = (1.0, 0.0)
    f.loops[2][uv].uv = (1.0, 1.0)
    f.loops[3][uv].uv = (0.0, 1.0)
    return finalize_object(bm, name, [material], smooth=False)


# ==============================================================================
# メインビルド
# ==============================================================================


def build_enoden_train(output_glb: Path) -> int:
    """江ノ電 300形 (305F) 2両連接車を構築し GLB エクスポートする。"""
    clean_scene()

    with tempfile.TemporaryDirectory(prefix="enoden_tex_") as tmp_dir:
        tex_paths = _generate_train_textures(Path(tmp_dir))

        mat_green = create_textured_pbr_material(
            "Enoden_Green",
            tex_paths["green_weathered"],
            roughness=0.24,
            coat_weight=0.68,
            coat_roughness=0.05,
        )
        mat_cream = create_textured_pbr_material(
            "Enoden_Cream",
            tex_paths["cream_weathered"],
            roughness=0.26,
            coat_weight=0.55,
            coat_roughness=0.06,
        )
        mat_gold = create_pbr_material(
            "Enoden_GoldStripe",
            (0.84, 0.67, 0.27, 1.0),
            metallic=0.75,
            roughness=0.28,
            coat_weight=0.35,
        )
        mat_rubber = create_pbr_material("Enoden_Rubber", (0.07, 0.075, 0.08, 1.0), roughness=0.82)
        mat_chrome = create_pbr_material(
            "Enoden_Chrome", (0.86, 0.88, 0.90, 1.0), metallic=0.92, roughness=0.18
        )
        mat_dark_steel = create_pbr_material(
            "Enoden_DarkSteel", (0.11, 0.12, 0.13, 1.0), metallic=0.55, roughness=0.68
        )
        mat_wheel_tread = create_pbr_material(
            "Enoden_WheelTread", (0.76, 0.78, 0.80, 1.0), metallic=0.92, roughness=0.20
        )
        mat_spring = create_pbr_material(
            "Enoden_CoilSpring", (0.18, 0.16, 0.15, 1.0), metallic=0.62, roughness=0.52
        )
        mat_glass = create_pbr_material(
            "Enoden_WindowGlass",
            (0.58, 0.72, 0.74, 1.0),
            metallic=0.08,
            roughness=0.06,
            alpha=0.26,
            ior=1.52,
        )
        mat_roof_canvas = create_pbr_material(
            "Enoden_RoofCanvas", (0.36, 0.38, 0.36, 1.0), roughness=0.78
        )
        mat_ac = create_pbr_material(
            "Enoden_RoofAC", (0.64, 0.66, 0.65, 1.0), metallic=0.18, roughness=0.46
        )
        mat_wood = create_textured_pbr_material(
            "Enoden_WoodFloor", tex_paths["wood_floor"], roughness=0.58
        )
        mat_seat = create_pbr_material("Enoden_BenchSeat", (0.15, 0.34, 0.21, 1.0), roughness=0.86)
        mat_strap = create_pbr_material("Enoden_HandStrap", (0.88, 0.84, 0.72, 1.0), roughness=0.55)
        mat_insulator = create_pbr_material(
            "Enoden_Insulator", (0.42, 0.21, 0.13, 1.0), roughness=0.32
        )
        mat_copper = create_pbr_material(
            "Enoden_PantoCopper", (0.72, 0.42, 0.24, 1.0), metallic=0.85, roughness=0.30
        )

        mat_hl_front = create_pbr_material(
            "Enoden_HeadlightFront",
            (1.0, 0.94, 0.78, 1.0),
            roughness=0.12,
            emission_color=(1.0, 0.86, 0.56, 1.0),
            emission_strength=6.5,
        )
        mat_hl_rear = create_pbr_material(
            "Enoden_HeadlightRear",
            (1.0, 0.88, 0.72, 1.0),
            roughness=0.14,
            emission_color=(1.0, 0.78, 0.45, 1.0),
            emission_strength=1.4,
        )
        mat_taillight = create_pbr_material(
            "Enoden_TailLight",
            (0.90, 0.08, 0.06, 1.0),
            roughness=0.16,
            emission_color=(1.0, 0.10, 0.05, 1.0),
            emission_strength=3.2,
        )
        mat_interior_light = create_pbr_material(
            "Enoden_InteriorLight",
            (1.0, 0.93, 0.78, 1.0),
            roughness=0.25,
            emission_color=(1.0, 0.88, 0.64, 1.0),
            emission_strength=2.8,
        )
        mat_roll_kamakura = create_textured_pbr_material(
            "Enoden_RollsignKamakura",
            tex_paths["rollsign_kamakura"],
            roughness=0.32,
            emission_strength=0.65,
            extension="EXTEND",
        )
        mat_roll_fujisawa = create_textured_pbr_material(
            "Enoden_RollsignFujisawa",
            tex_paths["rollsign_fujisawa"],
            roughness=0.32,
            emission_strength=0.65,
            extension="EXTEND",
        )
        mat_num_305 = create_textured_pbr_material(
            "Enoden_Num305", tex_paths["num_305"], roughness=0.28, extension="EXTEND"
        )
        mat_num_355 = create_textured_pbr_material(
            "Enoden_Num355", tex_paths["num_355"], roughness=0.28, extension="EXTEND"
        )

        # BMesh コンテナ
        bm_body = bmesh.new()
        uv_body = bm_body.loops.layers.uv.verify()
        bm_trim = bmesh.new()
        uv_trim = bm_trim.loops.layers.uv.verify()
        bm_win = bmesh.new()
        uv_win = bm_win.loops.layers.uv.verify()
        bm_roof = bmesh.new()
        uv_roof = bm_roof.loops.layers.uv.verify()
        bm_int = bmesh.new()
        uv_int = bm_int.loops.layers.uv.verify()
        bm_int_light = bmesh.new()
        uv_int_light = bm_int_light.loops.layers.uv.verify()
        bm_bogie = bmesh.new()
        uv_bogie = bm_bogie.loops.layers.uv.verify()
        bm_bellows = bmesh.new()
        uv_bellows = bm_bellows.loops.layers.uv.verify()
        bm_panto = bmesh.new()
        uv_panto = bm_panto.loops.layers.uv.verify()

        body_mats = [mat_green, mat_cream, mat_gold]
        trim_mats = [mat_green, mat_rubber, mat_chrome, mat_dark_steel, mat_cream]
        roof_mats = [mat_roof_canvas, mat_ac, mat_dark_steel]
        int_mats = [mat_wood, mat_seat, mat_chrome, mat_strap, mat_cream]
        bogie_mats = [mat_dark_steel, mat_wheel_tread, mat_spring]
        panto_mats = [mat_chrome, mat_insulator, mat_copper]

        # 前車 (305: -Y) & 後車 (355: +Y)
        for car_sign in (-1.0, 1.0):
            _build_car_body(
                bm_body,
                uv_body,
                bm_win,
                uv_win,
                bm_trim,
                uv_trim,
                bm_roof,
                uv_roof,
                car_sign,
                mat_green=0,
                mat_cream=1,
                mat_gold=2,
                mat_rubber=1,
                mat_chrome=2,
                mat_dark=3,
                mat_glass=0,
                mat_roof_canvas=0,
                mat_ac=1,
            )
            _build_shonan_nose(
                bm_body,
                uv_body,
                bm_win,
                uv_win,
                bm_trim,
                uv_trim,
                car_sign,
                mat_green=0,
                mat_cream=1,
                mat_gold=2,
                mat_rubber=1,
                mat_chrome=2,
                mat_dark=3,
                mat_glass=0,
            )
            _build_interior(
                bm_int,
                uv_int,
                bm_int_light,
                uv_int_light,
                car_sign,
                mat_wood=0,
                mat_seat=1,
                mat_steel=2,
                mat_strap=3,
                mat_cream=4,
                mat_light=0,
            )

        # 連接幌 & 3台車 (前・中央連接Jakobs・後)
        _build_bellows(bm_bellows, uv_bellows, mat_rubber=0)
        _build_bogie(
            bm_bogie, uv_bogie, -7.20, is_jakobs=False, mat_dark=0, mat_wheel_tread=1, mat_spring=2
        )
        _build_bogie(
            bm_bogie, uv_bogie, 0.00, is_jakobs=True, mat_dark=0, mat_wheel_tread=1, mat_spring=2
        )
        _build_bogie(
            bm_bogie, uv_bogie, 7.20, is_jakobs=False, mat_dark=0, mat_wheel_tread=1, mat_spring=2
        )

        # 菱形パンタグラフ (305号車 連接寄り y=-2.25, 上端 z=5.150m)
        _build_diamond_pantograph(
            bm_panto, uv_panto, -2.25, mat_steel=0, mat_insulator=1, mat_copper=2
        )

        # メイン構造メッシュ化
        finalize_object(bm_body, "EnodenTrain_Body", body_mats, auto_smooth_deg=36.0)
        finalize_object(bm_trim, "EnodenTrain_Trim", trim_mats, auto_smooth_deg=42.0)
        finalize_object(bm_win, "EnodenTrain_Windows", [mat_glass], auto_smooth_deg=30.0)
        finalize_object(bm_roof, "EnodenTrain_Roof", roof_mats, auto_smooth_deg=42.0)
        finalize_object(bm_int, "EnodenTrain_Interior", int_mats, auto_smooth_deg=38.0)
        finalize_object(bm_int_light, "InteriorLight", [mat_interior_light], smooth=False)
        finalize_object(bm_bogie, "EnodenTrain_Bogies", bogie_mats, auto_smooth_deg=40.0)
        finalize_object(bm_bellows, "EnodenTrain_Bellows", [mat_rubber], auto_smooth_deg=32.0)
        finalize_object(bm_panto, "EnodenTrain_Pantograph", panto_mats, auto_smooth_deg=38.0)

        # ヘッドライトレンズ (指定名称: HeadlightFront / HeadlightRear — ベゼルより前面へ露出)
        bm_hlf = bmesh.new()
        add_cylinder_y(
            bm_hlf, Vector((0.0, -(CAR_OUTER_Y - 0.03), 3.16)), 0.138, 0.08, segments=22, mat_idx=0
        )
        finalize_object(bm_hlf, "HeadlightFront", [mat_hl_front], auto_smooth_deg=45.0)

        bm_hlr = bmesh.new()
        add_cylinder_y(
            bm_hlr, Vector((0.0, CAR_OUTER_Y - 0.03, 3.16)), 0.138, 0.08, segments=22, mat_idx=0
        )
        finalize_object(bm_hlr, "HeadlightRear", [mat_hl_rear], auto_smooth_deg=45.0)

        # 尾灯レンズ
        bm_tl = bmesh.new()
        for nose_sign in (-1.0, 1.0):
            for side in (-1.0, 1.0):
                _, wy = _nose_profile_xy(side * 0.72, nose_sign)
                add_cylinder_y(
                    bm_tl,
                    Vector((side * 0.86, wy + nose_sign * 0.035, 1.24)),
                    0.060,
                    0.025,
                    segments=16,
                    mat_idx=0,
                )
        finalize_object(bm_tl, "EnodenTrain_TailLights", [mat_taillight], auto_smooth_deg=45.0)

        # 行先方向幕 & 側面車番プレート (鮮明な PIL 日本語テクスチャ)
        _create_quad_plate(
            "EnodenRollsign_Front",
            Vector((0.46, -(CAR_OUTER_Y - 0.105), 2.81)),
            0.54,
            0.20,
            "-Y",
            mat_roll_kamakura,
        )
        _create_quad_plate(
            "EnodenRollsign_Rear",
            Vector((-0.46, CAR_OUTER_Y - 0.105, 2.81)),
            0.54,
            0.20,
            "+Y",
            mat_roll_fujisawa,
        )
        for car_sign, mat_num in ((-1.0, mat_num_305), (1.0, mat_num_355)):
            for side_sign, n_axis in ((1.0, "+X"), (-1.0, "-X")):
                _create_quad_plate(
                    f"EnodenCarNum_{'305' if car_sign < 0 else '355'}_{'R' if side_sign > 0 else 'L'}",
                    Vector((side_sign * (HALF_W + 0.008), car_sign * 5.20, 1.38)),
                    0.44,
                    0.22,
                    n_axis,
                    mat_num,
                )

        # glTF エクスポート
        return export_glb(output_glb, draco=True, draco_level=6)


# ==============================================================================
# GLB 寸法監査 & 360度マルチアングルレビューレンダリング
# ==============================================================================


def inspect_glb_bounds(glb_path: Path) -> dict[str, object]:
    """GLB JSON チャンクから全体バウンディングボックスとメッシュ名一覧を取得する。"""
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
        "gltf_min": [round(v, 4) for v in mins],
        "gltf_max": [round(v, 4) for v in maxs],
        "nodes": names,
    }


def render_360_review(glb_path: Path, review_dir: Path) -> list[Path]:
    """出力した GLB を再インポートし、360度 + 接写 PNG をレンダリングする。"""
    clean_scene()
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    # レール & 簡易地面 (車輪の接地・狭軌整合を確認)
    bpy.ops.mesh.primitive_plane_add(size=80.0, location=(0.0, 0.0, -0.04))
    ground = bpy.context.active_object
    ground.data.materials.append(
        create_pbr_material("ReviewGround", (0.26, 0.27, 0.29, 1.0), roughness=0.90)
    )

    bm_rail = bmesh.new()
    uv_rail = bm_rail.loops.layers.uv.verify()
    for sx in (-HALF_GAUGE, HALF_GAUGE):
        add_uv_box(
            bm_rail, uv_rail, Vector((sx, 0.0, -0.02)), Vector((0.068, 40.0, 0.04)), mat_idx=0
        )
    finalize_object(
        bm_rail,
        "ReviewRails",
        [create_pbr_material("RailSteel", (0.72, 0.74, 0.78, 1.0), metallic=0.9, roughness=0.22)],
    )

    # 夕暮れ〜斜光ゴールデンアワー風ライティングで塗装ツヤ・室内灯・ヘッドライトを検証
    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.4
    sun_data.color = (1.0, 0.88, 0.72)
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sun_obj.rotation_euler = (math.radians(62), math.radians(8), math.radians(130))
    bpy.context.scene.collection.objects.link(sun_obj)

    fill_data = bpy.data.lights.new("Fill", type="AREA")
    fill_data.energy = 900.0
    fill_data.size = 18.0
    fill_data.color = (0.78, 0.88, 1.0)
    fill_obj = bpy.data.objects.new("Fill", fill_data)
    fill_obj.location = (14.0, -16.0, 10.0)
    bpy.context.scene.collection.objects.link(fill_obj)

    world = bpy.context.scene.world or bpy.data.worlds.new("ReviewWorld")
    bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg is not None:
        bg.inputs[0].default_value = (0.50, 0.62, 0.78, 1.0)
        bg.inputs[1].default_value = 0.75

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
    cam_obj = bpy.data.objects.new("ReviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    angles = [
        ("front", (0.0, -21.0, 2.5), (0.0, -11.5, 2.2), 45.0),
        ("back", (0.0, 21.0, 2.5), (0.0, 11.5, 2.2), 45.0),
        ("left", (-24.0, 0.0, 2.4), (0.0, 0.0, 2.1), 42.0),
        ("right", (24.0, 0.0, 2.4), (0.0, 0.0, 2.1), 42.0),
        ("diag_fl", (-14.0, -18.0, 4.2), (0.0, -2.5, 2.0), 40.0),
        ("diag_fr", (14.0, -18.0, 4.2), (0.0, -2.5, 2.0), 40.0),
        ("diag_rl", (-14.0, 18.0, 4.2), (0.0, 2.5, 2.0), 40.0),
        ("diag_rr", (14.0, 18.0, 4.2), (0.0, 2.5, 2.0), 40.0),
        ("top", (2.0, -10.0, 26.0), (0.0, 0.0, 2.0), 38.0),
        ("closeup_nose", (3.6, -16.8, 2.15), (0.0, -12.0, 2.1), 45.0),
        ("closeup_jakobs", (4.8, -1.2, 1.8), (0.0, 0.0, 1.3), 45.0),
        ("closeup_panto", (5.2, -5.0, 4.8), (0.0, -2.25, 4.45), 48.0),
    ]

    review_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    for label, pos, tgt, lens in angles:
        cam_data.lens = lens
        cam_obj.location = Vector(pos)
        cam_obj.rotation_euler = (Vector(tgt) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
        out = review_dir / f"enoden_{label}.png"
        scene.render.filepath = str(out)
        bpy.ops.render.render(write_still=True)
        paths.append(out)
    return paths


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Enoden 300 series (305F) GLB asset.")
    parser.add_argument(
        "--render-review", action="store_true", help="Render 360-degree review PNGs."
    )
    parser.add_argument(
        "--review-dir", type=str, default="", help="Output directory for review PNGs."
    )
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    args = parser.parse_args(argv)

    repo_root = resolve_repo_root(__file__)
    output_glb = repo_root / "apps" / "web" / "public" / "models" / "enoden_300_train.glb"
    size_bytes = build_enoden_train(output_glb)
    info = inspect_glb_bounds(output_glb)
    print(f"Exported {output_glb.name}: {size_bytes / 1024:.1f} KB")
    print(json.dumps(info, ensure_ascii=False))

    if args.render_review:
        review_dir = (
            Path(args.review_dir)
            if args.review_dir
            else (repo_root / ".cache" / "blender_review_enoden")
        )
        paths = render_360_review(output_glb, review_dir)
        print(f"Rendered {len(paths)} review PNGs to {review_dir}")


if __name__ == "__main__":
    main()
