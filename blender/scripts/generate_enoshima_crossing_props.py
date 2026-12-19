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
Blender Procedural Modeling Script: 江ノ島・鎌倉高校前1号踏切 ＆ 沿道ヒーロープロップキット

出力アセット (Draco 圧縮 GLB):
  apps/web/public/models/enoshima_crossing_props.glb

座標規約 (Blender Z-up → glTF/Three.js Y-up 自動変換):
  - 実寸スケール (1 unit = 1.0m)
  - 全プロップは各ルートノードの原点 (0, 0, 0) を底面中央ピボットとする
    (例外: FumikiriGateArm は根元ヒンジが (0, 0, 0)、遮断桿が +X 方向へ 4.20m 伸び、
     Three.js 側で Z 軸回転すると上下開閉する)
  - 前面 (標識文字・警報灯・矢印・カーブミラー鏡面・街灯アーム): Blender -Y → glTF/Three.js +Z

収録ルートノード名 (厳密一致):
  - FumikiriWarningPost (子メッシュ: LampLeft, LampRight, ArrowLeft, ArrowRight 等)
  - FumikiriGateUnit (遮断機本体ボックス・遮断桿なし)
  - FumikiriGateArm (黄黒縞遮断桿 4.20m + 警告垂れ帯、原点ピボット)
  - CatenaryMast (沿岸架線柱・腕金、トロリ線吊位置 x=+2.35m, y_gltf=5.150m)
  - UtilityPole (コンクリート電柱・腕金2段・碍子6個・柱上変圧器・足場ボルト)
  - CurveMirror (オレンジフード付き凸面カーブミラー, roughness=0.04, metalness=0.95)
  - CoastalGuardrail (潮風風化 Wビームガードレール 4.0m スパン)
  - SignTomare (赤逆三角 止まれ 標識)
  - SignFumikiri (黄ひし形 踏切あり SLアイコン 標識)
  - SignR134 (青逆三角 国道134号 おにぎり標識)
  - StationShelter (鎌倉高校前 海側単式ホーム待合所・ベンチ・駅名標 EN08)
  - CoastalStreetLamp (潮風風化 沿岸街灯 + 発光レンズ)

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


def create_pbr_material(
    name: str,
    base_color: tuple[float, float, float, float] = (1.0, 1.0, 1.0, 1.0),
    *,
    metallic: float = 0.0,
    roughness: float = 0.5,
    emission_color: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
    ior: float = 1.45,
) -> bpy.types.Material:
    """Blender 5.x/多言語環境で確実に Principled BSDF を設定するヘルパー。"""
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
    if emission_color is not None and emission_strength > 0.0:
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = emission_color
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


from common.export_utils import export_glb  # noqa: E402
from common.scene_utils import clean_scene, resolve_repo_root  # noqa: E402

# ==============================================================================
# テクスチャ生成 (uv + Pillow で標識・駅名標・塩害ウェザリング縞をパック)
# ==============================================================================


def _generate_props_textures(out_dir: Path) -> dict[str, Path]:
    """PIL を別プロセス実行し、鮮明な標識・駅名標・踏切縞テクスチャ PNG を生成する。"""
    helper_code = r"""
import json, math, random, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

out_dir = Path(sys.argv[1])
out_dir.mkdir(parents=True, exist_ok=True)
rng = random.Random(134)

def load_jp_font(size):
    for p in (
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    ):
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()

def load_latin_bold(size):
    for p in (
        "/System/Library/Fonts/Supplemental/Arial Black.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    ):
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return load_jp_font(size)

paths = {}

# 1. 黄黒斜め警戒縞 (塩害白華・細かな錆・色褪せ付き)
sz = 512
h_img = Image.new("RGBA", (sz, sz), (235, 182, 24, 255))
h_rgh = Image.new("L", (sz, sz), 115)
h_px = h_img.load()
r_px = h_rgh.load()
for y in range(sz):
    for x in range(sz):
        stripe = ((x + y) // 48) % 2 == 0
        salt = max(0.0, math.sin(x * 0.031 + 0.7) * math.cos(y * 0.043)) ** 3
        rust = max(0.0, math.sin(x * 0.17) * math.sin(y * 0.11 + 1.2) - 0.80) * 5.0
        n = (rng.random() - 0.5) * 14.0
        if stripe:
            r, g, b = 232 + n, 178 + n * 0.8, 26 + n * 0.4
            rg = 128
        else:
            r, g, b = 32 + n * 0.6, 30 + n * 0.6, 28 + n * 0.6
            rg = 148
        # 塩害白華
        if salt > 0.35:
            t = min(0.55, (salt - 0.35) * 0.9)
            r = r * (1.0 - t) + 212 * t
            g = g * (1.0 - t) + 214 * t
            b = b * (1.0 - t) + 210 * t
            rg = max(rg, 218)
        # 錆点
        if rust > 0.0:
            t = min(0.75, rust)
            r = r * (1.0 - t) + 128 * t
            g = g * (1.0 - t) + 56 * t
            b = b * (1.0 - t) + 26 * t
            rg = max(rg, 224)
        h_px[x, y] = (
            max(0, min(255, int(r))),
            max(0, min(255, int(g))),
            max(0, min(255, int(b))),
            255,
        )
        r_px[x, y] = max(60, min(245, int(rg + (rng.random() - 0.5) * 20)))

p = out_dir / "hazard_weathered.jpg"
h_img.convert("RGB").save(p, "JPEG", quality=86)
paths["hazard_albedo"] = str(p)
pr = out_dir / "hazard_roughness.jpg"
h_rgh.save(pr, "JPEG", quality=82)
paths["hazard_roughness"] = str(pr)

# 2. 塩害風化コンクリート (電柱・待合所腰壁)
c_img = Image.new("RGBA", (512, 512), (168, 166, 160, 255))
c_px = c_img.load()
for y in range(sz):
    v = y / (sz - 1)
    moss = max(0.0, (0.20 - (1.0 - v)) / 0.20) * 0.35 if v > 0.78 else 0.0
    for x in range(sz):
        streak = max(0.0, math.sin(x * 0.09 + 0.5) * 0.5 + 0.5) * (0.4 + 0.6 * (1.0 - v))
        grain = (rng.random() - 0.5) * 20.0
        r = 166 - streak * 26 - moss * 55 + grain
        g = 164 - streak * 26 - moss * 30 + grain
        b = 158 - streak * 28 - moss * 68 + grain
        c_px[x, y] = (
            max(60, min(225, int(r))),
            max(60, min(225, int(g))),
            max(55, min(220, int(b))),
            255,
        )
p = out_dir / "concrete_coastal.jpg"
c_img.convert("RGB").save(p, "JPEG", quality=84)
paths["concrete"] = str(p)

# 3. 潮風風化ガードレール (亜鉛メッキ白化 + ボルト錆垂れ)
gr_img = Image.new("RGBA", (512, 256), (218, 221, 218, 255))
gr_draw = ImageDraw.Draw(gr_img)
gr_px = gr_img.load()
for y in range(256):
    groove = math.sin(y / 256.0 * math.pi * 4.0) * 14.0
    for x in range(512):
        n = (rng.random() - 0.5) * 12.0
        salt = 10.0 * (math.sin(x * 0.04) * math.cos(y * 0.07))
        v = 216 + groove + salt + n
        gr_px[x, y] = (
            max(130, min(244, int(v))),
            max(132, min(245, int(v + 1))),
            max(128, min(242, int(v - 2))),
            255,
        )
for bx in (40, 256, 472):
    for by in (82, 174):
        gr_draw.ellipse([bx - 4, by - 4, bx + 4, by + 4], fill=(108, 60, 34, 255))
        gr_draw.ellipse([bx - 6, by - 2, bx + 6, by + 20], fill=(134, 78, 42, 72))
p = out_dir / "guardrail_patina.jpg"
gr_img.convert("RGB").save(p, "JPEG", quality=86)
paths["guardrail"] = str(p)

# 4. 標識: 止まれ (赤逆三角) - UV は外接正立矩形 [0,1]x[0,1] に一致
tm_img = Image.new("RGBA", (512, 512), (206, 26, 28, 255))
tm_draw = ImageDraw.Draw(tm_img)
outer_tri = [(28, 42), (484, 42), (256, 466)]
inner_tri = [(58, 60), (454, 60), (256, 428)]
red_tri = [(82, 74), (430, 74), (256, 396)]
tm_draw.polygon(outer_tri, fill=(208, 28, 28, 255))
tm_draw.polygon(inner_tri, fill=(246, 245, 240, 255))
tm_draw.polygon(red_tri, fill=(206, 24, 26, 255))
f_tm = load_jp_font(62)
f_st = load_latin_bold(42)
tm_draw.text((256, 146), "止まれ", font=f_tm, fill=(250, 248, 242, 255), anchor="mm")
tm_draw.text((256, 224), "STOP", font=f_st, fill=(250, 248, 242, 255), anchor="mm")
p = out_dir / "sign_tomare.png"
tm_img.convert("RGB").save(p, "PNG", optimize=True)
paths["sign_tomare"] = str(p)

# 5. 標識: 踏切あり (黄ひし形 + 蒸気機関車アイコン)
fk_img = Image.new("RGBA", (512, 512), (242, 190, 22, 255))
fk_draw = ImageDraw.Draw(fk_img)
# 四角全体を黄色背景、黒縁枠を内側に描き、メッシュ側を 45 度回転してひし形にする
fk_draw.rectangle([16, 16, 496, 496], outline=(24, 24, 24, 255), width=26)
fk_draw.rectangle([38, 38, 474, 474], outline=(242, 190, 22, 255), width=6)
# 蒸気機関車シルエット (正立描画するため -45 度回転して貼る or 正立で描画し UV を45度回す)
sl_layer = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
sd = ImageDraw.Draw(sl_layer)
# 車体・ボイラー・運転室・煙突
sd.rectangle([136, 228, 376, 300], fill=(22, 22, 22, 255))  # ボイラー
sd.rectangle([308, 176, 382, 238], fill=(22, 22, 22, 255))  # キャブ
sd.rectangle([296, 166, 392, 180], fill=(22, 22, 22, 255))  # キャブ屋根
sd.rectangle([156, 176, 188, 234], fill=(22, 22, 22, 255))  # 煙突
sd.rectangle([232, 200, 266, 232], fill=(22, 22, 22, 255))  # 蒸気ドーム
sd.polygon([(136, 294), (104, 326), (144, 326)], fill=(22, 22, 22, 255))  # スノープラウ
# 車輪
for wx, wr in [(176, 26), (236, 30), (302, 30), (358, 26)]:
    sd.ellipse([wx - wr, 320 - wr, wx + wr, 320 + wr], fill=(22, 22, 22, 255))
# 煙
for cx, cy, rr in [(184, 152, 20), (218, 134, 24), (262, 120, 28), (310, 114, 26)]:
    sd.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], fill=(22, 22, 22, 255))
# 正立ダイアモンド配置 (メッシュを45度回転させると画像も45度回るため、逆回転しておく)
sl_rot = sl_layer.rotate(-45, resample=Image.Resampling.BICUBIC)
fk_img = Image.alpha_composite(fk_img, sl_rot)
p = out_dir / "sign_fumikiri.png"
fk_img.save(p)
paths["sign_fumikiri"] = str(p)

# 6. 標識: 国道134号 (青おにぎり型 — 逆三角丸角とメッシュ輪郭を厳密一致)
r_img = Image.new("RGBA", (512, 512), (24, 88, 168, 255))
r_draw = ImageDraw.Draw(r_img)
def onigiri_poly(scale, y_off=0):
    pts = []
    # 上辺ゆるやかなアーチ + 両肩丸み + 下頂点
    base = [
        (56, 98), (110, 54), (256, 40), (402, 54), (456, 98),
        (456, 184), (370, 344), (294, 446), (256, 468), (218, 446), (142, 344), (56, 184),
    ]
    for px, py in base:
        pts.append((256 + (px - 256) * scale, 254 + (py - 254) * scale + y_off))
    return pts
r_draw.polygon(onigiri_poly(1.06), fill=(24, 88, 168, 255))
r_draw.polygon(onigiri_poly(0.95), fill=(248, 250, 252, 255))
r_draw.polygon(onigiri_poly(0.86), fill=(24, 88, 168, 255))
f_kokudo = load_jp_font(48)
f_num = load_latin_bold(138)
f_route = load_latin_bold(34)
r_draw.text((256, 136), "国 道", font=f_kokudo, fill=(250, 252, 255, 255), anchor="mm")
r_draw.text((256, 252), "134", font=f_num, fill=(250, 252, 255, 255), anchor="mm")
r_draw.text((256, 358), "ROUTE", font=f_route, fill=(240, 245, 255, 255), anchor="mm")
p = out_dir / "sign_r134.png"
r_img.convert("RGB").save(p, "PNG", optimize=True)
paths["sign_r134"] = str(p)

# 7. 駅名標: かまくらこうこうまえ (EN08)
sb_img = Image.new("RGBA", (1024, 384), (242, 240, 232, 255))
sb_draw = ImageDraw.Draw(sb_img)
sb_draw.rectangle([0, 0, 1023, 383], outline=(27, 77, 51, 255), width=20)
sb_draw.rectangle([20, 248, 1004, 294], fill=(27, 77, 51, 255))
# EN08 ナンバリングバッジ
sb_draw.rounded_rectangle([46, 42, 162, 158], radius=18, outline=(27, 77, 51, 255), width=10, fill=(250, 248, 240, 255))
f_en = load_latin_bold(32)
f_no = load_latin_bold(52)
sb_draw.text((104, 72), "EN", font=f_en, fill=(27, 77, 51, 255), anchor="mm")
sb_draw.text((104, 122), "08", font=f_no, fill=(27, 77, 51, 255), anchor="mm")
# 駅名 (ひらがな・漢字・英語)
f_hira = load_jp_font(74)
f_kanji = load_jp_font(42)
f_roma = load_latin_bold(28)
f_adj = load_jp_font(34)
sb_draw.text((545, 102), "かまくらこうこうまえ", font=f_hira, fill=(22, 28, 26, 255), anchor="mm")
sb_draw.text((545, 186), "鎌倉高校前", font=f_kanji, fill=(36, 48, 42, 255), anchor="mm")
sb_draw.text((545, 271), "Kamakura-koko-mae", font=f_roma, fill=(246, 244, 236, 255), anchor="mm")
sb_draw.text((185, 336), "← こしごえ (EN07)", font=f_adj, fill=(28, 44, 34, 255), anchor="mm")
sb_draw.text((835, 336), "しちりがはま (EN09) →", font=f_adj, fill=(28, 44, 34, 255), anchor="mm")
p = out_dir / "station_board_en08.png"
sb_img.save(p)
paths["station_board"] = str(p)

# 8. 踏切矢印インジケータ (左 / 右)
for key, is_left in (("arrow_left", True), ("arrow_right", False)):
    ai = Image.new("RGBA", (256, 256), (14, 12, 10, 255))
    ad = ImageDraw.Draw(ai)
    pts = (
        [(36, 128), (132, 46), (132, 92), (218, 92), (218, 164), (132, 164), (132, 210)]
        if is_left
        else [(220, 128), (124, 46), (124, 92), (38, 92), (38, 164), (124, 164), (124, 210)]
    )
    ad.polygon(pts, fill=(255, 168, 28, 255))
    p = out_dir / f"{key}.png"
    ai.save(p)
    paths[key] = str(p)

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


def create_textured_mat(
    name: str,
    albedo_path: Path,
    *,
    roughness_path: Path | None = None,
    roughness: float = 0.6,
    metallic: float = 0.0,
    emission_strength: float = 0.0,
    extension: str = "REPEAT",
) -> bpy.types.Material:
    """パック済みテクスチャ付き Principled BSDF マテリアルを作成する。"""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")

    img = bpy.data.images.load(str(albedo_path), check_existing=True)
    img.pack()
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = img
    tex.extension = extension
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])

    if roughness_path is not None:
        r_img = bpy.data.images.load(str(roughness_path), check_existing=True)
        r_img.colorspace_settings.name = "Non-Color"
        r_img.pack()
        r_tex = nt.nodes.new("ShaderNodeTexImage")
        r_tex.image = r_img
        r_tex.extension = extension
        nt.links.new(r_tex.outputs["Color"], bsdf.inputs["Roughness"])
    else:
        bsdf.inputs["Roughness"].default_value = roughness

    bsdf.inputs["Metallic"].default_value = metallic
    if emission_strength > 0.0 and "Emission Color" in bsdf.inputs:
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Emission Color"])
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


# ==============================================================================
# BMesh ヘルパー
# ==============================================================================


def new_parent_empty(
    name: str, location: tuple[float, float, float] = (0.0, 0.0, 0.0)
) -> bpy.types.Object:
    obj = bpy.data.objects.new(name, None)
    obj.location = Vector(location)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def link_child_mesh(
    bm: bmesh.types.BMesh,
    name: str,
    materials: list[bpy.types.Material],
    parent: bpy.types.Object,
    *,
    auto_smooth_deg: float = 38.0,
    smooth: bool = True,
) -> bpy.types.Object:
    if len(bm.verts) > 0:
        bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=0.0004)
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
    obj.parent = parent
    bpy.context.scene.collection.objects.link(obj)
    return obj


def add_uv_box(
    bm: bmesh.types.BMesh,
    uv_layer,
    center: Vector,
    size: Vector,
    *,
    mat_idx: int = 0,
    smooth: bool = False,
    uv_scale: float = 1.0,
) -> None:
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
    for idxs, plane in defs:
        f = bm.faces.new(tuple(v[i] for i in idxs))
        f.material_index = mat_idx
        f.smooth = smooth
        for loop in f.loops:
            co = loop.vert.co - center
            if plane == "xy":
                loop[uv_layer].uv = (co.x * uv_scale + 0.5, co.y * uv_scale + 0.5)
            elif plane == "xz":
                loop[uv_layer].uv = (co.x * uv_scale + 0.5, co.z * uv_scale + 0.5)
            else:
                loop[uv_layer].uv = (co.y * uv_scale + 0.5, co.z * uv_scale + 0.5)


def add_cylinder_z_uv(
    bm: bmesh.types.BMesh,
    uv_layer,
    center: Vector,
    r_bot: float,
    r_top: float,
    height: float,
    *,
    segments: int = 18,
    mat_idx: int = 0,
    v_scale: float = 0.7,
) -> None:
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=r_bot,
        radius2=r_top,
        depth=height,
        matrix=Matrix.Translation(center),
    )
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = abs(f.normal.z) < 0.7
            for loop in f.loops:
                co = loop.vert.co - center
                ang = (math.atan2(co.y, co.x) + math.pi) / (2.0 * math.pi)
                loop[uv_layer].uv = (ang, (co.z + height * 0.5) * v_scale)


def add_cylinder_between(
    bm: bmesh.types.BMesh,
    uv_layer,
    p0: Vector,
    p1: Vector,
    r0: float,
    r1: float,
    *,
    segments: int = 12,
    mat_idx: int = 0,
    uv_scale: float = 0.65,
) -> None:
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
        radius1=r0,
        radius2=r1,
        depth=length,
        matrix=mat,
    )
    inv_mat = mat.inverted()
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = True
            for loop in f.loops:
                local = inv_mat @ loop.vert.co
                ang = (math.atan2(local.y, local.x) + math.pi) / (2.0 * math.pi)
                loop[uv_layer].uv = (ang, (local.z + length * 0.5) * uv_scale)


def add_quad_facing_minus_y(
    bm: bmesh.types.BMesh,
    uv_layer,
    center: Vector,
    width: float,
    height: float,
    *,
    mat_idx: int = 0,
    double_sided: bool = False,
) -> None:
    hw, hh = width * 0.5, height * 0.5
    pts = [
        Vector((center.x - hw, center.y, center.z - hh)),
        Vector((center.x + hw, center.y, center.z - hh)),
        Vector((center.x + hw, center.y, center.z + hh)),
        Vector((center.x - hw, center.y, center.z + hh)),
    ]
    vs = [bm.verts.new(p) for p in pts]
    f = bm.faces.new(vs)
    f.material_index = mat_idx
    f.loops[0][uv_layer].uv = (0.0, 0.0)
    f.loops[1][uv_layer].uv = (1.0, 0.0)
    f.loops[2][uv_layer].uv = (1.0, 1.0)
    f.loops[3][uv_layer].uv = (0.0, 1.0)
    if double_sided:
        pts_b = [
            Vector((center.x + hw, center.y + 0.032, center.z - hh)),
            Vector((center.x - hw, center.y + 0.032, center.z - hh)),
            Vector((center.x - hw, center.y + 0.032, center.z + hh)),
            Vector((center.x + hw, center.y + 0.032, center.z + hh)),
        ]
        vsb = [bm.verts.new(p) for p in pts_b]
        fb = bm.faces.new(vsb)
        fb.material_index = mat_idx
        fb.loops[0][uv_layer].uv = (0.0, 0.0)
        fb.loops[1][uv_layer].uv = (1.0, 0.0)
        fb.loops[2][uv_layer].uv = (1.0, 1.0)
        fb.loops[3][uv_layer].uv = (0.0, 1.0)


# ==============================================================================
# 個別ヒーロープロップビルダー
# ==============================================================================


def build_fumikiri_warning_post(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """鎌倉高校前1号踏切 警報機柱 (`FumikiriWarningPost`, 子: `LampLeft`, `LampRight`, `ArrowLeft`, `ArrowRight`)。"""
    root = new_parent_empty("FumikiriWarningPost")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    # [0]=hazard, [1]=dark_steel, [2]=rust, [3]=aluminum
    m_list = [mats["hazard"], mats["dark_steel"], mats["rust"], mats["aluminum"]]

    # コンクリート基礎カラー & 錆びたアンカーボルト付きフランジ
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 0.06)), 0.19, 0.17, 0.12, segments=16, mat_idx=2)
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 0.14)), 0.12, 0.12, 0.04, segments=12, mat_idx=2)
    for k in range(4):
        ang = k * math.pi * 0.5 + math.pi * 0.25
        add_cylinder_z_uv(
            bm,
            uv,
            Vector((math.cos(ang) * 0.13, math.sin(ang) * 0.13, 0.17)),
            0.016,
            0.016,
            0.05,
            segments=6,
            mat_idx=2,
        )

    # 黄黒斜め縞ポール (全高 3.88m)
    add_cylinder_z_uv(
        bm, uv, Vector((0.0, 0.0, 2.02)), 0.068, 0.065, 3.74, segments=18, mat_idx=0, v_scale=0.55
    )
    # 頂部防水キャップ
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 3.91)), 0.078, 0.052, 0.05, segments=16, mat_idx=1)

    # 下部接続箱 (錆びたマウント金具)
    add_uv_box(
        bm, uv, Vector((0.0, 0.18, 0.98)), Vector((0.28, 0.22, 0.36)), mat_idx=1, uv_scale=1.5
    )
    add_uv_box(bm, uv, Vector((0.0, 0.06, 1.09)), Vector((0.18, 0.06, 0.05)), mat_idx=2)
    add_uv_box(bm, uv, Vector((0.0, 0.06, 0.87)), Vector((0.18, 0.06, 0.05)), mat_idx=2)

    # 大型 X 型警標 (クロスマーク) at z = 3.24m
    for rot_deg in (45.0, -45.0):
        mat_x = Matrix.Translation(Vector((0.0, -0.105, 3.24))) @ Matrix.Rotation(
            math.radians(rot_deg), 4, "Y"
        )
        res = bmesh.ops.create_cube(
            bm, size=1.0, matrix=mat_x @ Matrix.Diagonal((1.06, 0.036, 0.155, 1.0))
        )
        for vert in res["verts"]:
            for f in vert.link_faces:
                f.material_index = 0
                f.smooth = False
                for loop in f.loops:
                    co = mat_x.inverted() @ loop.vert.co
                    loop[uv].uv = (co.x * 0.95 + 0.5, co.z * 0.95 + 0.5)
    add_uv_box(bm, uv, Vector((0.0, -0.055, 3.24)), Vector((0.22, 0.09, 0.22)), mat_idx=2)

    # 頂部アルミ製警鐘 (ベル)
    bell_pos = Vector((0.36, 0.11, 3.30))
    add_cylinder_between(
        bm, uv, Vector((0.0, 0.0, 3.26)), Vector((0.36, 0.11, 3.44)), 0.022, 0.022, mat_idx=2
    )
    add_cylinder_z_uv(bm, uv, bell_pos, 0.145, 0.048, 0.15, segments=20, mat_idx=3)
    add_cylinder_z_uv(
        bm, uv, bell_pos + Vector((0.0, 0.0, 0.09)), 0.042, 0.025, 0.05, segments=12, mat_idx=2
    )

    # 交互点滅赤色閃光灯の横腕金・背面丸型プレート・深めの遮光フード
    arm_z = 2.30
    add_cylinder_between(
        bm, uv, Vector((-0.38, -0.04, arm_z)), Vector((0.38, -0.04, arm_z)), 0.024, 0.024, mat_idx=2
    )
    add_uv_box(bm, uv, Vector((0.0, -0.04, arm_z)), Vector((0.18, 0.16, 0.14)), mat_idx=2)
    for lx in (-0.34, 0.34):
        center = Vector((lx, -0.10, arm_z))
        # 黒色背面円盤 (直径 0.42m)
        mat_d = Matrix.Translation(center) @ Matrix.Rotation(math.pi * 0.5, 4, "X")
        res = bmesh.ops.create_cone(
            bm, cap_ends=True, segments=22, radius1=0.20, radius2=0.20, depth=0.045, matrix=mat_d
        )
        for vert in res["verts"]:
            for f in vert.link_faces:
                f.material_index = 1
                f.smooth = True
        # ランプ本体ドラム
        res_h = bmesh.ops.create_cone(
            bm,
            cap_ends=True,
            segments=20,
            radius1=0.125,
            radius2=0.125,
            depth=0.16,
            matrix=Matrix.Translation(center + Vector((0.0, -0.06, 0.0)))
            @ Matrix.Rotation(math.pi * 0.5, 4, "X"),
        )
        for vert in res_h["verts"]:
            for f in vert.link_faces:
                f.material_index = 1
                f.smooth = True
        # 上半円サンバイザーフード
        visor_segs = 12
        r_v = 0.132
        y_back = center.y - 0.11
        y_front = center.y - 0.28
        for s in range(visor_segs):
            a0 = math.pi * (s / visor_segs)
            a1 = math.pi * ((s + 1) / visor_segs)
            # 上側アーチ (0..pi -> x=+r..-r, z>=0)
            p0 = Vector((center.x + math.cos(a0) * r_v, y_back, center.z + math.sin(a0) * r_v))
            p1 = Vector((center.x + math.cos(a1) * r_v, y_back, center.z + math.sin(a1) * r_v))
            p2 = Vector(
                (center.x + math.cos(a1) * r_v, y_front, center.z + math.sin(a1) * r_v * 0.92)
            )
            p3 = Vector(
                (center.x + math.cos(a0) * r_v, y_front, center.z + math.sin(a0) * r_v * 0.92)
            )
            fv = bm.faces.new([bm.verts.new(p) for p in (p0, p1, p2, p3)])
            fv.material_index = 1
            fv.smooth = True

    # 進行方向指示器 (黒箱本体)
    add_uv_box(bm, uv, Vector((0.0, -0.14, 1.72)), Vector((0.52, 0.16, 0.24)), mat_idx=1)
    add_uv_box(bm, uv, Vector((0.0, -0.04, 1.72)), Vector((0.18, 0.08, 0.12)), mat_idx=2)

    link_child_mesh(bm, "WarningPost_Structure", m_list, root)

    # 別名子メッシュ: LampLeft / LampRight (HDR 交互点滅用)
    for child_name, lx in (("LampLeft", -0.34), ("LampRight", 0.34)):
        bm_l = bmesh.new()
        mat_l = Matrix.Translation(Vector((lx, -0.245, arm_z))) @ Matrix.Rotation(
            math.pi * 0.5, 4, "X"
        )
        bmesh.ops.create_cone(
            bm_l,
            cap_ends=True,
            segments=20,
            radius1=0.105,
            radius2=0.095,
            depth=0.032,
            matrix=mat_l,
        )
        link_child_mesh(bm_l, child_name, [mats[f"lamp_{child_name.lower()}"]], root)

    # 別名子メッシュ: ArrowLeft / ArrowRight (列車進行方向矢印)
    for child_name, ax, mat_key in (
        ("ArrowLeft", -0.13, "arrow_left"),
        ("ArrowRight", 0.13, "arrow_right"),
    ):
        bm_a = bmesh.new()
        uv_a = bm_a.loops.layers.uv.verify()
        add_quad_facing_minus_y(bm_a, uv_a, Vector((ax, -0.224, 1.72)), 0.18, 0.18, mat_idx=0)
        link_child_mesh(bm_a, child_name, [mats[mat_key]], root, smooth=False)

    return root


def build_fumikiri_gate_unit(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """遮断機駆動ボックス単体 (`FumikiriGateUnit` — 遮断桿なし)。"""
    root = new_parent_empty("FumikiriGateUnit")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["hazard"], mats["dark_steel"], mats["rust"], mats["concrete"]]

    # コンクリート土台 & 錆ボルト付き鋼製脚台
    add_uv_box(
        bm, uv, Vector((0.0, 0.0, 0.07)), Vector((0.60, 0.50, 0.14)), mat_idx=3, uv_scale=1.2
    )
    add_uv_box(
        bm, uv, Vector((0.0, 0.0, 0.42)), Vector((0.30, 0.24, 0.58)), mat_idx=1, uv_scale=1.4
    )
    add_uv_box(bm, uv, Vector((0.0, 0.0, 0.16)), Vector((0.40, 0.34, 0.05)), mat_idx=2)

    # 黄黒斜め縞 丸頭モータハウジング
    add_uv_box(
        bm, uv, Vector((0.0, 0.0, 0.94)), Vector((0.50, 0.38, 0.48)), mat_idx=0, uv_scale=1.35
    )
    # かまぼこ型上部カバー
    mat_top = Matrix.Translation(Vector((0.0, 0.0, 1.18))) @ Matrix.Rotation(math.pi * 0.5, 4, "X")
    res = bmesh.ops.create_cone(
        bm, cap_ends=True, segments=18, radius1=0.19, radius2=0.19, depth=0.40, matrix=mat_top
    )
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = 0
            f.smooth = True
            for loop in f.loops:
                loop[uv].uv = (loop.vert.co.x * 1.4 + 0.5, loop.vert.co.z * 1.4 + 0.5)

    # 遮断桿ヒンジ軸受フランジ (側面 -Y 側にオフセット)
    add_cylinder_between(
        bm, uv, Vector((0.0, -0.18, 0.96)), Vector((0.0, -0.28, 0.96)), 0.085, 0.085, mat_idx=2
    )
    add_cylinder_between(
        bm, uv, Vector((0.0, -0.26, 0.96)), Vector((0.0, -0.34, 0.96)), 0.042, 0.042, mat_idx=1
    )

    link_child_mesh(bm, "GateUnit_Housing", m_list, root)
    return root


def build_fumikiri_gate_arm(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """遮断桿 (`FumikiriGateArm`) — 原点 (0,0,0) が回転ピボット、+X 方向へ 4.20m 伸長。"""
    root = new_parent_empty("FumikiriGateArm")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["hazard"], mats["dark_steel"], mats["red_reflector"], mats["rust"]]

    # 根元ヒンジブラケット & カウンターウェイト
    add_uv_box(bm, uv, Vector((-0.06, 0.0, 0.0)), Vector((0.36, 0.08, 0.14)), mat_idx=1)
    add_uv_box(bm, uv, Vector((-0.34, 0.0, 0.0)), Vector((0.24, 0.13, 0.18)), mat_idx=3)
    add_cylinder_between(
        bm, uv, Vector((0.0, -0.06, 0.0)), Vector((0.0, 0.06, 0.0)), 0.036, 0.036, mat_idx=3
    )

    # テーパー付き黄黒縞ブームアーム (0.0 -> 4.20m along +X) — 円周×長手UVで45度縞を均一化
    add_cylinder_between(
        bm,
        uv,
        Vector((0.10, 0.0, 0.0)),
        Vector((3.84, 0.0, 0.0)),
        0.044,
        0.025,
        segments=14,
        mat_idx=0,
        uv_scale=0.18,
    )
    # 先端赤色反射バンド & キャップ
    add_cylinder_between(
        bm,
        uv,
        Vector((3.84, 0.0, 0.0)),
        Vector((4.20, 0.0, 0.0)),
        0.025,
        0.021,
        segments=14,
        mat_idx=2,
    )

    # 垂れ下がり警告フリンジ帯 (歩行者視認性用、+X 軸下に整列)
    for i in range(11):
        fx = 0.72 + i * 0.29
        strip_h = 0.30 if i % 2 == 0 else 0.24
        add_uv_box(
            bm,
            uv,
            Vector((fx, 0.0, -0.03 - strip_h * 0.5)),
            Vector((0.06, 0.012, strip_h)),
            mat_idx=0,
            uv_scale=1.6,
        )

    link_child_mesh(bm, "GateArm_Boom", m_list, root)
    return root


def build_catenary_mast(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """沿岸架線柱 (`CatenaryMast`) — トロリ線吊下げ点が厳密に x=+2.35m, z_blender=5.150m (y_gltf=5.150m)。"""
    root = new_parent_empty("CatenaryMast")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["concrete"], mats["galvanized"], mats["insulator"], mats["rust"]]

    # ベースコンクリート台座
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 0.14)), 0.26, 0.23, 0.28, segments=14, mat_idx=0)
    # テーパーコンクリート柱 (7.10m)
    add_cylinder_z_uv(
        bm, uv, Vector((0.0, 0.0, 3.60)), 0.165, 0.108, 7.00, segments=14, mat_idx=0, v_scale=0.35
    )
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 7.12)), 0.115, 0.095, 0.08, segments=14, mat_idx=1)

    # 下部取付バンド & 錆
    for bz in (5.05, 5.95, 6.45):
        add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, bz)), 0.14, 0.14, 0.09, segments=14, mat_idx=3)

    # 可動ブラケット (斜め主アーム & 水平振れ止めパイプ)
    add_cylinder_between(
        bm, uv, Vector((0.0, 0.0, 6.45)), Vector((2.58, 0.0, 5.95)), 0.036, 0.028, mat_idx=1
    )
    add_cylinder_between(
        bm, uv, Vector((0.0, 0.0, 5.05)), Vector((2.35, 0.0, 5.20)), 0.032, 0.026, mat_idx=1
    )
    # 吊架線懸垂碍子 (根元側 2 連)
    for ix, iz in ((0.42, 6.37), (0.62, 6.33)):
        add_cylinder_between(
            bm,
            uv,
            Vector((ix - 0.06, 0.0, iz + 0.01)),
            Vector((ix + 0.06, 0.0, iz - 0.01)),
            0.072,
            0.072,
            mat_idx=2,
        )
    # トロリ線クランプ位置: 厳密に (2.35, 0.0, 5.150)
    add_cylinder_between(
        bm, uv, Vector((2.35, 0.0, 5.99)), Vector((2.35, 0.0, 5.150)), 0.016, 0.016, mat_idx=1
    )
    add_uv_box(bm, uv, Vector((2.35, 0.0, 5.150)), Vector((0.09, 0.12, 0.045)), mat_idx=3)

    link_child_mesh(bm, "CatenaryMast_Mesh", m_list, root)
    return root


def build_utility_pole(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """日本のコンクリート電柱 (`UtilityPole`, 10.8m 高・腕金2段・碍子・変圧器・足場ボルト)。"""
    root = new_parent_empty("UtilityPole")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["concrete"], mats["galvanized"], mats["insulator"], mats["hazard"], mats["rust"]]

    # 主柱 (10.8m)
    add_cylinder_z_uv(
        bm, uv, Vector((0.0, 0.0, 5.40)), 0.175, 0.098, 10.80, segments=16, mat_idx=0, v_scale=0.30
    )
    # 下部黄黒反射警戒帯
    add_cylinder_z_uv(
        bm, uv, Vector((0.0, 0.0, 1.35)), 0.163, 0.158, 0.55, segments=16, mat_idx=3, v_scale=1.2
    )

    # 2段腕金 + 斜め支柱 + 碍子 6個
    for cz, cw in ((9.55, 1.85), (8.65, 1.55)):
        add_uv_box(bm, uv, Vector((0.0, 0.13, cz)), Vector((cw, 0.075, 0.075)), mat_idx=1)
        for sx in (-1.0, 1.0):
            add_cylinder_between(
                bm,
                uv,
                Vector((0.0, 0.08, cz - 0.55)),
                Vector((sx * cw * 0.36, 0.13, cz - 0.02)),
                0.016,
                0.016,
                mat_idx=1,
            )
            for frac in (0.30, 0.44):
                ix = sx * cw * frac
                add_cylinder_z_uv(
                    bm,
                    uv,
                    Vector((ix, 0.13, cz + 0.11)),
                    0.052,
                    0.036,
                    0.15,
                    segments=10,
                    mat_idx=2,
                )
        add_cylinder_z_uv(
            bm, uv, Vector((0.0, 0.13, cz + 0.11)), 0.052, 0.036, 0.15, segments=10, mat_idx=2
        )

    # 柱上変圧器 (トランス)
    tx_center = Vector((0.36, 0.24, 7.15))
    add_cylinder_z_uv(bm, uv, tx_center, 0.23, 0.23, 0.72, segments=16, mat_idx=1)
    add_cylinder_z_uv(
        bm, uv, tx_center + Vector((0.0, 0.0, 0.38)), 0.25, 0.24, 0.05, segments=16, mat_idx=4
    )
    add_uv_box(bm, uv, Vector((0.18, 0.12, 7.30)), Vector((0.28, 0.18, 0.07)), mat_idx=4)
    add_uv_box(bm, uv, Vector((0.18, 0.12, 6.95)), Vector((0.28, 0.18, 0.07)), mat_idx=4)

    # 通信線メッセンジャー用フック金物
    add_uv_box(bm, uv, Vector((0.0, 0.15, 5.75)), Vector((0.46, 0.06, 0.06)), mat_idx=1)

    # 昇柱用足場ボルト (交互配置)
    for i in range(16):
        side = 1.0 if i % 2 == 0 else -1.0
        bz = 2.55 + i * 0.38
        r_here = 0.175 - (bz / 10.80) * 0.077
        add_cylinder_between(
            bm,
            uv,
            Vector((side * r_here, 0.0, bz)),
            Vector((side * (r_here + 0.17), 0.0, bz)),
            0.011,
            0.011,
            segments=6,
            mat_idx=1,
        )

    link_child_mesh(bm, "UtilityPole_Mesh", m_list, root)
    return root


def build_curve_mirror(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """オレンジフード付き凸面カーブミラー (`CurveMirror`, mirror roughness=0.04, metalness=0.95)。"""
    root = new_parent_empty("CurveMirror")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["orange_pole"], mats["mirror_glass"], mats["dark_steel"], mats["rust"]]

    # ベース & オレンジポール (2.88m)
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 0.05)), 0.09, 0.08, 0.10, segments=14, mat_idx=3)
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 1.46)), 0.046, 0.044, 2.86, segments=16, mat_idx=0)

    # ミラーユニット (中心 z=2.56m, わずかに下向きに傾斜して -Y_blender 向き)
    m_center = Vector((0.0, -0.16, 2.56))
    tilt_mat = Matrix.Translation(m_center) @ Matrix.Rotation(math.radians(-10.0), 4, "X")
    # 接続金具
    add_cylinder_between(
        bm, uv, Vector((0.0, 0.0, 2.56)), Vector((0.0, -0.10, 2.56)), 0.032, 0.032, mat_idx=2
    )

    # オレンジ背面シェル & リム
    res_shell = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=26,
        radius1=0.35,
        radius2=0.31,
        depth=0.14,
        matrix=tilt_mat @ Matrix.Rotation(math.pi * 0.5, 4, "X"),
    )
    for vert in res_shell["verts"]:
        for f in vert.link_faces:
            f.material_index = 0
            f.smooth = True

    # 凸面ミラーガラス (球面キャップで本物の凸面反射を作る！)
    res_sph = bmesh.ops.create_uvsphere(
        bm,
        u_segments=24,
        v_segments=12,
        radius=0.31,
        matrix=tilt_mat
        @ Matrix.Translation(Vector((0.0, -0.02, 0.0)))
        @ Matrix.Diagonal((1.0, 0.24, 1.0, 1.0)),
    )
    for vert in res_sph["verts"]:
        for f in vert.link_faces:
            f.material_index = 1
            f.smooth = True

    # 上部保護オレンジフード
    hood_segs = 14
    r_h = 0.36
    for s in range(hood_segs):
        a0 = math.pi * (s / hood_segs)
        a1 = math.pi * ((s + 1) / hood_segs)
        pts = [
            tilt_mat @ Vector((math.cos(a0) * r_h, 0.02, math.sin(a0) * r_h)),
            tilt_mat @ Vector((math.cos(a1) * r_h, 0.02, math.sin(a1) * r_h)),
            tilt_mat @ Vector((math.cos(a1) * r_h, -0.22, math.sin(a1) * r_h * 0.96)),
            tilt_mat @ Vector((math.cos(a0) * r_h, -0.22, math.sin(a0) * r_h * 0.96)),
        ]
        fv = bm.faces.new([bm.verts.new(p) for p in pts])
        fv.material_index = 0
        fv.smooth = True

    link_child_mesh(bm, "CurveMirror_Mesh", m_list, root)
    return root


def build_coastal_guardrail(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """潮風風化 Wビームガードレール 4.0m スパン (`CoastalGuardrail`)。"""
    root = new_parent_empty("CoastalGuardrail")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["guardrail"], mats["galvanized"], mats["rust"], mats["orange_pole"]]

    # 3本の支柱 (x = -1.70, 0.0, +1.70, 高さ 0.92m) — スペーサーブラケットは Wビーム背面に収める
    for px in (-1.70, 0.0, 1.70):
        add_cylinder_z_uv(
            bm, uv, Vector((px, 0.14, 0.45)), 0.058, 0.058, 0.90, segments=14, mat_idx=1
        )
        add_cylinder_z_uv(
            bm, uv, Vector((px, 0.14, 0.91)), 0.062, 0.048, 0.03, segments=14, mat_idx=2
        )
        add_uv_box(bm, uv, Vector((px, 0.065, 0.655)), Vector((0.10, 0.09, 0.22)), mat_idx=2)

    # 波型 W ビーム断面 (-2.00 -> +2.00)
    profile = [
        (-0.025, 0.50),
        (-0.065, 0.55),
        (-0.065, 0.61),
        (-0.012, 0.655),
        (-0.065, 0.70),
        (-0.065, 0.76),
        (-0.025, 0.81),
    ]
    thick = 0.018
    nx = 8
    xs = [-2.0 + 4.0 * i / nx for i in range(nx + 1)]
    rings_f = []
    rings_b = []
    for x in xs:
        rf = [bm.verts.new(Vector((x, py, pz))) for py, pz in profile]
        rb = [bm.verts.new(Vector((x, py + thick, pz))) for py, pz in profile]
        rings_f.append(rf)
        rings_b.append(rb)
    np_ = len(profile) - 1
    for i in range(nx):
        u0 = i / nx
        u1 = (i + 1) / nx
        for j in range(np_):
            v0 = j / np_
            v1 = (j + 1) / np_
            ff = bm.faces.new(
                (rings_f[i][j], rings_f[i + 1][j], rings_f[i + 1][j + 1], rings_f[i][j + 1])
            )
            ff.material_index = 0
            ff.smooth = True
            ff.loops[0][uv].uv = (u0, v0)
            ff.loops[1][uv].uv = (u1, v0)
            ff.loops[2][uv].uv = (u1, v1)
            ff.loops[3][uv].uv = (u0, v1)
            fb = bm.faces.new(
                (rings_b[i + 1][j], rings_b[i][j], rings_b[i][j + 1], rings_b[i + 1][j + 1])
            )
            fb.material_index = 0
            fb.smooth = True

    # 視線誘導標 (オレンジ反射デリネーター)
    for dx in (-1.70, 1.70):
        add_uv_box(bm, uv, Vector((dx, -0.055, 0.90)), Vector((0.06, 0.05, 0.14)), mat_idx=2)
        add_cylinder_between(
            bm, uv, Vector((dx, -0.085, 0.92)), Vector((dx, -0.098, 0.92)), 0.042, 0.042, mat_idx=3
        )

    link_child_mesh(bm, "CoastalGuardrail_Mesh", m_list, root)
    return root


def _build_pole_sign(
    name: str,
    pole_h: float,
    sign_mat: bpy.types.Material,
    mats: dict[str, bpy.types.Material],
    shape: str,
) -> bpy.types.Object:
    """標識 3種 (止まれ・踏切あり・国道134) の共通生成ヘルパー。"""
    root = new_parent_empty(name)
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["galvanized"], sign_mat, mats["rust"]]

    # ポール
    add_cylinder_z_uv(
        bm, uv, Vector((0.0, 0.0, pole_h * 0.5)), 0.036, 0.034, pole_h, segments=14, mat_idx=0
    )
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 0.04)), 0.065, 0.06, 0.08, segments=12, mat_idx=2)
    add_uv_box(bm, uv, Vector((0.0, -0.032, pole_h - 0.16)), Vector((0.12, 0.05, 0.05)), mat_idx=2)

    plate_z = pole_h - 0.16
    y_f = -0.068
    y_b = -0.052

    if shape == "triangle_down":
        # 逆三角形 (止まれ / R134)
        hw = 0.42
        z_top = plate_z + 0.34
        z_bot = plate_z - 0.38
        # UVは矩形 [0,1]x[0,1] に一致 (上辺=v0.92, 下頂点=v0.09)
        pts_f = [
            (Vector((-hw, y_f, z_top)), (0.05, 0.92)),
            (Vector((0.0, y_f, z_bot)), (0.50, 0.09)),
            (Vector((hw, y_f, z_top)), (0.95, 0.92)),
        ]
        vs_f = [bm.verts.new(p) for p, _ in pts_f]
        ff = bm.faces.new(vs_f)
        ff.material_index = 1
        for loop, (_, uv_c) in zip(ff.loops, pts_f, strict=True):
            loop[uv].uv = uv_c
        vs_b = [bm.verts.new(Vector((p.x, y_b, p.z))) for p, _ in pts_f]
        fb = bm.faces.new(list(reversed(vs_b)))
        fb.material_index = 0
        for i in range(3):
            ni = (i + 1) % 3
            fs = bm.faces.new((vs_f[i], vs_b[i], vs_b[ni], vs_f[ni]))
            fs.material_index = 0
    elif shape == "diamond":
        # ひし形 (踏切あり)
        r = 0.40
        pts_f = [
            (Vector((0.0, y_f, plate_z - r)), (0.04, 0.04)),
            (Vector((r, y_f, plate_z)), (0.96, 0.04)),
            (Vector((0.0, y_f, plate_z + r)), (0.96, 0.96)),
            (Vector((-r, y_f, plate_z)), (0.04, 0.96)),
        ]
        vs_f = [bm.verts.new(p) for p, _ in pts_f]
        ff = bm.faces.new(vs_f)
        ff.material_index = 1
        for loop, (_, uv_c) in zip(ff.loops, pts_f, strict=True):
            loop[uv].uv = uv_c
        vs_b = [bm.verts.new(Vector((p.x, y_b, p.z))) for p, _ in pts_f]
        fb = bm.faces.new(list(reversed(vs_b)))
        fb.material_index = 0
        for i in range(4):
            ni = (i + 1) % 4
            fs = bm.faces.new((vs_f[i], vs_b[i], vs_b[ni], vs_f[ni]))
            fs.material_index = 0
    else:  # "onigiri" (国道134 おにぎり形丸三角 — テクスチャ輪郭に完全一致)
        pts_2d = [
            (-0.30, 0.24),
            (-0.22, 0.31),
            (0.0, 0.33),
            (0.22, 0.31),
            (0.30, 0.24),
            (0.30, 0.11),
            (0.17, -0.14),
            (0.06, -0.30),
            (0.0, -0.33),
            (-0.06, -0.30),
            (-0.17, -0.14),
            (-0.30, 0.11),
        ]
        vs_f = []
        vs_b = []
        for px, pz in pts_2d:
            vs_f.append(bm.verts.new(Vector((px, y_f, plate_z + pz))))
            vs_b.append(bm.verts.new(Vector((px, y_b, plate_z + pz))))
        ff = bm.faces.new(vs_f)
        ff.material_index = 1
        for loop, (px, pz) in zip(ff.loops, pts_2d, strict=True):
            # テクスチャ 512px 内 onigiri_poly(1.0) の座標に一致 (r=0.33 -> 0.42 UV radius)
            loop[uv].uv = ((px / 0.78) + 0.5, (pz / 0.78) + 0.5)
        fb = bm.faces.new(list(reversed(vs_b)))
        fb.material_index = 0
        n_ = len(pts_2d)
        for i in range(n_):
            ni = (i + 1) % n_
            fs = bm.faces.new((vs_f[i], vs_b[i], vs_b[ni], vs_f[ni]))
            fs.material_index = 0

    link_child_mesh(bm, f"{name}_Mesh", m_list, root, smooth=False)
    return root


def build_station_shelter(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """鎌倉高校前 海側単式ホーム待合所 (`StationShelter`) — ベンチ・駅名標 EN08 付き。"""
    root = new_parent_empty("StationShelter")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [
        mats["enoden_dark_frame"],
        mats["concrete"],
        mats["wood_bench"],
        mats["station_board"],
        mats["shelter_roof"],
        mats["glass_windbreak"],
    ]

    w, d = 5.40, 2.30
    # 鉄骨柱 (前面中央の視界遮蔽を避け、左右2本+背面3本で駅名標を完全解放)
    for px in (-2.45, 2.45):
        add_uv_box(bm, uv, Vector((px, -0.92, 1.38)), Vector((0.11, 0.11, 2.76)), mat_idx=0)
    for px in (-2.45, 0.0, 2.45):
        add_uv_box(bm, uv, Vector((px, 0.92, 1.50)), Vector((0.11, 0.11, 3.00)), mat_idx=0)
        # 垂木梁 (キャンチレバー構造で中央も剛性確保)
        add_cylinder_between(
            bm, uv, Vector((px, -1.18, 2.74)), Vector((px, 1.18, 3.04)), 0.055, 0.055, mat_idx=0
        )

    # 桁梁
    add_uv_box(bm, uv, Vector((0.0, -0.92, 2.72)), Vector((w - 0.1, 0.10, 0.12)), mat_idx=0)
    add_uv_box(bm, uv, Vector((0.0, 0.92, 2.98)), Vector((w - 0.1, 0.10, 0.12)), mat_idx=0)

    # 傾斜折板屋根 (前低 2.76m / 後高 3.10m)
    r_mat = Matrix.Translation(Vector((0.0, 0.0, 2.94))) @ Matrix.Rotation(
        math.radians(7.2), 4, "X"
    )
    res_r = bmesh.ops.create_cube(
        bm, size=1.0, matrix=r_mat @ Matrix.Diagonal((w + 0.36, d + 0.56, 0.09, 1.0))
    )
    for vert in res_r["verts"]:
        for f in vert.link_faces:
            f.material_index = 4
            f.smooth = False
    # 屋根軒先エッジ
    add_uv_box(bm, uv, Vector((0.0, -1.42, 2.76)), Vector((w + 0.40, 0.07, 0.14)), mat_idx=0)

    # 背面コンクリート腰壁 & 風防ガラススクリーン
    add_uv_box(
        bm, uv, Vector((0.0, 1.00, 0.46)), Vector((w - 0.10, 0.18, 0.92)), mat_idx=1, uv_scale=0.55
    )
    add_uv_box(bm, uv, Vector((0.0, 0.98, 1.65)), Vector((w - 0.25, 0.025, 1.32)), mat_idx=5)

    # 木製ベンチ (鋳鉄脚 + 座板3本 + 背もたれ2本)
    for bx in (-1.35, 0.0, 1.35):
        add_uv_box(bm, uv, Vector((bx, 0.44, 0.22)), Vector((0.06, 0.42, 0.44)), mat_idx=0)
        add_uv_box(bm, uv, Vector((bx, 0.64, 0.58)), Vector((0.06, 0.06, 0.46)), mat_idx=0)
    for sy in (0.30, 0.44, 0.58):
        add_uv_box(
            bm, uv, Vector((0.0, sy, 0.44)), Vector((3.20, 0.11, 0.04)), mat_idx=2, uv_scale=0.8
        )
    for sz in (0.66, 0.81):
        add_uv_box(
            bm, uv, Vector((0.0, 0.61, sz)), Vector((3.20, 0.04, 0.12)), mat_idx=2, uv_scale=0.8
        )

    # 吊り下げ駅名標フレーム (かまくらこうこうまえ EN08, 両面読取可能)
    sb_z = 2.34
    add_uv_box(bm, uv, Vector((0.0, -0.82, sb_z)), Vector((1.78, 0.065, 0.68)), mat_idx=0)
    add_cylinder_between(
        bm,
        uv,
        Vector((-0.68, -0.82, sb_z + 0.34)),
        Vector((-0.68, -0.82, 2.75)),
        0.016,
        0.016,
        mat_idx=0,
    )
    add_cylinder_between(
        bm,
        uv,
        Vector((0.68, -0.82, sb_z + 0.34)),
        Vector((0.68, -0.82, 2.75)),
        0.016,
        0.016,
        mat_idx=0,
    )
    add_quad_facing_minus_y(
        bm, uv, Vector((0.0, -0.858, sb_z)), 1.68, 0.62, mat_idx=3, double_sided=True
    )
    # 背面クアッドの位置をフレーム反対面に合わせる (double_sided の offset 0.032 だと枠内部に入るため別追加)
    pts_back = [
        Vector((0.84, -0.782, sb_z - 0.31)),
        Vector((-0.84, -0.782, sb_z - 0.31)),
        Vector((-0.84, -0.782, sb_z + 0.31)),
        Vector((0.84, -0.782, sb_z + 0.31)),
    ]
    fb = bm.faces.new([bm.verts.new(p) for p in pts_back])
    fb.material_index = 3
    fb.loops[0][uv].uv = (0.0, 0.0)
    fb.loops[1][uv].uv = (1.0, 0.0)
    fb.loops[2][uv].uv = (1.0, 1.0)
    fb.loops[3][uv].uv = (0.0, 1.0)

    link_child_mesh(bm, "StationShelter_Mesh", m_list, root)
    return root


def build_coastal_street_lamp(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """潮風風化 沿岸街灯 (`CoastalStreetLamp`) — 湾曲アーム + 発光ナトリウム/LED レンズ。"""
    root = new_parent_empty("CoastalStreetLamp")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["galvanized"], mats["dark_steel"], mats["rust"], mats["street_lamp_lens"]]

    # ベース & テーパー支柱 (6.10m)
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 0.06)), 0.17, 0.15, 0.12, segments=14, mat_idx=2)
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 0.42)), 0.125, 0.105, 0.64, segments=16, mat_idx=0)
    add_cylinder_z_uv(bm, uv, Vector((0.0, 0.0, 3.05)), 0.088, 0.056, 4.90, segments=16, mat_idx=0)

    # 湾曲スワンネックアーム (-Y_blender / +Z_gltf 方向へ +1.35m)
    pts = [
        Vector((0.0, 0.0, 5.45)),
        Vector((0.0, -0.18, 5.82)),
        Vector((0.0, -0.58, 6.08)),
        Vector((0.0, -1.04, 6.18)),
        Vector((0.0, -1.35, 6.14)),
    ]
    for i in range(len(pts) - 1):
        add_cylinder_between(bm, uv, pts[i], pts[i + 1], 0.044, 0.036, segments=12, mat_idx=0)

    # 器具ハウジング & 暖色発光レンズ
    add_uv_box(bm, uv, Vector((0.0, -1.46, 6.13)), Vector((0.30, 0.56, 0.12)), mat_idx=1)
    add_uv_box(bm, uv, Vector((0.0, -1.46, 6.05)), Vector((0.24, 0.44, 0.04)), mat_idx=3)

    link_child_mesh(bm, "CoastalStreetLamp_Mesh", m_list, root)
    return root


# ==============================================================================
# メインビルド & 360度レビューレンダリング
# ==============================================================================


def build_all_props(output_glb: Path) -> int:
    clean_scene()

    with tempfile.TemporaryDirectory(prefix="enoshima_props_tex_") as tmp_dir:
        tp = _generate_props_textures(Path(tmp_dir))

        mats = {
            "hazard": create_textured_mat(
                "Prop_HazardWeathered", tp["hazard_albedo"], roughness_path=tp["hazard_roughness"]
            ),
            "concrete": create_textured_mat("Prop_ConcreteCoastal", tp["concrete"], roughness=0.88),
            "guardrail": create_textured_mat(
                "Prop_GuardrailPatina", tp["guardrail"], roughness=0.58, metallic=0.45
            ),
            "sign_tomare": create_textured_mat(
                "Prop_SignTomare", tp["sign_tomare"], roughness=0.34, extension="EXTEND"
            ),
            "sign_fumikiri": create_textured_mat(
                "Prop_SignFumikiri", tp["sign_fumikiri"], roughness=0.34, extension="EXTEND"
            ),
            "sign_r134": create_textured_mat(
                "Prop_SignR134", tp["sign_r134"], roughness=0.34, extension="EXTEND"
            ),
            "station_board": create_textured_mat(
                "Prop_StationBoard", tp["station_board"], roughness=0.38, extension="EXTEND"
            ),
            "arrow_left": create_textured_mat(
                "Prop_ArrowLeft",
                tp["arrow_left"],
                roughness=0.22,
                emission_strength=3.6,
                extension="EXTEND",
            ),
            "arrow_right": create_textured_mat(
                "Prop_ArrowRight",
                tp["arrow_right"],
                roughness=0.22,
                emission_strength=3.6,
                extension="EXTEND",
            ),
            "dark_steel": create_pbr_material(
                "Prop_DarkSteel", (0.12, 0.13, 0.14, 1.0), metallic=0.52, roughness=0.62
            ),
            "galvanized": create_pbr_material(
                "Prop_GalvanizedCoastal", (0.64, 0.67, 0.66, 1.0), metallic=0.55, roughness=0.54
            ),
            "aluminum": create_pbr_material(
                "Prop_AluminumBell", (0.74, 0.76, 0.78, 1.0), metallic=0.85, roughness=0.28
            ),
            "rust": create_pbr_material(
                "Prop_CoastalRust", (0.36, 0.19, 0.11, 1.0), metallic=0.25, roughness=0.84
            ),
            "orange_pole": create_pbr_material(
                "Prop_CurveMirrorOrange", (0.86, 0.30, 0.05, 1.0), roughness=0.42
            ),
            "mirror_glass": create_pbr_material(
                "Prop_ConvexMirror", (0.94, 0.96, 0.98, 1.0), metallic=0.95, roughness=0.04
            ),
            "insulator": create_pbr_material(
                "Prop_CeramicInsulator", (0.78, 0.77, 0.72, 1.0), roughness=0.22
            ),
            "red_reflector": create_pbr_material(
                "Prop_RedReflector",
                (0.82, 0.08, 0.06, 1.0),
                roughness=0.26,
                emission_color=(1.0, 0.12, 0.08, 1.0),
                emission_strength=0.4,
            ),
            "lamp_lampleft": create_pbr_material(
                "Prop_FumikiriLampLeft",
                (0.95, 0.06, 0.04, 1.0),
                roughness=0.14,
                emission_color=(1.0, 0.08, 0.04, 1.0),
                emission_strength=6.0,
            ),
            "lamp_lampright": create_pbr_material(
                "Prop_FumikiriLampRight",
                (0.45, 0.04, 0.04, 1.0),
                roughness=0.18,
                emission_color=(1.0, 0.08, 0.04, 1.0),
                emission_strength=1.5,
            ),
            "enoden_dark_frame": create_pbr_material(
                "Prop_ShelterFrame", (0.14, 0.18, 0.16, 1.0), metallic=0.35, roughness=0.66
            ),
            "shelter_roof": create_pbr_material(
                "Prop_ShelterRoof", (0.28, 0.30, 0.29, 1.0), metallic=0.28, roughness=0.72
            ),
            "wood_bench": create_pbr_material(
                "Prop_WoodBench", (0.42, 0.27, 0.16, 1.0), roughness=0.76
            ),
            "glass_windbreak": create_pbr_material(
                "Prop_WindbreakGlass", (0.68, 0.78, 0.80, 1.0), roughness=0.10, alpha=0.28, ior=1.52
            ),
            "street_lamp_lens": create_pbr_material(
                "Prop_StreetLampLens",
                (1.0, 0.90, 0.68, 1.0),
                roughness=0.18,
                emission_color=(1.0, 0.82, 0.45, 1.0),
                emission_strength=4.5,
            ),
        }

        # 全12プロップをそれぞれの原点 (0,0,0) で構築
        build_fumikiri_warning_post(mats)
        build_fumikiri_gate_unit(mats)
        build_fumikiri_gate_arm(mats)
        build_catenary_mast(mats)
        build_utility_pole(mats)
        build_curve_mirror(mats)
        build_coastal_guardrail(mats)
        _build_pole_sign("SignTomare", 2.50, mats["sign_tomare"], mats, "triangle_down")
        _build_pole_sign("SignFumikiri", 2.60, mats["sign_fumikiri"], mats, "diamond")
        _build_pole_sign("SignR134", 2.85, mats["sign_r134"], mats, "onigiri")
        build_station_shelter(mats)
        build_coastal_street_lamp(mats)

        return export_glb(output_glb, draco=True, draco_level=6)


def inspect_glb_summary(glb_path: Path) -> dict[str, object]:
    data = glb_path.read_bytes()
    json_len = struct.unpack("<I", data[12:16])[0]
    gltf = json.loads(data[20 : 20 + json_len].decode("utf-8"))
    roots = []
    for n in gltf.get("nodes", []):
        if n.get("name") in {
            "FumikiriWarningPost",
            "FumikiriGateUnit",
            "FumikiriGateArm",
            "CatenaryMast",
            "UtilityPole",
            "CurveMirror",
            "CoastalGuardrail",
            "SignTomare",
            "SignFumikiri",
            "SignR134",
            "StationShelter",
            "CoastalStreetLamp",
            "LampLeft",
            "LampRight",
            "ArrowLeft",
            "ArrowRight",
        }:
            roots.append(n["name"])
    return {"file_kb": round(glb_path.stat().st_size / 1024.0, 1), "named_nodes": roots}


def render_360_review(glb_path: Path, review_dir: Path) -> list[Path]:
    clean_scene()
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    # 全プロップをショーケース状に横一列に並べて360度確認 (GateArm は GateUnit 上で組付確認)
    layout = {
        "FumikiriWarningPost": (-10.5, 0.0, 0.0),
        "FumikiriGateUnit": (-8.4, 0.0, 0.0),
        "FumikiriGateArm": (-8.4, -0.34, 0.96),
        "CatenaryMast": (-3.0, 0.0, 0.0),
        "CurveMirror": (1.0, 0.0, 0.0),
        "SignTomare": (2.6, 0.0, 0.0),
        "SignFumikiri": (4.0, 0.0, 0.0),
        "SignR134": (5.4, 0.0, 0.0),
        "CoastalGuardrail": (8.5, 0.0, 0.0),
        "StationShelter": (14.5, 1.5, 0.0),
        "CoastalStreetLamp": (19.5, 0.0, 0.0),
        "UtilityPole": (22.5, 0.0, 0.0),
    }
    for obj_name, pos in layout.items():
        obj = bpy.data.objects.get(obj_name)
        if obj is not None:
            obj.location = Vector(pos)

    bpy.ops.mesh.primitive_plane_add(size=80.0, location=(6.0, 0.0, 0.0))
    ground = bpy.context.active_object
    ground.data.materials.append(
        create_pbr_material("ReviewGround", (0.28, 0.30, 0.32, 1.0), roughness=0.92)
    )

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.2
    sun_data.color = (1.0, 0.90, 0.78)
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sun_obj.rotation_euler = (math.radians(56), math.radians(10), math.radians(145))
    bpy.context.scene.collection.objects.link(sun_obj)

    fill_data = bpy.data.lights.new("Fill", type="AREA")
    fill_data.energy = 1100.0
    fill_data.size = 24.0
    fill_obj = bpy.data.objects.new("Fill", fill_data)
    fill_obj.location = (6.0, -22.0, 12.0)
    bpy.context.scene.collection.objects.link(fill_obj)

    world = bpy.context.scene.world or bpy.data.worlds.new("ReviewWorld")
    bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg is not None:
        bg.inputs[0].default_value = (0.52, 0.66, 0.84, 1.0)
        bg.inputs[1].default_value = 0.78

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
        ("overview_front", (5.5, -36.0, 7.2), (5.5, 0.0, 3.0), 30.0),
        ("overview_back", (5.5, 28.0, 6.5), (5.5, 0.0, 3.0), 34.0),
        ("overview_left", (-24.0, -10.0, 6.5), (4.0, 0.0, 3.2), 34.0),
        ("overview_right", (36.0, -10.0, 6.5), (8.0, 0.0, 3.2), 34.0),
        ("overview_top", (5.5, -14.0, 34.0), (5.5, 0.0, 1.5), 34.0),
        ("closeup_fumikiri", (-8.5, -6.2, 2.0), (-8.5, 0.0, 1.9), 42.0),
        ("closeup_signs", (3.8, -5.8, 2.0), (3.8, 0.0, 1.9), 44.0),
        ("closeup_shelter", (14.5, -6.2, 1.9), (14.5, 1.4, 1.6), 40.0),
        ("closeup_pole_lamp", (21.0, -18.5, 6.2), (21.0, 0.0, 5.8), 32.0),
        ("closeup_guardrail", (8.5, -4.8, 1.15), (8.5, 0.0, 0.65), 42.0),
        ("closeup_mirror", (1.0, -3.6, 2.35), (1.0, 0.0, 2.45), 45.0),
    ]

    review_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    for label, pos, tgt, lens in angles:
        cam_data.lens = lens
        cam_obj.location = Vector(pos)
        cam_obj.rotation_euler = (Vector(tgt) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
        out = review_dir / f"props_{label}.png"
        scene.render.filepath = str(out)
        bpy.ops.render.render(write_still=True)
        paths.append(out)
    return paths


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Enoshima crossing & roadside props GLB.")
    parser.add_argument(
        "--render-review", action="store_true", help="Render 360-degree review PNGs."
    )
    parser.add_argument(
        "--review-dir", type=str, default="", help="Output directory for review PNGs."
    )
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    args = parser.parse_args(argv)

    repo_root = resolve_repo_root(__file__)
    output_glb = repo_root / "apps" / "web" / "public" / "models" / "enoshima_crossing_props.glb"
    size_bytes = build_all_props(output_glb)
    info = inspect_glb_summary(output_glb)
    print(f"Exported {output_glb.name}: {size_bytes / 1024:.1f} KB")
    print(json.dumps(info, ensure_ascii=False))

    if args.render_review:
        review_dir = (
            Path(args.review_dir)
            if args.review_dir
            else (repo_root / ".cache" / "blender_review_props")
        )
        paths = render_360_review(output_glb, review_dir)
        print(f"Rendered {len(paths)} review PNGs to {review_dir}")


if __name__ == "__main__":
    main()
