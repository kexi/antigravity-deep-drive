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
Blender Procedural Modeling Script: 江の島 仲見世町並み・サムエルコッキング苑・沿岸植生・港湾プロップキット (Phase 3)

出力アセット (Draco 圧縮 GLB):
  apps/web/public/models/enoshima_architecture_kit.glb

座標規約 (Blender Z-up → glTF/Three.js Y-up 自動変換):
  - 実寸スケール (1 unit = 1.0m)
  - 全ルートノード原点 (0, 0, 0) = 底面中央ピボット (y=0接地; 仲見世店舗は坂道追従用スカート y=-1.8..0m 付き)
  - 正面 (店舗入口・のれん・サムエルコッキング苑入口): Blender -Y → glTF/Three.js +Z

収録ルートノード名 & 植物サブメッシュ分離規約:
  1. NakamiseShop_A (海産物/貝細工 2階建 — 緑青銅瓦・白庇・1F透過ショーケース・2F縦格子・のれん「貝細工」)
  2. NakamiseShop_B (しらす料理 2階建 — 燻し本瓦・提灯・室外機・竪樋・袖看板・のれん「しらす」)
  3. NakamiseShop_C (甘味/饅頭角店 2階建 — 緑青銅瓦・暖色展示棚ガラス・のれん「江の島」)
  4. SamuelCockingPavilion (実写 15: シーキャンドル足元の円弧コンクリート列柱エントランス館・上階展望手すり・石段・花壇)
  5. CoastalPineTree (クロマツ — 子メッシュ `CoastalPineTree_Trunk` / `CoastalPineTree_Foliage` alphaTest cutout!)
  6. CoastalEvergreenTree (タブノキ/スダジイ — `CoastalEvergreenTree_Trunk` / `CoastalEvergreenTree_Foliage`)
  7. CoastalShrubCluster (トベラ/ツバキ低木 — `CoastalShrubCluster_Trunk` / `CoastalShrubCluster_Foliage`)
  8. CoastalPalmTree (ヤシ — `CoastalPalmTree_Trunk` / `CoastalPalmTree_Foliage`)
  9. HarborBoatTrailer (実写 17: 湘南港 陸上係留ディンギー+青いシート+マスト+トレーラー)
  10. MarinaTwinLamp (実写 17: 湘南港 双腕亜鉛メッキ街灯)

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
import numpy as np

# isort: split
# Why not: bpy 単体 wheel では import bpy 後に bmesh / mathutils が sys.modules へ登録されるため。
import bmesh
from mathutils import Matrix, Vector

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from common.export_utils import export_glb  # noqa: E402
from common.scene_utils import clean_scene, resolve_repo_root  # noqa: E402

# ==============================================================================
# numpy PBR トリプレット & Pillow のれん・アルファ抜き植物カード生成
# ==============================================================================


def _save_rgb_jpeg(arr: np.ndarray, path: Path, quality: int = 84) -> Path:
    h, w = arr.shape[:2]
    rgba = np.ones((h, w, 4), dtype=np.float32)
    rgba[:, :, :3] = np.clip(arr, 0, 255).astype(np.float32) / 255.0
    img = bpy.data.images.new(f"tmp_{path.stem}", width=w, height=h, alpha=False)
    img.pixels.foreach_set(rgba[::-1].ravel())
    img.filepath_raw = str(path)
    img.file_format = "JPEG"
    scene = bpy.context.scene
    prev_q = scene.render.image_settings.quality
    scene.render.image_settings.quality = quality
    img.save()
    scene.render.image_settings.quality = prev_q
    bpy.data.images.remove(img)
    return path


def _height_to_normal(height: np.ndarray, strength: float = 3.0) -> np.ndarray:
    dx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * strength
    dy = (np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * strength
    nx, ny, nz = -dx, dy, np.ones_like(height)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-8)
    rgb = np.stack([nx * inv * 0.5 + 0.5, ny * inv * 0.5 + 0.5, nz * inv * 0.5 + 0.5], axis=-1)
    return np.clip(rgb * 255.0, 0, 255).astype(np.uint8)


def _tile_noise(sz: int, seed: int, freq_x: int, freq_y: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    g = rng.random((freq_y, freq_x), dtype=np.float32)
    yy = np.linspace(0, freq_y, sz, endpoint=False)
    xx = np.linspace(0, freq_x, sz, endpoint=False)
    yi, xi = yy.astype(np.int32), xx.astype(np.int32)
    yf = (yy - yi)[:, None]
    xf = (xx - xi)[None, :]
    yf = yf * yf * (3.0 - 2.0 * yf)
    xf = xf * xf * (3.0 - 2.0 * xf)
    yi1, xi1 = (yi + 1) % freq_y, (xi + 1) % freq_x
    return (g[yi[:, None], xi[None, :]] * (1 - xf) + g[yi[:, None], xi1[None, :]] * xf) * (
        1 - yf
    ) + (g[yi1[:, None], xi[None, :]] * (1 - xf) + g[yi1[:, None], xi1[None, :]] * xf) * yf


def _fbm(sz: int, seed: int, octaves: list[tuple[int, float]]) -> np.ndarray:
    acc = np.zeros((sz, sz), dtype=np.float32)
    tot = 0.0
    for i, (f, a) in enumerate(octaves):
        acc += _tile_noise(sz, seed + i * 29, f, f) * a
        tot += a
    return acc / max(tot, 1e-6)


def _generate_arch_pbr(out_dir: Path) -> dict[str, tuple[Path, Path, Path]]:
    sz = 512
    yy, xx = np.mgrid[0:sz, 0:sz].astype(np.float32)
    u, v = xx / sz, yy / sz
    res: dict[str, tuple[Path, Path, Path]] = {}

    def save_set(key: str, alb: np.ndarray, hgt: np.ndarray, rgh: np.ndarray, ns: float) -> None:
        pa = _save_rgb_jpeg(alb, out_dir / f"{key}_c.jpg", 84)
        pn = _save_rgb_jpeg(_height_to_normal(hgt, ns), out_dir / f"{key}_n.jpg", 80)
        rr = np.repeat(np.clip(rgh * 255.0, 0, 255).astype(np.uint8)[:, :, None], 3, axis=2)
        pr = _save_rgb_jpeg(rr, out_dir / f"{key}_r.jpg", 78)
        res[key] = (pa, pn, pr)

    # 杉板外壁
    cw = np.sin((u * 26.0 + _fbm(sz, 11, [(4, 0.6), (12, 0.4)]) * 4.0) * math.pi)
    cn = _tile_noise(sz, 17, 16, 80)
    planks = np.where(np.mod(u * 10.0, 1.0) < 0.04, 0.42, 1.0)
    alb = (
        np.array([78.0, 56.0, 40.0]) * (0.84 + 0.18 * cw[:, :, None] + 0.14 * cn[:, :, None])
    ) * planks[:, :, None]
    save_set(
        "cedar_dark", alb, 0.55 * planks + 0.25 * cn + 0.2 * (0.5 + 0.5 * cw), 0.72 + 0.18 * cn, 3.8
    )

    # 淡緑青銅瓦 (実写 18)
    ribs = 0.5 + 0.5 * np.cos(u * 2.0 * math.pi * 16.0)
    step = np.clip((np.mod(v * 14.0, 1.0) - 0.06) / 0.12, 0.0, 1.0)
    rn = _fbm(sz, 23, [(8, 0.5), (24, 0.35), (64, 0.15)])
    t = np.clip(ribs * 0.72 + step * 0.28, 0.0, 1.0)[:, :, None]
    alb = (np.array([72.0, 98.0, 88.0]) * (1 - t) + np.array([128.0, 158.0, 142.0]) * t) * (
        0.88 + 0.20 * rn[:, :, None]
    )
    save_set("verdigris_tile", alb, ribs * 0.65 + step * 0.25 + rn * 0.10, 0.46 + 0.30 * rn, 5.0)

    # 燻し瓦
    kr = 0.5 + 0.5 * np.cos(u * 2.0 * math.pi * 18.0)
    kn = _fbm(sz, 31, [(8, 0.5), (24, 0.35), (64, 0.15)])
    alb = (
        np.array([44.0, 50.0, 54.0]) * (1 - kr[:, :, None])
        + np.array([86.0, 94.0, 98.0]) * kr[:, :, None]
    ) * (0.86 + 0.22 * kn[:, :, None])
    save_set("kawara_tile", alb, kr * 0.7 + kn * 0.3, 0.40 + 0.32 * kn, 5.2)

    # 漆喰壁
    sn = _fbm(sz, 41, [(6, 0.5), (20, 0.3), (64, 0.2)])
    rain = _tile_noise(sz, 43, 30, 3)
    alb = np.array([228.0, 222.0, 208.0]) * (
        0.93 + 0.09 * sn[:, :, None] - 0.14 * rain[:, :, None] * (1.0 - v[:, :, None])
    )
    save_set("plaster_wall", alb, sn, 0.80 + 0.14 * sn, 1.8)

    # 打ち放しコンクリート (サムエル・コッキング苑)
    bn = _fbm(sz, 53, [(6, 0.5), (18, 0.3), (64, 0.2)])
    j = ((np.mod(u * 4.0, 1.0) < 0.015) | (np.mod(v * 4.0, 1.0) < 0.015)).astype(np.float32)
    rs = _tile_noise(sz, 59, 28, 3)
    alb = np.array([170.0, 168.0, 162.0]) * (
        0.88 + 0.16 * bn[:, :, None] - 0.12 * rs[:, :, None] - 0.16 * j[:, :, None]
    )
    save_set("pavilion_concrete", alb, 0.7 * bn + 0.3 * (1 - j), 0.74 + 0.18 * bn, 2.6)

    # 樹皮 (クロマツ/タブノキ)
    bk = _fbm(sz, 71, [(12, 0.55), (36, 0.30), (96, 0.15)])
    furrow = 0.5 + 0.5 * np.sin((u * 18.0 + bk * 3.8) * math.pi)
    alb = np.array([76.0, 56.0, 42.0]) * (0.65 + 0.45 * furrow[:, :, None] + 0.16 * bk[:, :, None])
    save_set("bark", alb, furrow * 0.7 + bk * 0.3, 0.88 + 0.10 * bk, 5.6)

    return res


def _generate_pillow_textures(out_dir: Path) -> dict[str, Path]:
    """uv + Pillow で暖簾・ショーケース内観・植物アルファ抜きカード RGBA PNG を生成する。"""
    helper = r"""
import json, math, random, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

out_dir = Path(sys.argv[1])
out_dir.mkdir(parents=True, exist_ok=True)
rng = random.Random(2026)

def load_jp(size):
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

paths = {}

# 1. 仲見世 のれん 3種
for key, txt, bg, fg in [
    ("noren_kaizaiku", "貝細工", (34, 62, 86), (244, 240, 228)),
    ("noren_shirasu", "しらす", (142, 42, 34), (248, 242, 226)),
    ("noren_enoshima", "江の島", (32, 74, 58), (248, 242, 224)),
]:
    img = Image.new("RGB", (512, 256), bg)
    d = ImageDraw.Draw(img)
    # 3枚分割スリット風ライン
    for x in (170, 342):
        d.rectangle([x - 4, 34, x + 4, 256], fill=(max(0, bg[0] - 20), max(0, bg[1] - 20), max(0, bg[2] - 20)))
    d.rectangle([0, 0, 511, 22], fill=(max(0, bg[0] - 18), max(0, bg[1] - 18), max(0, bg[2] - 18)))
    f = load_jp(96)
    for idx, ch in enumerate(txt):
        d.text((85 + idx * 171, 140), ch, font=f, fill=fg, anchor="mm")
    p = out_dir / f"{key}.jpg"
    img.save(p, "JPEG", quality=86)
    paths[key] = str(p)

# 2. 店舗1F ショーケース内観 (実写 18: 棚・照明・土産品の奥行表現)
sc = Image.new("RGB", (512, 256), (48, 44, 38))
sd = ImageDraw.Draw(sc)
# 天井蛍光灯ストリップ & 奥棚
sd.rectangle([20, 12, 492, 32], fill=(246, 236, 206))
sd.rectangle([0, 36, 512, 165], fill=(64, 58, 50))
for sx in range(28, 480, 74):
    sd.rectangle([sx, 58, sx + 56, 146], fill=(122, 108, 86), outline=(42, 36, 28), width=3)
    for j in range(3):
        c = [(196, 164, 118), (156, 186, 204), (218, 126, 98), (224, 214, 184)][(sx + j) % 4]
        sd.rectangle([sx + 8 + j * 14, 72 + (j % 2) * 28, sx + 20 + j * 14, 108 + (j % 2) * 24], fill=c)
# 下部ブルー/木製カウンター
sd.rectangle([0, 165, 512, 256], fill=(82, 128, 148))
sd.rectangle([0, 162, 512, 174], fill=(196, 182, 158))
p = out_dir / "shop_showcase.jpg"
sc.save(p, "JPEG", quality=86)
paths["shop_showcase"] = str(p)

# 3. クロマツ針葉クラスター (RGBA アルファ抜き!)
def make_pine_card(path):
    sz = 512
    im = Image.new("RGBA", (sz, sz), (0, 0, 0, 0))
    dr = ImageDraw.Draw(im)
    # 中心から放射状に重なるクロマツ針葉ファン
    for _ in range(38):
        cx = sz * 0.5 + rng.uniform(-145, 145)
        cy = sz * 0.52 + rng.uniform(-125, 120)
        n_n = rng.randint(14, 22)
        shade = rng.uniform(0.72, 1.18)
        for k in range(n_n):
            a = rng.uniform(-math.pi, math.pi)
            ln = rng.uniform(38, 82)
            ex, ey = cx + math.cos(a) * ln, cy + math.sin(a) * ln
            r = int(min(140, 28 * shade + rng.uniform(-6, 8)))
            g = int(min(165, 62 * shade + rng.uniform(-8, 12)))
            b = int(min(120, 32 * shade + rng.uniform(-6, 8)))
            dr.line([(cx, cy), (ex, ey)], fill=(r, g, b, 255), width=rng.randint(5, 8))
    im.save(path, "PNG", optimize=True)
    return str(path)

# 4. 常緑広葉樹・低木リーフクラスター (タブノキ / スダジイ / トベラ)
def make_leaf_card(path, base_rgb, count=95):
    sz = 512
    im = Image.new("RGBA", (sz, sz), (0, 0, 0, 0))
    dr = ImageDraw.Draw(im)
    for _ in range(count):
        ang_p = rng.uniform(0, 2 * math.pi)
        dist = rng.uniform(0.0, 185.0) ** 0.94
        cx = sz * 0.5 + math.cos(ang_p) * dist
        cy = sz * 0.5 + math.sin(ang_p) * dist * 0.92
        la = rng.uniform(0, 2 * math.pi)
        lx, ly = rng.uniform(22, 42), rng.uniform(11, 21)
        shade = 0.65 + 0.55 * (1.0 - dist / 210.0) + rng.uniform(-0.12, 0.14)
        col = (
            max(14, min(190, int(base_rgb[0] * shade))),
            max(22, min(205, int(base_rgb[1] * shade))),
            max(14, min(160, int(base_rgb[2] * shade))),
            255,
        )
        pts = []
        for s in range(8):
            t = s * 2 * math.pi / 8
            px = math.cos(t) * lx
            py = math.sin(t) * ly
            rx = cx + px * math.cos(la) - py * math.sin(la)
            ry = cy + px * math.sin(la) + py * math.cos(la)
            pts.append((rx, ry))
        dr.polygon(pts, fill=col)
    im.save(path, "PNG", optimize=True)
    return str(path)

# 5. ヤシ羽状葉フロンブレード (RGBA アルファ抜き!)
def make_palm_frond(path):
    w, h = 512, 256
    im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    dr = ImageDraw.Draw(im)
    dr.line([(16, h * 0.5), (w - 18, h * 0.5)], fill=(66, 94, 42, 255), width=10)
    for i in range(28):
        t = i / 27.0
        bx = 24 + t * (w - 50)
        lf_len = math.sin(t * math.pi) * 112.0 + 18.0
        for sgn in (-1, 1):
            tip_x = bx + 24.0 * (0.4 + t * 0.6)
            tip_y = h * 0.5 + sgn * lf_len
            c = (44 + int(t * 20), 86 + int(t * 24), 38, 255)
            dr.polygon([(bx - 5, h * 0.5), (bx + 6, h * 0.5), (tip_x, tip_y)], fill=c)
    im.save(path, "PNG", optimize=True)
    return str(path)

paths["pine_cutout"] = make_pine_card(out_dir / "foliage_pine_cutout.png")
paths["evergreen_cutout"] = make_leaf_card(out_dir / "foliage_evergreen_cutout.png", (42, 78, 40), 110)
paths["shrub_cutout"] = make_leaf_card(out_dir / "foliage_shrub_cutout.png", (52, 92, 42), 105)
paths["palm_cutout"] = make_palm_frond(out_dir / "foliage_palm_cutout.png")

print(json.dumps(paths))
"""
    res = subprocess.run(
        ["uv", "run", "--offline", "--with", "pillow", "python3", "-c", helper, str(out_dir)],
        check=True,
        capture_output=True,
        text=True,
    )
    raw = json.loads(res.stdout.strip().splitlines()[-1])
    return {k: Path(v) for k, v in raw.items()}


# ==============================================================================
# マテリアルヘルパー
# ==============================================================================


def make_pbr_mat(
    name: str,
    color: tuple[float, float, float, float],
    *,
    metallic: float = 0.0,
    roughness: float = 0.5,
    emission_color: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = color
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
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


def make_triplet_mat(
    name: str,
    albedo: Path,
    normal: Path,
    rough: Path,
    *,
    metallic: float = 0.0,
    normal_strength: float = 1.0,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")

    def limg(p: Path, nc: bool) -> bpy.types.Image:
        im = bpy.data.images.load(str(p), check_existing=True)
        if nc:
            im.colorspace_settings.name = "Non-Color"
        im.pack()
        return im

    ta = nt.nodes.new("ShaderNodeTexImage")
    ta.image = limg(albedo, False)
    nt.links.new(ta.outputs["Color"], bsdf.inputs["Base Color"])

    tr = nt.nodes.new("ShaderNodeTexImage")
    tr.image = limg(rough, True)
    nt.links.new(tr.outputs["Color"], bsdf.inputs["Roughness"])

    tn = nt.nodes.new("ShaderNodeTexImage")
    tn.image = limg(normal, True)
    nm = nt.nodes.new("ShaderNodeNormalMap")
    nm.inputs["Strength"].default_value = normal_strength
    nt.links.new(tn.outputs["Color"], nm.inputs["Color"])
    nt.links.new(nm.outputs["Normal"], bsdf.inputs["Normal"])
    bsdf.inputs["Metallic"].default_value = metallic
    return mat


def make_cutout_foliage_mat(name: str, rgba_png: Path) -> bpy.types.Material:
    """glTF alphaMode='MASK' で出力されるアルファカットアウト植物マテリアル。"""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    mat.use_backface_culling = False
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    im = bpy.data.images.load(str(rgba_png), check_existing=True)
    im.pack()
    tx = nt.nodes.new("ShaderNodeTexImage")
    tx.image = im
    tx.extension = "CLIP"
    nt.links.new(tx.outputs["Color"], bsdf.inputs["Base Color"])
    # glTF exporter が MASK モードへ確実にエクスポートするよう GREATER_THAN を挟む
    gt = nt.nodes.new("ShaderNodeMath")
    gt.operation = "GREATER_THAN"
    gt.inputs[1].default_value = 0.42
    nt.links.new(tx.outputs["Alpha"], gt.inputs[0])
    nt.links.new(gt.outputs["Value"], bsdf.inputs["Alpha"])
    bsdf.inputs["Roughness"].default_value = 0.78
    if hasattr(mat, "surface_render_method"):
        mat.surface_render_method = "DITHERED"
    return mat


def make_tex_mat(
    name: str, path: Path, *, roughness: float = 0.55, emission_strength: float = 0.0
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    im = bpy.data.images.load(str(path), check_existing=True)
    im.pack()
    tx = nt.nodes.new("ShaderNodeTexImage")
    tx.image = im
    tx.extension = "EXTEND"
    nt.links.new(tx.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = roughness
    if emission_strength > 0.0 and "Emission Color" in bsdf.inputs:
        nt.links.new(tx.outputs["Color"], bsdf.inputs["Emission Color"])
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


# ==============================================================================
# BMesh ヘルパー
# ==============================================================================


def new_root(name: str) -> bpy.types.Object:
    obj = bpy.data.objects.new(name, None)
    obj.location = Vector((0.0, 0.0, 0.0))
    bpy.context.scene.collection.objects.link(obj)
    return obj


def link_mesh(
    bm: bmesh.types.BMesh,
    name: str,
    materials: list[bpy.types.Material],
    parent: bpy.types.Object,
    *,
    smooth: bool = True,
    auto_smooth_deg: float = 42.0,
) -> bpy.types.Object:
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    if smooth and auto_smooth_deg < 179.0:
        sr = math.radians(auto_smooth_deg)
        edges = [e for e in bm.edges if len(e.link_faces) == 2 and e.calc_face_angle(0.0) > sr]
        if edges:
            bmesh.ops.split_edges(bm, edges=edges)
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


def add_box(
    bm: bmesh.types.BMesh,
    uv,
    center: Vector,
    size: Vector,
    *,
    mat_idx: int = 0,
    rot_x: float = 0.0,
    rot_z: float = 0.0,
    uv_scale: float = 0.45,
) -> None:
    mat = (
        Matrix.Translation(center)
        @ Matrix.Rotation(rot_z, 4, "Z")
        @ Matrix.Rotation(rot_x, 4, "X")
        @ Matrix.Diagonal((size.x, size.y, size.z, 1.0))
    )
    res = bmesh.ops.create_cube(bm, size=1.0, matrix=mat)
    inv = mat.inverted()
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = False
            for lp in f.loops:
                co = inv @ lp.vert.co
                n = f.normal
                if abs(n.z) >= abs(n.x) and abs(n.z) >= abs(n.y):
                    lp[uv].uv = (co.x * size.x * uv_scale + 0.5, co.y * size.y * uv_scale + 0.5)
                elif abs(n.x) >= abs(n.y):
                    lp[uv].uv = (co.y * size.y * uv_scale + 0.5, co.z * size.z * uv_scale + 0.5)
                else:
                    lp[uv].uv = (co.x * size.x * uv_scale + 0.5, co.z * size.z * uv_scale + 0.5)


def add_cyl_between(
    bm: bmesh.types.BMesh,
    uv,
    p0: Vector,
    p1: Vector,
    r0: float,
    r1: float,
    *,
    segments: int = 10,
    mat_idx: int = 0,
    uv_scale: float = 0.6,
) -> None:
    vec = p1 - p0
    ln = vec.length
    if ln < 1e-4:
        return
    q = Vector((0.0, 0.0, 1.0)).rotation_difference(vec.normalized())
    mat = Matrix.Translation((p0 + p1) * 0.5) @ q.to_matrix().to_4x4()
    res = bmesh.ops.create_cone(
        bm, cap_ends=True, segments=segments, radius1=r0, radius2=r1, depth=ln, matrix=mat
    )
    inv = mat.inverted()
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = True
            for lp in f.loops:
                lc = inv @ lp.vert.co
                ang = (math.atan2(lc.y, lc.x) + math.pi) / (2.0 * math.pi)
                lp[uv].uv = (ang, (lc.z + ln * 0.5) * uv_scale)


def add_front_quad(
    bm: bmesh.types.BMesh, uv, center: Vector, w: float, h: float, mat_idx: int
) -> None:
    hw, hh = w * 0.5, h * 0.5
    pts = [
        Vector((center.x - hw, center.y, center.z - hh)),
        Vector((center.x + hw, center.y, center.z - hh)),
        Vector((center.x + hw, center.y, center.z + hh)),
        Vector((center.x - hw, center.y, center.z + hh)),
    ]
    f = bm.faces.new([bm.verts.new(p) for p in pts])
    f.material_index = mat_idx
    f.loops[0][uv].uv = (0.0, 0.0)
    f.loops[1][uv].uv = (1.0, 0.0)
    f.loops[2][uv].uv = (1.0, 1.0)
    f.loops[3][uv].uv = (0.0, 1.0)


def add_foliage_card(
    bm: bmesh.types.BMesh,
    uv,
    center: Vector,
    width: float,
    height: float,
    rot_z: float,
    rot_x: float,
    *,
    bend: float = 0.22,
    mat_idx: int = 0,
) -> None:
    """わずかに反りを持たせた 2x2 グリッドのアルファ抜き葉カード (平面板感を解消!)。"""
    mat = (
        Matrix.Translation(center) @ Matrix.Rotation(rot_z, 4, "Z") @ Matrix.Rotation(rot_x, 4, "X")
    )
    grid = []
    for iy in range(3):
        v = iy / 2.0
        row = []
        for ix in range(3):
            u = ix / 2.0
            lx = (u - 0.5) * width
            ly = -bend * ((u - 0.5) ** 2 + (v - 0.5) ** 2) * width
            lz = (v - 0.5) * height
            row.append((bm.verts.new(mat @ Vector((lx, ly, lz))), u, v))
        grid.append(row)
    for iy in range(2):
        for ix in range(2):
            v00, u00, w00 = grid[iy][ix]
            v10, u10, w10 = grid[iy][ix + 1]
            v11, u11, w11 = grid[iy + 1][ix + 1]
            v01, u01, w01 = grid[iy + 1][ix]
            f = bm.faces.new((v00, v10, v11, v01))
            f.material_index = mat_idx
            f.smooth = True
            f.loops[0][uv].uv = (u00, w00)
            f.loops[1][uv].uv = (u10, w10)
            f.loops[2][uv].uv = (u11, w11)
            f.loops[3][uv].uv = (u01, w01)


# ==============================================================================
# 1. 仲見世通り 伝統木造店舗 3種 (NakamiseShop_A / B / C — 実写 18 準拠)
# ==============================================================================


def build_nakamise_shop(
    name: str,
    mats: dict[str, bpy.types.Material],
    *,
    width: float,
    depth: float,
    height_2f: float,
    roof_key: str,
    noren_key: str,
    awning_color_key: str,
) -> bpy.types.Object:
    root = new_root(name)
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    # [0]=cedar, [1]=plaster, [2]=roof, [3]=concrete, [4]=showcase, [5]=noren, [6]=awning, [7]=dark_metal, [8]=warm_lantern
    m_list = [
        mats["cedar"],
        mats["plaster"],
        mats[roof_key],
        mats["concrete"],
        mats["shop_showcase"],
        mats[noren_key],
        mats[awning_color_key],
        mats["dark_metal"],
        mats["warm_lantern"],
    ]

    # 坂道対応コンクリート基礎スカート (y = -1.8 .. 0.0m!)
    add_box(
        bm, uv, Vector((0.0, 0.0, -0.90)), Vector((width + 0.08, depth + 0.08, 1.80)), mat_idx=3
    )

    # 1F 本体 (奥に引っ込んだショーケース + 左右木柱)
    h1 = 3.15
    add_box(bm, uv, Vector((0.0, 0.16, h1 * 0.5)), Vector((width, depth - 0.32, h1)), mat_idx=0)
    # 1F 店舗内観ショーケース (実写 18 のガラス棚・カウンター奥行)
    add_front_quad(bm, uv, Vector((0.0, -depth * 0.5 + 0.30, 1.38)), width - 0.85, 2.32, mat_idx=4)
    # ガラス枠アルミサッシ
    for sx in (-1.0, 0.0, 1.0):
        add_box(
            bm,
            uv,
            Vector((sx * (width * 0.38), -depth * 0.5 + 0.25, 1.38)),
            Vector((0.09, 0.10, 2.40)),
            mat_idx=7,
        )
    add_box(
        bm,
        uv,
        Vector((0.0, -depth * 0.5 + 0.25, 2.58)),
        Vector((width - 0.72, 0.14, 0.10)),
        mat_idx=7,
    )
    # 軒先のれん (文字付き)
    add_front_quad(
        bm,
        uv,
        Vector((-width * 0.22, -depth * 0.5 - 0.42, 2.28)),
        min(2.2, width * 0.42),
        0.78,
        mat_idx=5,
    )
    # 日除けキャンバスオーニング (実写 18 の白い傾斜庇)
    add_box(
        bm,
        uv,
        Vector((0.0, -depth * 0.5 - 0.52, 2.86)),
        Vector((width + 0.10, 1.25, 0.10)),
        mat_idx=6,
        rot_x=math.radians(-16.0),
    )
    # 提灯アクセント (右側軒下)
    add_cyl_between(
        bm,
        uv,
        Vector((width * 0.38, -depth * 0.5 - 0.58, 2.02)),
        Vector((width * 0.38, -depth * 0.5 - 0.58, 2.66)),
        0.16,
        0.16,
        segments=12,
        mat_idx=8,
    )

    # 2F 漆喰壁 + 縦格子窓 (実写 18 の濃い杉格子!)
    h2 = height_2f
    z2 = h1 + h2 * 0.5
    add_box(bm, uv, Vector((0.0, 0.0, z2)), Vector((width, depth, h2)), mat_idx=1)
    # 窓暗背景
    add_box(
        bm,
        uv,
        Vector((0.0, -depth * 0.5 - 0.03, z2 - 0.10)),
        Vector((width * 0.78, 0.08, h2 * 0.62)),
        mat_idx=7,
    )
    n_slats = int(width * 3.8)
    for i in range(n_slats + 1):
        px = -width * 0.39 + (width * 0.78) * (i / n_slats)
        add_box(
            bm,
            uv,
            Vector((px, -depth * 0.5 - 0.08, z2 - 0.10)),
            Vector((0.045, 0.07, h2 * 0.64)),
            mat_idx=0,
        )
    # 横桟
    for oz in (-0.30, 0.0, 0.30):
        add_box(
            bm,
            uv,
            Vector((0.0, -depth * 0.5 - 0.08, z2 - 0.10 + oz * h2 * 0.5)),
            Vector((width * 0.80, 0.08, 0.055)),
            mat_idx=0,
        )

    # 勾配本瓦/緑青銅瓦 切妻屋根 (Inverted-V 正向き!) + 妻壁三角形充填 + 破風・雨樋・竪樋
    roof_z = h1 + h2
    pitch = math.radians(24.0)
    slope_d = depth * 0.62
    for sy in (-1.0, 1.0):
        add_box(
            bm,
            uv,
            Vector((0.0, sy * depth * 0.27, roof_z + 0.72)),
            Vector((width + 0.42, slope_d, 0.16)),
            mat_idx=2,
            rot_x=-sy * pitch,
            uv_scale=0.35,
        )
    # 妻壁三角充填 (前後屋根の隙間を密閉)
    ridge_z = roof_z + 1.44
    for sx in (-1.0, 1.0):
        gx = sx * (width * 0.5)
        tri = [
            bm.verts.new(Vector((gx, -depth * 0.5, roof_z))),
            bm.verts.new(Vector((gx, depth * 0.5, roof_z))),
            bm.verts.new(Vector((gx, 0.0, ridge_z))),
        ]
        ft = bm.faces.new(tri if sx > 0 else list(reversed(tri)))
        ft.material_index = 1
        for lp in ft.loops:
            lp[uv].uv = (lp.vert.co.y * 0.2 + 0.5, lp.vert.co.z * 0.2 + 0.5)
    add_box(bm, uv, Vector((0.0, 0.0, ridge_z)), Vector((width + 0.46, 0.28, 0.24)), mat_idx=7)
    # 前面雨樋 & 右端竪樋 & 室外機
    add_box(
        bm,
        uv,
        Vector((0.0, -depth * 0.5 - 0.36, roof_z + 0.04)),
        Vector((width + 0.32, 0.12, 0.12)),
        mat_idx=7,
    )
    add_cyl_between(
        bm,
        uv,
        Vector((width * 0.48, -depth * 0.5 - 0.30, roof_z)),
        Vector((width * 0.48, -depth * 0.5 - 0.12, 0.0)),
        0.05,
        0.05,
        segments=8,
        mat_idx=7,
    )
    add_box(
        bm,
        uv,
        Vector((width * 0.36, -depth * 0.5 - 0.22, 3.65)),
        Vector((0.80, 0.34, 0.62)),
        mat_idx=3,
    )

    link_mesh(bm, f"{name}_Mesh", m_list, root, auto_smooth_deg=42.0)
    return root


# ==============================================================================
# 2. サムエル・コッキング苑 コンクリート列柱エントランス館 (実写 15 忠実再現)
# ==============================================================================


def build_samuel_cocking_pavilion(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    root = new_root("SamuelCockingPavilion")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    # [0]=concrete, [1]=dark_metal, [2]=glass, [3]=granite, [4]=cedar
    m_list = [
        mats["concrete"],
        mats["dark_metal"],
        mats["dark_glass"],
        mats["granite"],
        mats["cedar"],
    ]

    # 円弧を描くコンクリート列柱ポーチ (半径 16m, 140度アーク — シーキャンドル足元を包む!)
    r_in, r_out = 14.0, 19.2
    segs = 10
    a0, a1 = math.radians(-160.0), math.radians(-20.0)
    for i in range(segs):
        ta0 = a0 + (a1 - a0) * (i / segs)
        ta1 = a0 + (a1 - a0) * ((i + 1) / segs)
        am = 0.5 * (ta0 + ta1)
        chord_w = (r_out + r_in) * 0.5 * abs(ta1 - ta0) + 0.35
        # 後壁 + 透過エントランスガラス帯
        wx, wy = math.cos(am) * r_in, math.sin(am) * r_in
        add_box(
            bm,
            uv,
            Vector((wx, wy, 2.0)),
            Vector((chord_w * 0.85, 0.45, 4.0)),
            mat_idx=2 if i in (4, 5) else 0,
            rot_z=am + math.pi * 0.5,
        )
        # 庇スラブ & 上階展望デッキ 細桟ステンレス手すり (実写 15: 不透明パネルを廃止!)
        rx, ry = math.cos(am) * 16.8, math.sin(am) * 16.8
        add_box(
            bm,
            uv,
            Vector((rx, ry, 4.18)),
            Vector((chord_w + 0.2, 5.8, 0.42)),
            mat_idx=0,
            rot_z=am + math.pi * 0.5,
        )
        p_r0 = Vector((math.cos(ta0) * r_out, math.sin(ta0) * r_out, 5.42))
        p_r1 = Vector((math.cos(ta1) * r_out, math.sin(ta1) * r_out, 5.42))
        add_cyl_between(bm, uv, p_r0, p_r1, 0.042, 0.042, segments=6, mat_idx=1)
        add_cyl_between(
            bm,
            uv,
            p_r0 - Vector((0.0, 0.0, 0.90)),
            p_r1 - Vector((0.0, 0.0, 0.90)),
            0.032,
            0.032,
            segments=6,
            mat_idx=1,
        )
        for bi in range(4):
            bt = bi / 4.0
            bp = p_r0.lerp(p_r1, bt)
            add_cyl_between(
                bm, uv, bp - Vector((0.0, 0.0, 1.04)), bp, 0.022, 0.022, segments=6, mat_idx=1
            )
        # 外周円柱
        cx, cy = math.cos(ta0) * (r_out - 0.6), math.sin(ta0) * (r_out - 0.6)
        add_cyl_between(
            bm,
            uv,
            Vector((cx, cy, 0.0)),
            Vector((cx, cy, 4.02)),
            0.30,
            0.28,
            segments=14,
            mat_idx=0,
        )
    # 終端柱
    cx, cy = math.cos(a1) * (r_out - 0.6), math.sin(a1) * (r_out - 0.6)
    add_cyl_between(
        bm, uv, Vector((cx, cy, 0.0)), Vector((cx, cy, 4.02)), 0.30, 0.28, segments=14, mat_idx=0
    )
    add_cyl_between(
        bm,
        uv,
        Vector((math.cos(a1) * r_out, math.sin(a1) * r_out, 4.38)),
        Vector((math.cos(a1) * r_out, math.sin(a1) * r_out, 5.42)),
        0.028,
        0.028,
        segments=6,
        mat_idx=1,
    )

    # 石造花壇 & 御影石アプローチ段
    for ang_d in (-130.0, -50.0):
        ang = math.radians(ang_d)
        add_box(
            bm,
            uv,
            Vector((math.cos(ang) * 20.6, math.sin(ang) * 20.6, 0.36)),
            Vector((4.2, 1.8, 0.72)),
            mat_idx=3,
            rot_z=ang + math.pi * 0.5,
        )
    add_box(bm, uv, Vector((0.0, -21.0, 0.14)), Vector((6.2, 2.2, 0.28)), mat_idx=3)

    link_mesh(bm, "SamuelCockingPavilion_Mesh", m_list, root, auto_smooth_deg=42.0)
    return root


# ==============================================================================
# 3. 本格アルファカットアウト沿岸植生 4種 (Icosahedron 球体を完全根絶!)
# ==============================================================================


def build_coastal_pine(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """クロマツ (`CoastalPineTree_Trunk` + `CoastalPineTree_Foliage`) — 潮風で傾いた幹 + 層状針葉カード。"""
    root = new_root("CoastalPineTree")
    bm_t = bmesh.new()
    uv_t = bm_t.loops.layers.uv.verify()
    bm_f = bmesh.new()
    uv_f = bm_f.loops.layers.uv.verify()
    rng = random.Random(3051)

    pts = [
        Vector((0.0, 0.0, 0.0)),
        Vector((0.28, -0.10, 1.6)),
        Vector((0.88, -0.25, 3.2)),
        Vector((1.35, -0.18, 4.8)),
        Vector((1.65, 0.08, 6.2)),
    ]
    rads = [0.34, 0.27, 0.22, 0.17, 0.11]
    for i in range(len(pts) - 1):
        add_cyl_between(
            bm_t, uv_t, pts[i], pts[i + 1], rads[i], rads[i + 1], segments=10, mat_idx=0
        )

    # 横張り主枝 & 針葉クラウド層 (alphaTest カードを重ねて立体的なクロマツ樹冠!)
    branches = [
        (pts[2], Vector((-1.4, -0.9, 4.3))),
        (pts[2], Vector((2.6, 0.8, 4.5))),
        (pts[3], Vector((0.2, 1.5, 5.7))),
        (pts[3], Vector((3.1, -0.7, 5.8))),
        (pts[4], Vector((1.7, 0.1, 6.9))),
    ]
    for p0, p1 in branches:
        add_cyl_between(bm_t, uv_t, p0, p1, 0.12, 0.05, segments=8, mat_idx=0)
        for _ in range(9):
            off = Vector(
                (rng.uniform(-1.05, 1.05), rng.uniform(-1.05, 1.05), rng.uniform(-0.22, 0.45))
            )
            add_foliage_card(
                bm_f,
                uv_f,
                p1 + off,
                rng.uniform(1.8, 2.7),
                rng.uniform(1.3, 1.9),
                rng.uniform(0, 2 * math.pi),
                rng.uniform(-0.85, 0.85),
                bend=0.28,
            )

    link_mesh(bm_t, "CoastalPineTree_Trunk", [mats["bark"]], root)
    link_mesh(bm_f, "CoastalPineTree_Foliage", [mats["pine_foliage"]], root, auto_smooth_deg=180.0)
    return root


def build_coastal_evergreen(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """タブノキ/スダジイ (`CoastalEvergreenTree_Trunk` + `CoastalEvergreenTree_Foliage`)。"""
    root = new_root("CoastalEvergreenTree")
    bm_t = bmesh.new()
    uv_t = bm_t.loops.layers.uv.verify()
    bm_f = bmesh.new()
    uv_f = bm_f.loops.layers.uv.verify()
    rng = random.Random(1420)

    add_cyl_between(
        bm_t,
        uv_t,
        Vector((0.0, 0.0, 0.0)),
        Vector((0.0, 0.0, 2.6)),
        0.36,
        0.24,
        segments=10,
        mat_idx=0,
    )
    for i in range(5):
        ang = (2.0 * math.pi * i) / 5.0 + rng.uniform(-0.2, 0.2)
        tip = Vector((math.cos(ang) * 2.1, math.sin(ang) * 2.1, rng.uniform(4.8, 6.4)))
        add_cyl_between(bm_t, uv_t, Vector((0.0, 0.0, 2.4)), tip, 0.16, 0.06, segments=7, mat_idx=0)
        for _ in range(10):
            off = Vector(
                (rng.uniform(-1.35, 1.35), rng.uniform(-1.35, 1.35), rng.uniform(-0.8, 1.2))
            )
            add_foliage_card(
                bm_f,
                uv_f,
                tip + off,
                rng.uniform(2.2, 3.2),
                rng.uniform(2.0, 2.9),
                rng.uniform(0, 2 * math.pi),
                rng.uniform(-0.7, 0.7),
                bend=0.25,
            )
    # 頂部キャノピー
    for _ in range(12):
        off = Vector((rng.uniform(-1.5, 1.5), rng.uniform(-1.5, 1.5), rng.uniform(5.8, 7.6)))
        add_foliage_card(
            bm_f,
            uv_f,
            off,
            rng.uniform(2.4, 3.4),
            rng.uniform(2.0, 2.8),
            rng.uniform(0, 2 * math.pi),
            rng.uniform(-0.9, 0.9),
            bend=0.24,
        )

    link_mesh(bm_t, "CoastalEvergreenTree_Trunk", [mats["bark"]], root)
    link_mesh(
        bm_f,
        "CoastalEvergreenTree_Foliage",
        [mats["evergreen_foliage"]],
        root,
        auto_smooth_deg=180.0,
    )
    return root


def build_coastal_shrub(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """低木・生垣 (`CoastalShrubCluster_Trunk` + `CoastalShrubCluster_Foliage`)。"""
    root = new_root("CoastalShrubCluster")
    bm_t = bmesh.new()
    uv_t = bm_t.loops.layers.uv.verify()
    bm_f = bmesh.new()
    uv_f = bm_f.loops.layers.uv.verify()
    rng = random.Random(5512)

    for i in range(6):
        ang = (2.0 * math.pi * i) / 6.0
        add_cyl_between(
            bm_t,
            uv_t,
            Vector((0.0, 0.0, 0.0)),
            Vector((math.cos(ang) * 0.55, math.sin(ang) * 0.55, 0.78)),
            0.05,
            0.025,
            segments=6,
            mat_idx=0,
        )
    for _ in range(22):
        pos = Vector((rng.uniform(-0.95, 0.95), rng.uniform(-0.85, 0.85), rng.uniform(0.32, 1.15)))
        add_foliage_card(
            bm_f,
            uv_f,
            pos,
            rng.uniform(0.85, 1.35),
            rng.uniform(0.75, 1.2),
            rng.uniform(0, 2 * math.pi),
            rng.uniform(-0.65, 0.65),
            bend=0.28,
        )

    link_mesh(bm_t, "CoastalShrubCluster_Trunk", [mats["bark"]], root)
    link_mesh(
        bm_f, "CoastalShrubCluster_Foliage", [mats["shrub_foliage"]], root, auto_smooth_deg=180.0
    )
    return root


def build_coastal_palm(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """ヤシ (`CoastalPalmTree_Trunk` + `CoastalPalmTree_Foliage`) — 湘南港・スパ駐車場・片瀬駅前用。"""
    root = new_root("CoastalPalmTree")
    bm_t = bmesh.new()
    uv_t = bm_t.loops.layers.uv.verify()
    bm_f = bmesh.new()
    uv_f = bm_f.loops.layers.uv.verify()

    pts = [
        Vector((0.0, 0.0, 0.0)),
        Vector((0.18, -0.06, 2.2)),
        Vector((0.35, -0.10, 4.6)),
        Vector((0.30, -0.04, 6.8)),
    ]
    rads = [0.28, 0.22, 0.18, 0.16]
    for i in range(len(pts) - 1):
        add_cyl_between(
            bm_t, uv_t, pts[i], pts[i + 1], rads[i], rads[i + 1], segments=10, mat_idx=0
        )
    crown = pts[-1]
    for i in range(14):
        ang = (2.0 * math.pi * i) / 14.0
        tilt = math.radians(48.0 if i % 2 == 0 else 70.0)
        dist = 1.65
        fc = crown + Vector(
            (math.cos(ang) * dist, math.sin(ang) * dist, 0.24 if i % 2 == 0 else -0.42)
        )
        add_foliage_card(bm_f, uv_f, fc, 3.4, 1.55, ang + math.pi * 0.5, tilt, bend=0.40)

    link_mesh(bm_t, "CoastalPalmTree_Trunk", [mats["bark"]], root)
    link_mesh(bm_f, "CoastalPalmTree_Foliage", [mats["palm_foliage"]], root, auto_smooth_deg=180.0)
    return root


# ==============================================================================
# 4. 湘南港 陸上係留ディンギートレーラー & 双腕マリーナ街灯 (実写 17)
# ==============================================================================


def build_harbor_boat_trailer(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """実写 17: 尖鋭船首のディンギー船体 + 曲面ブルーシート + Aフレームトレーラー + マスト。"""
    root = new_root("HarborBoatTrailer")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    # [0]=galvanized, [1]=rubber_dark, [2]=hull_white, [3]=blue_tarp
    m_list = [mats["dark_metal"], mats["rubber_dark"], mats["hull_white"], mats["blue_tarp"]]

    # 車輪2個 + フェンダー (底面 z=0.00m 厳密接地)
    for sx in (-0.82, 0.82):
        add_cyl_between(
            bm,
            uv,
            Vector((sx - 0.08, 0.10, 0.27)),
            Vector((sx + 0.08, 0.10, 0.27)),
            0.27,
            0.27,
            segments=16,
            mat_idx=1,
        )
        add_box(bm, uv, Vector((sx, 0.10, 0.58)), Vector((0.20, 0.62, 0.04)), mat_idx=0)
    # Aフレームトレーラー牽引バー & ウインチポスト
    add_box(bm, uv, Vector((0.0, 0.10, 0.31)), Vector((1.62, 0.09, 0.08)), mat_idx=0)
    for sx in (-0.65, 0.65):
        add_cyl_between(
            bm,
            uv,
            Vector((sx, 0.45, 0.34)),
            Vector((0.0, -2.55, 0.34)),
            0.04,
            0.04,
            segments=6,
            mat_idx=0,
        )
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, -2.50, 0.0)),
        Vector((0.0, -2.50, 0.36)),
        0.04,
        0.04,
        segments=8,
        mat_idx=0,
    )
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, -2.18, 0.36)),
        Vector((0.0, -2.06, 0.92)),
        0.04,
        0.036,
        segments=6,
        mat_idx=0,
    )

    # テーパー付きディンギー船体ロフト (-Y が尖った船首)
    st = [
        (-2.15, 0.06, 0.66, 0.94),
        (-1.45, 0.48, 0.46, 0.90),
        (-0.35, 0.78, 0.38, 0.88),
        (0.95, 0.76, 0.38, 0.88),
        (1.85, 0.58, 0.44, 0.88),
    ]
    rings = []
    for sy, hw, zb, zt in st:
        pts = [
            Vector((0.0, sy, zb)),
            Vector((hw * 0.78, sy, zb + 0.10)),
            Vector((hw, sy, zt)),
            Vector((0.0, sy, zt + 0.14)),
            Vector((-hw, sy, zt)),
            Vector((-hw * 0.78, sy, zb + 0.10)),
        ]
        rings.append([bm.verts.new(p) for p in pts])
    for i in range(len(rings) - 1):
        for j in range(6):
            nj = (j + 1) % 6
            f = bm.faces.new((rings[i][j], rings[i][nj], rings[i + 1][nj], rings[i + 1][j]))
            f.smooth = True
            f.material_index = 3 if j in (2, 3) else 2
    bm.faces.new(list(reversed(rings[-1]))).material_index = 2
    # マスト & ブーム
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, -0.55, 0.98)),
        Vector((0.0, -0.55, 5.55)),
        0.042,
        0.030,
        segments=8,
        mat_idx=0,
    )
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, -0.55, 1.48)),
        Vector((0.0, 1.75, 1.48)),
        0.032,
        0.028,
        segments=8,
        mat_idx=0,
    )
    link_mesh(bm, "HarborBoatTrailer_Mesh", m_list, root)
    return root


def build_marina_twin_lamp(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    root = new_root("MarinaTwinLamp")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["dark_metal"], mats["warm_lantern"]]
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, 0.0, 0.0)),
        Vector((0.0, 0.0, 5.6)),
        0.11,
        0.065,
        segments=12,
        mat_idx=0,
    )
    for sx in (-1.0, 1.0):
        pts = [
            Vector((0.0, 0.0, 5.2)),
            Vector((sx * 0.55, 0.0, 5.75)),
            Vector((sx * 1.15, 0.0, 5.88)),
        ]
        for i in range(len(pts) - 1):
            add_cyl_between(bm, uv, pts[i], pts[i + 1], 0.042, 0.034, segments=8, mat_idx=0)
        add_box(bm, uv, Vector((sx * 1.20, 0.0, 5.86)), Vector((0.36, 0.24, 0.12)), mat_idx=0)
        add_box(bm, uv, Vector((sx * 1.20, 0.0, 5.78)), Vector((0.28, 0.18, 0.04)), mat_idx=1)
    link_mesh(bm, "MarinaTwinLamp_Mesh", m_list, root)
    return root


# ==============================================================================
# メインビルド & 360度レビュー
# ==============================================================================


def build_architecture_kit(output_glb: Path) -> int:
    clean_scene()

    with tempfile.TemporaryDirectory(prefix="enoshima_arch_p3_") as tmp_dir:
        td = Path(tmp_dir)
        pbr = _generate_arch_pbr(td)
        ptex = _generate_pillow_textures(td)

        mats = {
            "cedar": make_triplet_mat("Arch_CedarDark", *pbr["cedar_dark"], normal_strength=1.0),
            "plaster": make_triplet_mat(
                "Arch_PlasterWall", *pbr["plaster_wall"], normal_strength=0.65
            ),
            "verdigris_tile": make_triplet_mat(
                "Arch_VerdigrisTile", *pbr["verdigris_tile"], metallic=0.25, normal_strength=1.1
            ),
            "kawara_tile": make_triplet_mat(
                "Arch_KawaraTile", *pbr["kawara_tile"], metallic=0.14, normal_strength=1.15
            ),
            "concrete": make_triplet_mat(
                "Arch_PavilionConcrete", *pbr["pavilion_concrete"], normal_strength=0.8
            ),
            "bark": make_triplet_mat("Bot_CoastalBark", *pbr["bark"], normal_strength=1.2),
            "dark_metal": make_pbr_mat(
                "Arch_DarkMetal", (0.28, 0.30, 0.32, 1.0), metallic=0.68, roughness=0.46
            ),
            "dark_glass": make_pbr_mat(
                "Arch_DarkGlass", (0.12, 0.16, 0.18, 1.0), metallic=0.35, roughness=0.12
            ),
            "granite": make_pbr_mat("Arch_Granite", (0.56, 0.55, 0.52, 1.0), roughness=0.88),
            "rubber_dark": make_pbr_mat(
                "Harbor_TireRubber", (0.08, 0.08, 0.09, 1.0), roughness=0.88
            ),
            "hull_white": make_pbr_mat("Harbor_HullWhite", (0.93, 0.94, 0.95, 1.0), roughness=0.28),
            "blue_tarp": make_pbr_mat("Harbor_BlueTarp", (0.10, 0.36, 0.72, 1.0), roughness=0.58),
            "awning_white": make_pbr_mat(
                "Arch_AwningWhite", (0.90, 0.88, 0.82, 1.0), roughness=0.82
            ),
            "awning_navy": make_pbr_mat("Arch_AwningNavy", (0.14, 0.22, 0.34, 1.0), roughness=0.84),
            "awning_cream": make_pbr_mat(
                "Arch_AwningCream", (0.86, 0.80, 0.68, 1.0), roughness=0.82
            ),
            "warm_lantern": make_pbr_mat(
                "Arch_WarmLantern",
                (1.0, 0.88, 0.64, 1.0),
                roughness=0.28,
                emission_color=(1.0, 0.76, 0.38, 1.0),
                emission_strength=3.2,
            ),
            "shop_showcase": make_tex_mat(
                "Arch_ShopShowcase", ptex["shop_showcase"], roughness=0.18, emission_strength=0.45
            ),
            "noren_kaizaiku": make_tex_mat(
                "Arch_NorenKaizaiku", ptex["noren_kaizaiku"], roughness=0.86
            ),
            "noren_shirasu": make_tex_mat(
                "Arch_NorenShirasu", ptex["noren_shirasu"], roughness=0.86
            ),
            "noren_enoshima": make_tex_mat(
                "Arch_NorenEnoshima", ptex["noren_enoshima"], roughness=0.86
            ),
            "pine_foliage": make_cutout_foliage_mat("Bot_PineNeedles_Cutout", ptex["pine_cutout"]),
            "evergreen_foliage": make_cutout_foliage_mat(
                "Bot_EvergreenLeaves_Cutout", ptex["evergreen_cutout"]
            ),
            "shrub_foliage": make_cutout_foliage_mat(
                "Bot_ShrubLeaves_Cutout", ptex["shrub_cutout"]
            ),
            "palm_foliage": make_cutout_foliage_mat("Bot_PalmFronds_Cutout", ptex["palm_cutout"]),
        }

        build_nakamise_shop(
            "NakamiseShop_A",
            mats,
            width=5.6,
            depth=6.2,
            height_2f=2.85,
            roof_key="verdigris_tile",
            noren_key="noren_kaizaiku",
            awning_color_key="awning_white",
        )
        build_nakamise_shop(
            "NakamiseShop_B",
            mats,
            width=5.0,
            depth=5.8,
            height_2f=2.70,
            roof_key="kawara_tile",
            noren_key="noren_shirasu",
            awning_color_key="awning_navy",
        )
        build_nakamise_shop(
            "NakamiseShop_C",
            mats,
            width=6.0,
            depth=6.4,
            height_2f=3.00,
            roof_key="verdigris_tile",
            noren_key="noren_enoshima",
            awning_color_key="awning_cream",
        )
        build_samuel_cocking_pavilion(mats)
        build_coastal_pine(mats)
        build_coastal_evergreen(mats)
        build_coastal_shrub(mats)
        build_coastal_palm(mats)
        build_harbor_boat_trailer(mats)
        build_marina_twin_lamp(mats)

        return export_glb(output_glb, draco=True, draco_level=6)


def inspect_glb(glb_path: Path) -> dict[str, object]:
    data = glb_path.read_bytes()
    jlen = struct.unpack("<I", data[12:16])[0]
    g = json.loads(data[20 : 20 + jlen].decode("utf-8"))
    alpha_modes = {m.get("name"): m.get("alphaMode", "OPAQUE") for m in g.get("materials", [])}
    return {
        "file_kb": round(glb_path.stat().st_size / 1024.0, 1),
        "packed_images": len(g.get("images", [])),
        "nodes": [n.get("name", "") for n in g.get("nodes", [])],
        "cutout_materials": {k: v for k, v in alpha_modes.items() if "Cutout" in k},
    }


def render_360_review(glb_path: Path, review_dir: Path) -> list[Path]:
    clean_scene()
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    layout = {
        "NakamiseShop_A": (-14.0, 0.0, 0.0),
        "NakamiseShop_B": (-7.5, 0.0, 0.0),
        "NakamiseShop_C": (-0.8, 0.0, 0.0),
        "SamuelCockingPavilion": (24.0, 14.0, 0.0),
        "CoastalPineTree": (-14.0, -14.0, 0.0),
        "CoastalEvergreenTree": (-6.0, -14.0, 0.0),
        "CoastalShrubCluster": (0.0, -14.0, 0.0),
        "CoastalPalmTree": (6.0, -14.0, 0.0),
        "HarborBoatTrailer": (12.0, -14.0, 0.0),
        "MarinaTwinLamp": (16.5, -14.0, 0.0),
    }
    for name, pos in layout.items():
        obj = bpy.data.objects.get(name)
        if obj is not None:
            obj.location = Vector(pos)

    bpy.ops.mesh.primitive_plane_add(size=140.0, location=(4.0, -6.0, 0.0))
    ground = bpy.context.active_object
    ground.data.materials.append(
        make_pbr_mat("ReviewGround", (0.28, 0.30, 0.32, 1.0), roughness=0.92)
    )

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.2
    sun_data.color = (1.0, 0.88, 0.74)
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sun_obj.rotation_euler = (math.radians(56), math.radians(10), math.radians(142))
    bpy.context.scene.collection.objects.link(sun_obj)

    fill_data = bpy.data.lights.new("Fill", type="AREA")
    fill_data.energy = 1900.0
    fill_data.size = 34.0
    fill_obj = bpy.data.objects.new("Fill", fill_data)
    fill_obj.location = (0.0, -42.0, 20.0)
    bpy.context.scene.collection.objects.link(fill_obj)

    world = bpy.context.scene.world or bpy.data.worlds.new("ReviewWorld")
    bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg is not None:
        bg.inputs[0].default_value = (0.50, 0.64, 0.82, 1.0)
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
        ("overview_front", (4.0, -56.0, 14.0), (4.0, -4.0, 4.0), 30.0),
        ("overview_back", (4.0, 52.0, 14.0), (4.0, -4.0, 4.0), 30.0),
        ("closeup_nakamise", (-7.4, -13.0, 3.2), (-7.4, -1.5, 3.6), 30.0),
        ("closeup_botanicals", (-4.0, -30.0, 3.8), (-4.0, -14.0, 3.6), 34.0),
        ("closeup_harbor_pavilion", (13.8, -23.5, 2.2), (13.8, -14.0, 1.6), 38.0),
        ("closeup_pavilion", (24.0, -18.0, 5.2), (24.0, 4.0, 2.4), 32.0),
    ]
    review_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    for label, pos, tgt, lens in angles:
        cam_data.lens = lens
        cam_obj.location = Vector(pos)
        cam_obj.rotation_euler = (Vector(tgt) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
        out = review_dir / f"arch_p3_{label}.png"
        scene.render.filepath = str(out)
        bpy.ops.render.render(write_still=True)
        paths.append(out)
    return paths


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Generate Enoshima architecture, botanicals & harbor kit GLB (Phase 3)."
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
    output_glb = repo_root / "apps" / "web" / "public" / "models" / "enoshima_architecture_kit.glb"
    size_bytes = build_architecture_kit(output_glb)
    info = inspect_glb(output_glb)
    print(f"Exported {output_glb.name}: {size_bytes / 1024:.1f} KB")
    print(json.dumps(info, ensure_ascii=False))

    if args.render_review:
        review_dir = (
            Path(args.review_dir)
            if args.review_dir
            else (repo_root / ".cache" / "blender_review_enoshima_arch_p3")
        )
        paths = render_360_review(output_glb, review_dir)
        print(f"Rendered {len(paths)} review PNGs to {review_dir}")


if __name__ == "__main__":
    main()
