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
Blender Procedural Modeling Script: 江の島全域 11大ランドマーク フォトリアル刷新 (Phase 3)

出力アセット (Draco 圧縮 GLB, 全PBRトリプレット Base Color + Normal + Roughness パック済み):
  apps/web/public/models/enoshima_island_landmarks.glb

座標規約 (Blender Z-up → glTF/Three.js Y-up 自動変換):
  - 実寸スケール (1 unit = 1.0m)
  - 全11ルートノードは各ローカル原点 (0, 0, 0) を底面中央ピボット (y_gltf = 0.0m 接地) とする
  - 正面 (鳥居額束・門/社殿入口・片瀬江ノ島駅ファサード・ヨット船首・街灯横腕): Blender -Y → glTF/Three.js +Z
  - 上方向: Blender +Z → glTF/Three.js +Y

収録ルートノード名 (厳密一致 11点 + SeaCandleBeacon):
  1. BronzeTorii (実写 18: 緑青銅パティナ・連続ロフト反り笠木/島木・八角亀腹石・額束「江島神社」)
  2. VermilionTorii (朱漆・連続ロフト笠木/島木・黒根巻石・額束「辺津宮」)
  3. ZuishinmonGate (実写 14/19: 厚肉白漆喰アーチ隧道・格天井・組物/垂木・格子戸・擬宝珠欄干・丸瓦屋根)
  4. EnoshimaShrineHall (石段基壇・垂木/組物・格子賽銭箱・鈴緒・欄間・擬宝珠欄干・丸瓦入母屋屋根)
  5. SeaCandleTower (実写 15: 59.80m 逆円錐ラティス塔・ガセットプレート・螺旋階段手すり・多面透過ガラス展望室 + `SeaCandleBeacon`)
  6. KataseDragonStation (実写 10_ext: 竜宮門中央朱塗アーチ・暗色透過コンコース奥行き・緑青銅瓦翼・黄金竜尾飾り・垂木/組物・「片瀬江ノ島駅」)
  7. YachtHarborLighthouse (実写 17: 湘南港白灯台・赤帯・手すりギャラリー・フレネル灯室)
  8. MooredYacht (9.6m 係留ヨット・船首パルピット・スタンションレール・ヘルムホイール・ファーリングセール)
  9. RyurenBellPavilion (龍恋の鐘・四柱木造亭・垂木/組物・青銅鐘・南京錠柵カラフル錠前)
  10. BentenBridgeLamp (弁天橋 装飾2灯グローブ街灯・鋳鉄フルート柱・スクロール腕金)
  11. ShrineStoneLantern (六角花崗岩灯籠・火袋窓格子・暖色灯芯・反り笠・宝珠)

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
# numpy PBR テクスチャトリプレット (BaseColor + Sobel Normal + Roughness) 生成
# ==============================================================================


def _save_np_rgb_jpeg(arr: np.ndarray, path: Path, *, quality: int = 86) -> Path:
    """uint8 (H, W, 3) numpy 配列を Blender Image API で JPEG 保存する。"""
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


def _height_to_normal_rgb(height: np.ndarray, strength: float = 3.2) -> np.ndarray:
    """Periodic heightmap [0,1] から OpenGL タンジェント空間法線マップ RGB uint8 を計算する。"""
    dx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * strength
    dy = (np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * strength
    nx = -dx
    ny = dy  # OpenGL +Y up
    nz = np.ones_like(height)
    inv_len = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-8)
    rgb = np.stack(
        [(nx * inv_len * 0.5 + 0.5), (ny * inv_len * 0.5 + 0.5), (nz * inv_len * 0.5 + 0.5)],
        axis=-1,
    )
    return np.clip(rgb * 255.0, 0, 255).astype(np.uint8)


def _tile_noise(h: int, w: int, seed: int, freq_x: int, freq_y: int) -> np.ndarray:
    """周期境界で繋ぎ目のないバイリニア値ノイズ [0,1] を高速生成する。"""
    rng = np.random.default_rng(seed)
    grid = rng.random((freq_y, freq_x), dtype=np.float32)
    yy = np.linspace(0, freq_y, h, endpoint=False)
    xx = np.linspace(0, freq_x, w, endpoint=False)
    yi = yy.astype(np.int32)
    xi = xx.astype(np.int32)
    yf = (yy - yi)[:, None]
    xf = (xx - xi)[None, :]
    yf = yf * yf * (3.0 - 2.0 * yf)
    xf = xf * xf * (3.0 - 2.0 * xf)
    yi1 = (yi + 1) % freq_y
    xi1 = (xi + 1) % freq_x
    v00 = grid[yi[:, None], xi[None, :]]
    v10 = grid[yi[:, None], xi1[None, :]]
    v01 = grid[yi1[:, None], xi[None, :]]
    v11 = grid[yi1[:, None], xi1[None, :]]
    return (v00 * (1 - xf) + v10 * xf) * (1 - yf) + (v01 * (1 - xf) + v11 * xf) * yf


def _fbm_tile(sz: int, seed: int, octaves: list[tuple[int, float]]) -> np.ndarray:
    acc = np.zeros((sz, sz), dtype=np.float32)
    total = 0.0
    for idx, (freq, amp) in enumerate(octaves):
        acc += _tile_noise(sz, sz, seed + idx * 31, freq, freq) * amp
        total += amp
    return acc / max(total, 1e-6)


def _generate_pbr_triplets(out_dir: Path) -> dict[str, tuple[Path, Path, Path]]:
    """全ランドマーク共通の 512x512 PBR トリプレット (albedo, normal, roughness) JPEG を生成する。"""
    sz = 512
    yy, xx = np.mgrid[0:sz, 0:sz].astype(np.float32)
    u = xx / sz
    v = yy / sz
    triplets: dict[str, tuple[Path, Path, Path]] = {}

    def save_set(
        key: str, albedo: np.ndarray, height: np.ndarray, rough: np.ndarray, n_str: float
    ) -> None:
        pa = _save_np_rgb_jpeg(albedo, out_dir / f"{key}_c.jpg", quality=84)
        pn = _save_np_rgb_jpeg(
            _height_to_normal_rgb(height, n_str), out_dir / f"{key}_n.jpg", quality=82
        )
        r_rgb = np.repeat(np.clip(rough * 255.0, 0, 255).astype(np.uint8)[:, :, None], 3, axis=2)
        pr = _save_np_rgb_jpeg(r_rgb, out_dir / f"{key}_r.jpg", quality=80)
        triplets[key] = (pa, pn, pr)

    # 1. bronze_patina (実写 18: 明るい青緑緑青パティナ + 錆斑・縦雨筋)
    n1 = _fbm_tile(sz, 101, [(6, 0.5), (16, 0.3), (48, 0.2)])
    streak = _tile_noise(sz, sz, 109, 28, 3)
    ox = np.clip((streak * 0.65 + n1 * 0.55 - 0.18) * 1.4, 0.0, 1.0)
    base_b = np.array([46.0, 74.0, 62.0])
    verd_b = np.array([86.0, 148.0, 128.0])
    dark_b = np.array([30.0, 44.0, 38.0])
    alb = base_b * (1.0 - ox[:, :, None]) + verd_b * ox[:, :, None]
    alb = alb * (0.86 + 0.28 * n1[:, :, None]) + dark_b * (
        np.maximum(0.0, v - 0.65)[:, :, None] * 0.22
    )
    hgt = n1 * 0.6 + streak * 0.4
    rgh = 0.34 + 0.44 * ox
    save_set("bronze_patina", alb, hgt, rgh, 2.8)

    # 2. verdigris_copper_roof (実写 10_ext / 18: 竜宮城・仲見世の淡緑青銅葺き本瓦屋根)
    ribs = 0.5 + 0.5 * np.cos(u * 2.0 * math.pi * 16.0)
    courses = np.mod(v * 14.0, 1.0)
    step_drop = np.clip((courses - 0.08) / 0.12, 0.0, 1.0) * (1.0 - 0.35 * (1.0 - courses))
    rn = _fbm_tile(sz, 202, [(8, 0.5), (24, 0.35), (64, 0.15)])
    moss = np.clip((rn - 0.56) * 2.5 * (1.0 - ribs * 0.6), 0.0, 0.65)
    c_hi = np.array([124.0, 158.0, 140.0])
    c_lo = np.array([68.0, 96.0, 84.0])
    c_moss = np.array([56.0, 74.0, 44.0])
    t_r = np.clip(ribs * 0.72 + step_drop * 0.28, 0.0, 1.0)[:, :, None]
    alb = (c_lo * (1.0 - t_r) + c_hi * t_r) * (0.88 + 0.22 * rn[:, :, None])
    alb = alb * (1.0 - moss[:, :, None]) + c_moss * moss[:, :, None]
    hgt = ribs * 0.65 + step_drop * 0.25 + rn * 0.10
    rgh = 0.46 + 0.28 * rn + 0.18 * moss
    save_set("verdigris_roof", alb, hgt, rgh, 5.2)

    # 3. kawara_tile_roof (神社・瑞心門の深い燻し本瓦 + 苔目地)
    k_ribs = 0.5 + 0.5 * np.cos(u * 2.0 * math.pi * 18.0)
    k_crs = np.mod(v * 16.0, 1.0)
    k_step = np.clip((k_crs - 0.06) / 0.10, 0.0, 1.0)
    kn = _fbm_tile(sz, 303, [(8, 0.5), (20, 0.3), (64, 0.2)])
    k_moss = np.clip((kn - 0.58) * 2.4 * (1.0 - k_ribs * 0.5), 0.0, 0.7)
    alb = (
        np.array([42.0, 50.0, 54.0]) * (1.0 - k_ribs[:, :, None])
        + np.array([82.0, 94.0, 98.0]) * k_ribs[:, :, None]
    ) * (0.82 + 0.28 * k_step[:, :, None] * 0.8 + 0.15 * kn[:, :, None])
    alb = alb * (1.0 - k_moss[:, :, None]) + np.array([58.0, 74.0, 40.0]) * k_moss[:, :, None]
    hgt = k_ribs * 0.65 + k_step * 0.25 + kn * 0.10
    rgh = 0.38 + 0.28 * kn + 0.24 * k_moss
    save_set("kawara_roof", alb, hgt, rgh, 5.8)

    # 4. shikkui_plaster (白漆喰 + 鏝ムラ + 微かな雨垂れ)
    sn = _fbm_tile(sz, 404, [(6, 0.5), (18, 0.3), (64, 0.2)])
    rain = _tile_noise(sz, sz, 419, 32, 3)
    stain = np.clip(rain * (0.35 + 0.65 * (1.0 - v)), 0.0, 1.0) * 0.20
    alb = np.array([232.0, 227.0, 214.0]) * (0.93 + 0.10 * sn[:, :, None] - stain[:, :, None])
    hgt = sn * 0.75 + _tile_noise(sz, sz, 421, 96, 96) * 0.25
    rgh = 0.78 + 0.16 * sn
    save_set("shikkui_plaster", alb, hgt, rgh, 2.0)

    # 5. vermilion_lacquer (朱塗木材・微細木目 + 経年退色・クリアコート)
    wg = _tile_noise(sz, sz, 505, 8, 64)
    wn = _fbm_tile(sz, 511, [(6, 0.5), (24, 0.3), (64, 0.2)])
    w_mix = wg * 0.55 + wn * 0.45
    alb = np.array([178.0, 26.0, 20.0]) * (0.85 + 0.24 * w_mix[:, :, None]) + np.array(
        [28.0, 10.0, 6.0]
    ) * (np.maximum(0.0, wn - 0.68)[:, :, None] * 0.45)
    rgh = 0.24 + 0.24 * wn
    save_set("vermilion_lacquer", alb, w_mix, rgh, 1.8)

    # 6. granite_moss (花崗岩・粗彫り石目 + 苔付着)
    gn = _fbm_tile(sz, 606, [(8, 0.45), (24, 0.35), (64, 0.2)])
    speck = _tile_noise(sz, sz, 617, 128, 128)
    gm = np.clip((gn - 0.60) * 2.2 * np.clip(v * 1.2, 0.0, 1.0), 0.0, 0.55)
    alb = np.array([148.0, 146.0, 138.0]) * (
        0.76 + 0.30 * gn[:, :, None] + 0.18 * (speck - 0.5)[:, :, None]
    )
    alb = alb * (1.0 - gm[:, :, None]) + np.array([62.0, 82.0, 46.0]) * gm[:, :, None]
    rgh = 0.72 + 0.20 * (1.0 - speck * 0.5)
    save_set("granite_moss", alb, gn * 0.7 + speck * 0.3, rgh, 4.4)

    # 7. aged_cedar_wood (自然な国産杉材 — 強いゼブラ模様を抑え繊細な縦木目に)
    cw = np.sin((u * 30.0 + _fbm_tile(sz, 707, [(4, 0.6), (12, 0.4)]) * 1.4) * math.pi)
    cn = _tile_noise(sz, sz, 719, 16, 96)
    planks = np.where(np.mod(u * 10.0, 1.0) < 0.035, 0.62, 1.0)
    alb = (
        np.array([86.0, 58.0, 40.0]) * (0.90 + 0.10 * cw[:, :, None] + 0.14 * cn[:, :, None])
    ) * planks[:, :, None]
    rgh = 0.72 + 0.18 * (1.0 - 0.3 * cw)
    save_set("aged_cedar", alb, 0.45 * planks + 0.40 * cn + 0.15 * (0.5 + 0.5 * cw), rgh, 2.8)

    # 8. weathered_concrete (型枠コンクリート + Pコン穴 + 潮風筋汚れ)
    bn = _fbm_tile(sz, 808, [(6, 0.5), (20, 0.3), (64, 0.2)])
    joint = ((np.mod(u * 4.0, 1.0) < 0.015) | (np.mod(v * 4.0, 1.0) < 0.015)).astype(np.float32)
    rs = _tile_noise(sz, sz, 811, 24, 3)
    alb = np.array([164.0, 162.0, 156.0]) * (
        0.88 + 0.16 * bn[:, :, None] - 0.14 * rs[:, :, None] - 0.18 * joint[:, :, None]
    )
    rgh = 0.76 + 0.18 * bn
    save_set("weathered_concrete", alb, 0.7 * bn + 0.3 * (1.0 - joint), rgh, 2.8)

    # 9. brushed_steel_white (シーキャンドル・灯台塗装鋼板パネル目地)
    pn_n = _fbm_tile(sz, 909, [(10, 0.5), (32, 0.3), (96, 0.2)])
    seam = ((np.mod(u * 4.0, 1.0) < 0.012) | (np.mod(v * 6.0, 1.0) < 0.012)).astype(np.float32)
    alb = np.array([236.0, 239.0, 242.0]) * (
        0.94 + 0.06 * pn_n[:, :, None] - 0.10 * seam[:, :, None]
    )
    rgh = 0.28 + 0.16 * pn_n + 0.12 * seam
    save_set("brushed_steel_white", alb, 0.65 * pn_n + 0.35 * (1.0 - seam), rgh, 1.6)

    return triplets


def _generate_signage_and_ceiling(out_dir: Path) -> dict[str, Path]:
    """uv + Pillow で鮮明な扁額・片瀬江ノ島駅看板・瑞心門花格天井を生成する。"""
    helper = r"""
import json, math, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

out_dir = Path(sys.argv[1])
out_dir.mkdir(parents=True, exist_ok=True)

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

def load_latin(size):
    for p in (
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Supplemental/GillSans.ttc",
    ):
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return load_jp(size)

paths = {}

# 1. 青銅鳥居 額束 (江島神社)
img = Image.new("RGB", (384, 512), (48, 86, 74))
d = ImageDraw.Draw(img)
d.rectangle([12, 12, 371, 499], outline=(196, 174, 102), width=16)
d.rectangle([38, 38, 345, 473], outline=(112, 152, 134), width=5)
f = load_jp(84)
for i, ch in enumerate("江島神社"):
    d.text((192, 102 + i * 102), ch, font=f, fill=(238, 214, 136), anchor="mm")
p = out_dir / "plaque_enoshima.png"
img.save(p, optimize=True)
paths["plaque_bronze"] = str(p)

# 2. 朱塗鳥居・瑞心門 扁額 (辺津宮)
img = Image.new("RGB", (384, 512), (24, 22, 20))
d = ImageDraw.Draw(img)
d.rectangle([12, 12, 371, 499], outline=(214, 174, 66), width=18)
d.rectangle([38, 38, 345, 473], outline=(188, 42, 28), width=5)
f = load_jp(96)
for i, ch in enumerate("辺津宮"):
    d.text((192, 122 + i * 130), ch, font=f, fill=(244, 212, 114), anchor="mm")
p = out_dir / "plaque_hetsumiya.png"
img.save(p, optimize=True)
paths["plaque_hetsumiya"] = str(p)

# 3. 片瀬江ノ島駅 看板 (実写 10_ext: 暗木板・金文字・金縁枠)
img = Image.new("RGB", (768, 192), (34, 24, 20))
d = ImageDraw.Draw(img)
d.rectangle([8, 8, 759, 183], outline=(218, 184, 88), width=10)
d.rectangle([24, 24, 743, 167], outline=(168, 138, 66), width=3)
d.text((384, 78), "片瀬江ノ島駅", font=load_jp(72), fill=(246, 226, 152), anchor="mm")
d.text((384, 144), "KATASE-ENOSHIMA STATION", font=load_latin(24), fill=(224, 202, 140), anchor="mm")
p = out_dir / "sign_katase.png"
img.save(p, optimize=True)
paths["sign_katase"] = str(p)

# 4. 瑞心門 花格天井 (実写 14: 格子木枠 + 牡丹/蓮の円形彩色花紋)
img = Image.new("RGB", (512, 512), (218, 210, 192))
d = ImageDraw.Draw(img)
cell = 128
for iy in range(4):
    for ix in range(4):
        cx, cy = ix * cell + cell // 2, iy * cell + cell // 2
        d.rectangle([ix * cell, iy * cell, (ix + 1) * cell, (iy + 1) * cell], outline=(82, 52, 34), width=14)
        palette = [(186, 86, 78), (206, 148, 138), (94, 126, 98), (192, 158, 92)]
        col = palette[(ix + iy) % len(palette)]
        for k in range(8):
            a = k * math.pi / 4.0
            px, py = cx + math.cos(a) * 26, cy + math.sin(a) * 26
            d.ellipse([px - 12, py - 12, px + 12, py + 12], fill=col)
        d.ellipse([cx - 12, cy - 12, cx + 12, cy + 12], fill=(222, 188, 96))
p = out_dir / "coffered_ceiling.jpg"
img.save(p, "JPEG", quality=86)
paths["coffered_ceiling"] = str(p)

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
# Blender 5.x/多言語セーフ PBR マテリアルビルダー
# ==============================================================================


def make_pbr_mat(
    name: str,
    base_color: tuple[float, float, float, float] = (1.0, 1.0, 1.0, 1.0),
    *,
    metallic: float = 0.0,
    roughness: float = 0.5,
    emission_color: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    coat_weight: float = 0.0,
    coat_roughness: float = 0.06,
    alpha: float = 1.0,
    ior: float = 1.45,
) -> bpy.types.Material:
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


def make_pbr_triplet_mat(
    name: str,
    albedo_path: Path,
    normal_path: Path,
    rough_path: Path,
    *,
    metallic: float = 0.0,
    coat_weight: float = 0.0,
    coat_roughness: float = 0.08,
    normal_strength: float = 1.0,
    extension: str = "REPEAT",
) -> bpy.types.Material:
    """Base Color (sRGB) + Normal Map (Non-Color) + Roughness (Non-Color) をパックした本格 PBR マテリアル。"""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")

    def load_img(path: Path, non_color: bool) -> bpy.types.Image:
        img = bpy.data.images.load(str(path), check_existing=True)
        if non_color:
            img.colorspace_settings.name = "Non-Color"
        img.pack()
        return img

    ta = nt.nodes.new("ShaderNodeTexImage")
    ta.image = load_img(albedo_path, False)
    ta.extension = extension
    nt.links.new(ta.outputs["Color"], bsdf.inputs["Base Color"])

    tr = nt.nodes.new("ShaderNodeTexImage")
    tr.image = load_img(rough_path, True)
    tr.extension = extension
    nt.links.new(tr.outputs["Color"], bsdf.inputs["Roughness"])

    tn = nt.nodes.new("ShaderNodeTexImage")
    tn.image = load_img(normal_path, True)
    tn.extension = extension
    nm = nt.nodes.new("ShaderNodeNormalMap")
    nm.inputs["Strength"].default_value = normal_strength
    nt.links.new(tn.outputs["Color"], nm.inputs["Color"])
    nt.links.new(nm.outputs["Normal"], bsdf.inputs["Normal"])

    bsdf.inputs["Metallic"].default_value = metallic
    if "Coat Weight" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
    if "Coat Roughness" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    return mat


def make_textured_mat(
    name: str,
    image_path: Path,
    *,
    roughness: float = 0.42,
    metallic: float = 0.0,
    emission_strength: float = 0.0,
    extension: str = "EXTEND",
) -> bpy.types.Material:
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
    if emission_strength > 0.0 and "Emission Color" in bsdf.inputs:
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Emission Color"])
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


# ==============================================================================
# BMesh 共通ヘルパー (連続ロフト・垂木/組物付き反り瓦屋根・丸瓦リブ)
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
    auto_smooth_deg: float = 40.0,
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


def add_box(
    bm: bmesh.types.BMesh,
    uv_layer,
    center: Vector,
    size: Vector,
    *,
    mat_idx: int = 0,
    rot_x: float = 0.0,
    rot_y: float = 0.0,
    rot_z: float = 0.0,
    uv_scale: float = 0.42,
    smooth: bool = False,
) -> None:
    mat = (
        Matrix.Translation(center)
        @ Matrix.Rotation(rot_z, 4, "Z")
        @ Matrix.Rotation(rot_y, 4, "Y")
        @ Matrix.Rotation(rot_x, 4, "X")
        @ Matrix.Diagonal((size.x, size.y, size.z, 1.0))
    )
    res = bmesh.ops.create_cube(bm, size=1.0, matrix=mat)
    inv = mat.inverted()
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = smooth
            for loop in f.loops:
                co = inv @ loop.vert.co
                n = f.normal
                ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
                if az >= ax and az >= ay:
                    loop[uv_layer].uv = (
                        co.x * size.x * uv_scale + 0.5,
                        co.y * size.y * uv_scale + 0.5,
                    )
                elif ax >= ay:
                    loop[uv_layer].uv = (
                        co.y * size.y * uv_scale + 0.5,
                        co.z * size.z * uv_scale + 0.5,
                    )
                else:
                    loop[uv_layer].uv = (
                        co.x * size.x * uv_scale + 0.5,
                        co.z * size.z * uv_scale + 0.5,
                    )


def add_cyl_z(
    bm: bmesh.types.BMesh,
    uv_layer,
    center: Vector,
    r_bot: float,
    r_top: float,
    height: float,
    *,
    segments: int = 16,
    mat_idx: int = 0,
    uv_scale: float = 0.45,
    smooth: bool = True,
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
            f.smooth = smooth and abs(f.normal.z) < 0.72
            for loop in f.loops:
                co = loop.vert.co - center
                ang = (math.atan2(co.y, co.x) + math.pi) / (2.0 * math.pi)
                loop[uv_layer].uv = (ang, (co.z + height * 0.5) * uv_scale)


def add_cyl_between(
    bm: bmesh.types.BMesh,
    uv_layer,
    p0: Vector,
    p1: Vector,
    r0: float,
    r1: float,
    *,
    segments: int = 10,
    mat_idx: int = 0,
    uv_scale: float = 0.5,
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
    inv = mat.inverted()
    for vert in res["verts"]:
        for f in vert.link_faces:
            f.material_index = mat_idx
            f.smooth = True
            for loop in f.loops:
                local = inv @ loop.vert.co
                ang = (math.atan2(local.y, local.x) + math.pi) / (2.0 * math.pi)
                loop[uv_layer].uv = (ang, (local.z + length * 0.5) * uv_scale)


def add_quad_facing_front(
    bm: bmesh.types.BMesh,
    uv_layer,
    center: Vector,
    width: float,
    height: float,
    mat_idx: int,
    *,
    double_sided: bool = False,
) -> None:
    hw, hh = width * 0.5, height * 0.5
    pts = [
        Vector((center.x - hw, center.y, center.z - hh)),
        Vector((center.x + hw, center.y, center.z - hh)),
        Vector((center.x + hw, center.y, center.z + hh)),
        Vector((center.x - hw, center.y, center.z + hh)),
    ]
    f = bm.faces.new([bm.verts.new(p) for p in pts])
    f.material_index = mat_idx
    f.loops[0][uv_layer].uv = (0.0, 0.0)
    f.loops[1][uv_layer].uv = (1.0, 0.0)
    f.loops[2][uv_layer].uv = (1.0, 1.0)
    f.loops[3][uv_layer].uv = (0.0, 1.0)
    if double_sided:
        pts_b = [
            Vector((center.x + hw, center.y + 0.04, center.z - hh)),
            Vector((center.x - hw, center.y + 0.04, center.z - hh)),
            Vector((center.x - hw, center.y + 0.04, center.z + hh)),
            Vector((center.x + hw, center.y + 0.04, center.z + hh)),
        ]
        fb = bm.faces.new([bm.verts.new(p) for p in pts_b])
        fb.material_index = mat_idx
        fb.loops[0][uv_layer].uv = (0.0, 0.0)
        fb.loops[1][uv_layer].uv = (1.0, 0.0)
        fb.loops[2][uv_layer].uv = (1.0, 1.0)
        fb.loops[3][uv_layer].uv = (0.0, 1.0)


def add_lofted_beam(
    bm: bmesh.types.BMesh,
    uv_layer,
    profiles: list[tuple[Vector, list[tuple[float, float]]]],
    mat_idx: int,
    *,
    smooth: bool = True,
) -> None:
    """連続した断面プロファイル群をロフト接続して滑らかな反り笠木・島木を生成する。"""
    rings = []
    for origin, pts_yz in profiles:
        rings.append(
            [bm.verts.new(Vector((origin.x, origin.y + py, origin.z + pz))) for py, pz in pts_yz]
        )
    n_p = len(rings[0])
    n_s = len(rings) - 1
    for i in range(n_s):
        u0, u1 = i / n_s, (i + 1) / n_s
        for j in range(n_p):
            nj = (j + 1) % n_p
            v0, v1 = j / n_p, (j + 1) / n_p
            f = bm.faces.new((rings[i][j], rings[i][nj], rings[i + 1][nj], rings[i + 1][j]))
            f.material_index = mat_idx
            f.smooth = smooth
            f.loops[0][uv_layer].uv = (u0 * 2.0, v0)
            f.loops[1][uv_layer].uv = (u0 * 2.0, v1)
            f.loops[2][uv_layer].uv = (u1 * 2.0, v1)
            f.loops[3][uv_layer].uv = (u1 * 2.0, v0)
    f0 = bm.faces.new(list(reversed(rings[0])))
    f0.material_index = mat_idx
    f1 = bm.faces.new(rings[-1])
    f1.material_index = mat_idx


def add_detailed_hip_roof(
    bm: bmesh.types.BMesh,
    uv_layer,
    center_xy: tuple[float, float],
    base_z: float,
    width: float,
    depth: float,
    height: float,
    *,
    ridge_ratio: float = 0.44,
    curve_lift: float = 0.36,
    thickness: float = 0.28,
    mat_top: int = 0,
    mat_under: int = 1,
    mat_ridge: int = 2,
    mat_rafter: int = 1,
    rafter_spacing: float = 0.56,
    add_dragon_horns: bool = False,
    segs_x: int = 12,
    segs_y: int = 10,
) -> None:
    """立体丸瓦リブ・垂木 (rafters)・組物 (brackets)・鬼瓦・黄金竜尾飾りを備えた日本伝統反り屋根。"""
    cx, cy = center_xy
    hw, hd = width * 0.5, depth * 0.5
    ridge_hw = hw * ridge_ratio

    def roof_z(u: float, v: float) -> float:
        ax = max(0.0, (abs(u) * hw - ridge_hw) / max(hw - ridge_hw, 1e-3))
        ay = abs(v)
        dist = max(ax, ay)
        slope = (1.0 - dist) ** 1.38
        corner_lift = curve_lift * (u * u) * (v * v)
        return base_z + height * slope + corner_lift

    top_grid = []
    bot_grid = []
    for iy in range(segs_y + 1):
        v = -1.0 + 2.0 * iy / segs_y
        row_t = []
        row_b = []
        for ix in range(segs_x + 1):
            u = -1.0 + 2.0 * ix / segs_x
            px = cx + u * hw
            py = cy + v * hd
            pz = roof_z(u, v)
            row_t.append(bm.verts.new(Vector((px, py, pz))))
            row_b.append(bm.verts.new(Vector((px, py, pz - thickness))))
        top_grid.append(row_t)
        bot_grid.append(row_b)

    for iy in range(segs_y):
        for ix in range(segs_x):
            u0, u1 = ix / segs_x, (ix + 1) / segs_x
            v0, v1 = iy / segs_y, (iy + 1) / segs_y
            t00, t10 = top_grid[iy][ix], top_grid[iy][ix + 1]
            t11, t01 = top_grid[iy + 1][ix + 1], top_grid[iy + 1][ix]
            b00, b10 = bot_grid[iy][ix], bot_grid[iy][ix + 1]
            b11, b01 = bot_grid[iy + 1][ix + 1], bot_grid[iy + 1][ix]
            uv00, uv10 = (u0 * 3.5, v0 * 2.5), (u1 * 3.5, v0 * 2.5)
            uv11, uv01 = (u1 * 3.5, v1 * 2.5), (u0 * 3.5, v1 * 2.5)
            for verts, uvs in (
                ((t00, t10, t11), (uv00, uv10, uv11)),
                ((t00, t11, t01), (uv00, uv11, uv01)),
            ):
                ft = bm.faces.new(verts)
                ft.material_index = mat_top
                ft.smooth = False
                for loop, uv_c in zip(ft.loops, uvs, strict=True):
                    loop[uv_layer].uv = uv_c
            for verts in ((b11, b10, b00), (b01, b11, b00)):
                fb = bm.faces.new(verts)
                fb.material_index = mat_under
                fb.smooth = False

    # 軒先幕板キャップ
    for ix in range(segs_x):
        f0 = bm.faces.new(
            (bot_grid[0][ix], bot_grid[0][ix + 1], top_grid[0][ix + 1], top_grid[0][ix])
        )
        f1 = bm.faces.new(
            (
                top_grid[segs_y][ix],
                top_grid[segs_y][ix + 1],
                bot_grid[segs_y][ix + 1],
                bot_grid[segs_y][ix],
            )
        )
        f0.material_index = mat_under
        f1.material_index = mat_under
    for iy in range(segs_y):
        f0 = bm.faces.new(
            (top_grid[iy][0], bot_grid[iy][0], bot_grid[iy + 1][0], top_grid[iy + 1][0])
        )
        f1 = bm.faces.new(
            (
                bot_grid[iy][segs_x],
                top_grid[iy][segs_x],
                top_grid[iy + 1][segs_x],
                bot_grid[iy + 1][segs_x],
            )
        )
        f0.material_index = mat_under
        f1.material_index = mat_under

    # 露出垂木 (rafters) — 実写 19_zuishinmon_exterior.jpg の重厚な軒裏表現!
    n_raft = max(4, int(width / rafter_spacing))
    for i in range(n_raft + 1):
        u = -0.94 + 1.88 * i / n_raft
        px = cx + u * hw
        for sy in (-1.0, 1.0):
            p_in = Vector((px, cy + sy * hd * 0.62, roof_z(u, sy * 0.62) - thickness - 0.04))
            p_out = Vector((px, cy + sy * hd * 0.99, roof_z(u, sy * 0.99) - thickness - 0.03))
            add_cyl_between(bm, uv_layer, p_in, p_out, 0.055, 0.050, segments=4, mat_idx=mat_rafter)
    # 軒先組物 (斗栱 bracket blocks — 屋根裏に完全収納して表面貫通をゼロ化!)
    n_brk = max(3, int(width / 2.2))
    for i in range(n_brk):
        u = -0.74 + 1.48 * i / max(1, n_brk - 1)
        px = cx + u * hw
        for sy in (-1.0, 1.0):
            bz = base_z - 0.26
            add_box(
                bm,
                uv_layer,
                Vector((px, cy + sy * hd * 0.64, bz)),
                Vector((0.34, 0.26, 0.14)),
                mat_idx=mat_rafter,
            )
            add_box(
                bm,
                uv_layer,
                Vector((px, cy + sy * hd * 0.68, bz + 0.11)),
                Vector((0.46, 0.34, 0.10)),
                mat_idx=mat_ridge,
            )

    # 隅降棟の立体丸瓦リブ (4本)
    if ridge_hw > 0.1:
        for sx in (-1.0, 1.0):
            for sy in (-1.0, 1.0):
                pts = []
                for k in range(5):
                    t = k / 4.0
                    u = sx * (ridge_ratio + (1.0 - ridge_ratio) * t)
                    v = sy * t
                    pts.append(Vector((cx + u * hw, cy + v * hd, roof_z(u, v) + 0.07)))
                for k in range(len(pts) - 1):
                    add_cyl_between(
                        bm, uv_layer, pts[k], pts[k + 1], 0.10, 0.085, segments=6, mat_idx=mat_ridge
                    )

    # 段付き大棟・鬼瓦・(片瀬江ノ島駅の)黄金カール竜尾飾り
    rz = base_z + height + 0.14
    add_box(
        bm,
        uv_layer,
        Vector((cx, cy, rz)),
        Vector((ridge_hw * 2.0 + 0.40, 0.36, 0.28)),
        mat_idx=mat_ridge,
    )
    add_box(
        bm,
        uv_layer,
        Vector((cx, cy, rz + 0.18)),
        Vector((ridge_hw * 2.0 + 0.24, 0.22, 0.16)),
        mat_idx=mat_ridge,
    )
    for sx in (-1.0, 1.0):
        ex = cx + sx * (ridge_hw + 0.24)
        add_box(
            bm, uv_layer, Vector((ex, cy, rz + 0.20)), Vector((0.28, 0.46, 0.44)), mat_idx=mat_ridge
        )
        if add_dragon_horns:
            # 実写 10_ext のカールした黄金の鬼飾り (3セグメント曲線)
            h_pts = [
                Vector((ex, cy, rz + 0.34)),
                Vector((ex + sx * 0.48, cy, rz + 0.68)),
                Vector((ex + sx * 0.72, cy, rz + 1.24)),
                Vector((ex + sx * 0.34, cy, rz + 1.50)),
            ]
            for k in range(len(h_pts) - 1):
                add_cyl_between(
                    bm,
                    uv_layer,
                    h_pts[k],
                    h_pts[k + 1],
                    0.20 - k * 0.03,
                    0.16 - k * 0.03,
                    segments=8,
                    mat_idx=mat_ridge,
                )


# ==============================================================================
# 11 大ランドマーク フォトリアルビルダー
# ==============================================================================


def build_torii(
    name: str,
    mats: dict[str, bpy.types.Material],
    *,
    is_bronze: bool,
) -> bpy.types.Object:
    """1. BronzeTorii / 2. VermilionTorii — 連続ロフト反り笠木・島木 & 八角亀腹石。"""
    root = new_root(name)
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()

    main_mat = mats["bronze"] if is_bronze else mats["vermilion"]
    cap_mat = mats["bronze_dark"] if is_bronze else mats["slate_dark"]
    base_mat = mats["granite"] if is_bronze else mats["dark_stone"]
    plaque_mat = mats["plaque_bronze"] if is_bronze else mats["plaque_hetsumiya"]
    trim_mat = mats["gold"]
    m_list = [main_mat, cap_mat, base_mat, plaque_mat, trim_mat]

    pillar_half_x = 2.45
    height = 6.72
    batter = 0.27

    for sx in (-1.0, 1.0):
        # 彫刻風八角亀腹石台座
        add_cyl_z(
            bm,
            uv,
            Vector((sx * pillar_half_x, 0.0, 0.12)),
            0.54,
            0.52,
            0.24,
            segments=8,
            mat_idx=2,
            smooth=False,
        )
        add_cyl_z(
            bm,
            uv,
            Vector((sx * pillar_half_x, 0.0, 0.42)),
            0.46,
            0.36,
            0.38,
            segments=12,
            mat_idx=2,
        )
        add_cyl_z(
            bm,
            uv,
            Vector((sx * pillar_half_x, 0.0, 0.72)),
            0.35,
            0.30,
            0.26,
            segments=18,
            mat_idx=1 if is_bronze else 2,
        )
        # 転び主柱
        p_bot = Vector((sx * pillar_half_x, 0.0, 0.55))
        p_top = Vector((sx * (pillar_half_x - batter), 0.0, height - 0.52))
        add_cyl_between(bm, uv, p_bot, p_top, 0.275, 0.228, segments=22, mat_idx=0)
        # 装飾カラー (台輪)
        if is_bronze:
            for dz in (height - 1.05, 1.15):
                t_c = dz / height
                cx = sx * (pillar_half_x - batter * t_c)
                add_cyl_z(bm, uv, Vector((cx, 0.0, dz)), 0.295, 0.295, 0.14, segments=22, mat_idx=4)

    # 貫 (ぬき) + 楔 (くさび)
    nuki_z = height - 1.62
    add_box(bm, uv, Vector((0.0, 0.0, nuki_z)), Vector((7.08, 0.22, 0.34)), mat_idx=0)
    for sx in (-1.0, 1.0):
        px = sx * (pillar_half_x - batter * 0.78)
        add_box(bm, uv, Vector((px, 0.0, nuki_z)), Vector((0.72, 0.30, 0.44)), mat_idx=1)

    # 連続ロフト反り島木 & 笠木 (14個の段差箱を完全廃止!)
    segs = 22
    span_hw = 4.28
    shimagi_profiles = []
    kasagi_profiles = []
    for i in range(segs + 1):
        t = -1.0 + 2.0 * i / segs
        x = t * span_hw
        lift = 0.54 * (abs(t) ** 2.35)
        w_taper = 1.0 - 0.08 * (t * t)
        shimagi_profiles.append(
            (
                Vector((x, 0.0, height - 0.36 + lift)),
                [(-0.24, -0.14), (0.24, -0.14), (0.26, 0.14), (-0.26, 0.14)],
            )
        )
        kasagi_profiles.append(
            (
                Vector((x, 0.0, height - 0.04 + lift)),
                [
                    (-0.34 * w_taper, -0.13),
                    (0.34 * w_taper, -0.13),
                    (0.38 * w_taper, 0.14),
                    (0.0, 0.21),
                    (-0.38 * w_taper, 0.14),
                ],
            )
        )
    add_lofted_beam(bm, uv, shimagi_profiles, mat_idx=0, smooth=True)
    add_lofted_beam(bm, uv, kasagi_profiles, mat_idx=1, smooth=True)

    # 立体縁付き額束 & 扁額 (江島神社 / 辺津宮)
    gx_z = 0.5 * (nuki_z + height - 0.36)
    add_box(bm, uv, Vector((0.0, 0.0, gx_z)), Vector((0.84, 0.28, 1.24)), mat_idx=0)
    add_box(bm, uv, Vector((0.0, -0.15, gx_z)), Vector((0.88, 0.09, 1.22)), mat_idx=4)
    add_box(bm, uv, Vector((0.0, 0.15, gx_z)), Vector((0.88, 0.09, 1.22)), mat_idx=4)
    add_quad_facing_front(bm, uv, Vector((0.0, -0.20, gx_z)), 0.74, 1.08, mat_idx=3)
    add_quad_facing_front(
        bm, uv, Vector((0.0, 0.16, gx_z)), 0.74, 1.08, mat_idx=3, double_sided=True
    )

    link_mesh(bm, f"{name}_Mesh", m_list, root, auto_smooth_deg=44.0)
    return root


def add_smooth_arch_spandrel(
    bm: bmesh.types.BMesh,
    uv_layer,
    center_x: float,
    y_front: float,
    y_back: float,
    z_spring: float,
    z_top: float,
    half_span: float,
    arch_height: float,
    mat_idx: int,
    *,
    segs: int = 16,
) -> None:
    """滑らかな半円/楕円アーチ隧道の上部スパンドレル壁を一括生成する (段差箱ゼロ!)。"""
    y0, y1 = min(y_front, y_back), max(y_front, y_back)
    front_in = []
    front_out = []
    back_in = []
    back_out = []
    for i in range(segs + 1):
        ang = math.pi * (1.0 - i / segs)  # pi (left) -> 0 (right)
        ax = center_x + math.cos(ang) * half_span
        az = z_spring + math.sin(ang) * arch_height
        ox = center_x + (-half_span + 2.0 * half_span * (i / segs))
        front_in.append(bm.verts.new(Vector((ax, y0, az))))
        front_out.append(bm.verts.new(Vector((ox, y0, z_top))))
        back_in.append(bm.verts.new(Vector((ax, y1, az))))
        back_out.append(bm.verts.new(Vector((ox, y1, z_top))))
    for i in range(segs):
        ff = bm.faces.new((front_in[i], front_in[i + 1], front_out[i + 1], front_out[i]))
        fb = bm.faces.new((back_in[i + 1], back_in[i], back_out[i], back_out[i + 1]))
        fs = bm.faces.new((front_in[i + 1], front_in[i], back_in[i], back_in[i + 1]))
        for f in (ff, fb, fs):
            f.material_index = mat_idx
            f.smooth = f is fs
            for lp in f.loops:
                lp[uv_layer].uv = (lp.vert.co.x * 0.25 + 0.5, lp.vert.co.z * 0.25 + 0.5)


def build_zuishinmon_gate(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """3. ZuishinmonGate (実写 14/19: 白漆喰アーチ隧道・花格天井・垂木/組物・擬宝珠欄干・丸瓦屋根)。"""
    root = new_root("ZuishinmonGate")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    # [0]=vermilion, [1]=plaster, [2]=kawara_roof, [3]=granite, [4]=gold, [5]=cedar, [6]=coffered
    m_list = [
        mats["vermilion"],
        mats["plaster"],
        mats["kawara_roof"],
        mats["granite"],
        mats["gold"],
        mats["cedar"],
        mats["coffered_ceiling"],
    ]

    # 左右花崗岩基礎 & 白漆喰翼棟 (中央 3.8m の開放通路)
    for sx in (-1.0, 1.0):
        add_box(bm, uv, Vector((sx * 3.70, 0.0, 0.28)), Vector((3.72, 5.56, 0.56)), mat_idx=3)
        add_box(bm, uv, Vector((sx * 3.72, 0.0, 2.40)), Vector((3.38, 5.00, 3.76)), mat_idx=1)
        for px in (sx * 2.02, sx * 5.40):
            for py in (-2.50, 0.0, 2.50):
                add_cyl_z(bm, uv, Vector((px, py, 2.40)), 0.20, 0.19, 3.84, segments=14, mat_idx=0)
        # 深みのある木造格子戸 (実写 14/19)
        for sy in (-2.52, 2.52):
            add_box(bm, uv, Vector((sx * 3.72, sy, 2.38)), Vector((1.72, 0.16, 1.62)), mat_idx=5)
            add_box(bm, uv, Vector((sx * 3.72, sy, 2.38)), Vector((1.88, 0.20, 0.12)), mat_idx=0)
            for k in range(-4, 5):
                add_box(
                    bm,
                    uv,
                    Vector((sx * 3.72 + k * 0.18, sy, 2.38)),
                    Vector((0.04, 0.18, 1.56)),
                    mat_idx=0,
                )

    # 滑らかな白漆喰アーチ隧道スパンドレル (段差箱を完全廃止!)
    add_smooth_arch_spandrel(bm, uv, 0.0, -2.52, 2.52, 3.05, 4.26, 2.02, 1.04, mat_idx=1, segs=18)

    # 隧道内の花格天井 (実写 14!)
    add_box(bm, uv, Vector((0.0, 0.0, 4.30)), Vector((4.25, 5.12, 0.28)), mat_idx=5)
    c_pts = [
        Vector((-2.02, -2.48, 4.14)),
        Vector((-2.02, 2.48, 4.14)),
        Vector((2.02, 2.48, 4.14)),
        Vector((2.02, -2.48, 4.14)),
    ]
    fc = bm.faces.new([bm.verts.new(p) for p in c_pts])
    fc.material_index = 6
    fc.loops[0][uv].uv = (0.0, 0.0)
    fc.loops[1][uv].uv = (0.0, 1.0)
    fc.loops[2][uv].uv = (1.0, 1.0)
    fc.loops[3][uv].uv = (1.0, 0.0)

    # 下層軒梁 & 腰屋根 (露出垂木 + 組物)
    for sy in (-2.52, 2.52):
        add_box(bm, uv, Vector((0.0, sy, 4.24)), Vector((11.2, 0.34, 0.36)), mat_idx=0)
    add_detailed_hip_roof(
        bm,
        uv,
        (0.0, 0.0),
        4.55,
        13.6,
        7.8,
        1.78,
        ridge_ratio=0.58,
        curve_lift=0.40,
        mat_top=2,
        mat_under=5,
        mat_ridge=4,
        mat_rafter=5,
    )

    # 二層回縁欄干 (擬宝珠付き) + 上層殿
    add_box(bm, uv, Vector((0.0, 0.0, 5.84)), Vector((8.80, 4.75, 0.26)), mat_idx=0)
    for sy in (-2.30, 2.30):
        add_box(bm, uv, Vector((0.0, sy, 6.46)), Vector((8.88, 0.14, 0.10)), mat_idx=0)
        add_box(bm, uv, Vector((0.0, sy, 6.20)), Vector((8.88, 0.10, 0.08)), mat_idx=0)
        for ix in range(-4, 5):
            px = ix * 1.05
            add_box(bm, uv, Vector((px, sy, 6.20)), Vector((0.11, 0.12, 0.66)), mat_idx=0)
            # 金擬宝珠
            add_cyl_z(bm, uv, Vector((px, sy, 6.62)), 0.075, 0.032, 0.16, segments=10, mat_idx=4)
    add_box(bm, uv, Vector((0.0, 0.0, 7.18)), Vector((7.65, 3.85, 2.45)), mat_idx=1)
    for px in (-3.82, -1.92, 1.92, 3.82):
        for sy in (-1.94, 1.94):
            add_cyl_z(bm, uv, Vector((px, sy, 7.18)), 0.17, 0.15, 2.48, segments=14, mat_idx=0)
    add_box(bm, uv, Vector((0.0, -1.98, 7.06)), Vector((1.78, 0.14, 1.88)), mat_idx=5)
    add_box(bm, uv, Vector((0.0, -2.02, 8.10)), Vector((1.24, 0.10, 0.68)), mat_idx=4)

    add_detailed_hip_roof(
        bm,
        uv,
        (0.0, 0.0),
        8.45,
        12.8,
        8.0,
        2.62,
        ridge_ratio=0.46,
        curve_lift=0.50,
        mat_top=2,
        mat_under=5,
        mat_ridge=4,
        mat_rafter=5,
    )

    link_mesh(bm, "ZuishinmonGate_Mesh", m_list, root, auto_smooth_deg=42.0)
    return root


def build_enoshima_shrine_hall(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """4. EnoshimaShrineHall — 垂木/組物・擬宝珠欄干・賽銭箱・太鈴緒・丸瓦屋根。"""
    root = new_root("EnoshimaShrineHall")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [
        mats["vermilion"],
        mats["plaster"],
        mats["kawara_roof"],
        mats["granite"],
        mats["cedar"],
        mats["gold"],
        mats["hemp_rope"],
    ]

    add_box(bm, uv, Vector((0.0, 0.25, 0.56)), Vector((11.8, 8.3, 1.12)), mat_idx=3)
    for step in range(5):
        sz = 0.115 + step * 0.225
        sy = -5.30 + step * 0.36
        add_box(bm, uv, Vector((0.0, sy, sz * 0.5)), Vector((4.68, 0.42, sz)), mat_idx=3)
    for sx in (-2.42, 2.42):
        add_cyl_between(
            bm, uv, Vector((sx, -5.34, 0.92)), Vector((sx, -3.72, 1.86)), 0.085, 0.085, mat_idx=0
        )
        add_cyl_z(bm, uv, Vector((sx, -5.34, 0.46)), 0.085, 0.085, 0.92, segments=10, mat_idx=0)
        add_cyl_z(bm, uv, Vector((sx, -5.34, 1.00)), 0.095, 0.04, 0.18, segments=10, mat_idx=5)

    add_box(bm, uv, Vector((0.0, 0.70, 3.08)), Vector((9.9, 5.8, 3.92)), mat_idx=1)
    add_box(bm, uv, Vector((0.0, -2.90, 1.18)), Vector((11.5, 2.0, 0.18)), mat_idx=4)
    for sx in (-5.60, 5.60):
        add_box(bm, uv, Vector((sx, -2.90, 1.76)), Vector((0.12, 2.0, 0.10)), mat_idx=0)
        for py in (-3.82, -2.90, -1.98):
            add_box(bm, uv, Vector((sx, py, 1.46)), Vector((0.11, 0.11, 0.60)), mat_idx=0)
            add_cyl_z(bm, uv, Vector((sx, py, 1.86)), 0.075, 0.032, 0.16, segments=10, mat_idx=5)

    # 正面格子扉・欄間・賽銭箱 (格子バー付き)
    add_box(bm, uv, Vector((0.0, -2.23, 2.68)), Vector((3.86, 0.16, 2.98)), mat_idx=4)
    for k in range(-4, 5):
        add_box(bm, uv, Vector((k * 0.42, -2.32, 2.68)), Vector((0.055, 0.09, 2.92)), mat_idx=0)
    add_box(bm, uv, Vector((0.0, -2.32, 4.18)), Vector((5.80, 0.18, 0.46)), mat_idx=5)
    add_box(bm, uv, Vector((0.0, -3.22, 1.64)), Vector((2.64, 0.90, 0.92)), mat_idx=4)
    for ix in range(-5, 6):
        add_box(bm, uv, Vector((ix * 0.22, -3.22, 2.13)), Vector((0.07, 0.86, 0.06)), mat_idx=5)

    # 柱 & 向拝柱 & 鈴・鈴緒
    for px in (-4.92, -2.46, 2.46, 4.92):
        add_cyl_z(bm, uv, Vector((px, -2.30, 3.08)), 0.215, 0.195, 3.92, segments=16, mat_idx=0)
        add_cyl_z(bm, uv, Vector((px, 3.60, 3.08)), 0.215, 0.195, 3.92, segments=16, mat_idx=0)
    for px in (-2.38, 2.38):
        add_cyl_z(bm, uv, Vector((px, -4.38, 2.70)), 0.185, 0.175, 3.26, segments=16, mat_idx=0)
    add_box(bm, uv, Vector((0.0, -4.38, 4.24)), Vector((5.20, 0.32, 0.36)), mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, -3.88, 3.92)), 0.26, 0.22, 0.40, segments=16, mat_idx=5)
    add_cyl_z(bm, uv, Vector((0.0, -3.88, 2.94)), 0.11, 0.065, 1.76, segments=12, mat_idx=6)

    add_detailed_hip_roof(
        bm,
        uv,
        (0.0, 0.45),
        5.05,
        13.5,
        9.6,
        3.02,
        ridge_ratio=0.52,
        curve_lift=0.48,
        mat_top=2,
        mat_under=4,
        mat_ridge=5,
        mat_rafter=4,
    )
    add_detailed_hip_roof(
        bm,
        uv,
        (0.0, -3.98),
        4.18,
        6.0,
        3.3,
        1.18,
        ridge_ratio=0.64,
        curve_lift=0.24,
        mat_top=2,
        mat_under=4,
        mat_ridge=5,
        mat_rafter=4,
        segs_x=8,
        segs_y=6,
    )

    link_mesh(bm, "EnoshimaShrineHall_Mesh", m_list, root, auto_smooth_deg=42.0)
    return root


def build_sea_candle_tower(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """5. SeaCandleTower (実写 15: 59.80m 逆円錐ラティス・ガセット板・螺旋階段・透過多面ガラス展望室 + `SeaCandleBeacon`)。"""
    root = new_root("SeaCandleTower")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    # [0]=steel_white, [1]=concrete, [2]=glass_deck, [3]=dark_frame, [4]=warm_interior
    m_list = [
        mats["steel_white"],
        mats["concrete"],
        mats["seacandle_glass"],
        mats["dark_frame"],
        mats["warm_interior"],
    ]

    add_cyl_z(bm, uv, Vector((0.0, 0.0, 1.90)), 13.4, 12.6, 3.80, segments=32, mat_idx=1)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 3.92)), 12.9, 12.9, 0.30, segments=32, mat_idx=0)
    # 中央白エレベータシャフト + 縦帯補強リブ
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 23.2)), 2.85, 2.55, 39.2, segments=22, mat_idx=0)
    # 連続螺旋階段 + 手すり
    stair_turns = 4.5
    n_steps = 68
    prev_out = None
    prev_in = None
    for i in range(n_steps):
        t = i / n_steps
        ang = t * stair_turns * 2.0 * math.pi
        z_s = 4.2 + t * 38.0
        r_mid = 3.55 + 0.35 * t
        add_box(
            bm,
            uv,
            Vector((math.cos(ang) * r_mid, math.sin(ang) * r_mid, z_s)),
            Vector((1.95, 0.72, 0.16)),
            mat_idx=3,
            rot_z=ang,
        )
        p_out = Vector((math.cos(ang) * (r_mid + 0.94), math.sin(ang) * (r_mid + 0.94), z_s + 0.65))
        p_in = Vector((math.cos(ang) * (r_mid - 0.85), math.sin(ang) * (r_mid - 0.85), z_s + 0.05))
        if prev_out is not None:
            add_cyl_between(bm, uv, prev_out, p_out, 0.09, 0.09, segments=6, mat_idx=3)
            add_cyl_between(bm, uv, prev_in, p_in, 0.11, 0.11, segments=6, mat_idx=3)
        prev_out, prev_in = p_out, p_in

    def tower_radius(t: float) -> float:
        return 6.6 + 3.9 * (t**1.35)

    n_ribs = 14
    z0, z1 = 4.0, 42.8
    steps = 7
    for i in range(n_ribs):
        a0_base = (2.0 * math.pi * i) / n_ribs
        for s in range(steps):
            t0, t1 = s / steps, (s + 1) / steps
            r0, r1 = tower_radius(t0), tower_radius(t1)
            a0 = a0_base + math.radians(16.0) * t0
            a1 = a0_base + math.radians(16.0) * t1
            add_cyl_between(
                bm,
                uv,
                Vector((math.cos(a0) * r0, math.sin(a0) * r0, z0 + (z1 - z0) * t0)),
                Vector((math.cos(a1) * r1, math.sin(a1) * r1, z0 + (z1 - z0) * t1)),
                0.30,
                0.28,
                segments=8,
                mat_idx=0,
            )
            a0_alt = a0_base - math.radians(32.0) * t0
            a1_alt = a0_base - math.radians(32.0) * t1
            add_cyl_between(
                bm,
                uv,
                Vector((math.cos(a0_alt) * r0, math.sin(a0_alt) * r0, z0 + (z1 - z0) * t0)),
                Vector((math.cos(a1_alt) * r1, math.sin(a1_alt) * r1, z0 + (z1 - z0) * t1)),
                0.18,
                0.18,
                segments=6,
                mat_idx=0,
            )

    # 水平補強リング + 構造ガセットプレート
    for t in (0.14, 0.29, 0.44, 0.59, 0.74, 0.88, 1.0):
        rr = tower_radius(t)
        rz = z0 + (z1 - z0) * t
        for i in range(20):
            a0 = (2.0 * math.pi * i) / 20
            a1 = (2.0 * math.pi * (i + 1)) / 20
            add_cyl_between(
                bm,
                uv,
                Vector((math.cos(a0) * rr, math.sin(a0) * rr, rz)),
                Vector((math.cos(a1) * rr, math.sin(a1) * rr, rz)),
                0.26,
                0.26,
                segments=6,
                mat_idx=0,
            )
        for i in range(0, 20, 2):
            ang = (2.0 * math.pi * i) / 20
            add_box(
                bm,
                uv,
                Vector((math.cos(ang) * rr, math.sin(ang) * rr, rz)),
                Vector((0.46, 0.46, 0.46)),
                mat_idx=3,
                rot_z=ang,
            )

    # 円形多面ガラス展望フロア (床・天井コアリングを見せ、単色白バンド感を完全排除!)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 43.4)), 10.6, 11.4, 1.4, segments=32, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 44.5)), 9.6, 9.6, 0.5, segments=28, mat_idx=3)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 46.2)), 5.8, 5.8, 3.6, segments=24, mat_idx=4)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 46.2)), 11.0, 11.3, 4.4, segments=32, mat_idx=2)
    for i in range(20):
        ang = (2.0 * math.pi * i) / 20
        add_cyl_between(
            bm,
            uv,
            Vector((math.cos(ang) * 11.15, math.sin(ang) * 11.15, 44.0)),
            Vector((math.cos(ang) * 11.40, math.sin(ang) * 11.40, 48.6)),
            0.16,
            0.16,
            segments=6,
            mat_idx=3,
        )
    # 水平ガラスサッシリング
    for rz, rr in ((44.8, 11.12), (47.2, 11.34)):
        for i in range(20):
            a0, a1 = (2.0 * math.pi * i) / 20, (2.0 * math.pi * (i + 1)) / 20
            add_cyl_between(
                bm,
                uv,
                Vector((math.cos(a0) * rr, math.sin(a0) * rr, rz)),
                Vector((math.cos(a1) * rr, math.sin(a1) * rr, rz)),
                0.08,
                0.08,
                segments=6,
                mat_idx=3,
            )

    # 屋外スカイデッキリム & ガラス手すり + レーダードーム + 避雷針尖塔 (厳密 59.80m!)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 49.0)), 11.8, 11.6, 1.1, segments=32, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 50.1)), 11.4, 11.4, 1.0, segments=32, mat_idx=2)
    for i in range(24):
        a0 = (2.0 * math.pi * i) / 24
        a1 = (2.0 * math.pi * (i + 1)) / 24
        add_cyl_between(
            bm,
            uv,
            Vector((math.cos(a0) * 11.4, math.sin(a0) * 11.4, 50.6)),
            Vector((math.cos(a1) * 11.4, math.sin(a1) * 11.4, 50.6)),
            0.09,
            0.09,
            segments=6,
            mat_idx=3,
        )
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 51.4)), 4.6, 4.2, 3.6, segments=22, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 54.4)), 3.2, 2.2, 1.2, segments=22, mat_idx=0)
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, 0.0, 55.0)),
        Vector((0.0, 0.0, 59.80)),
        0.42,
        0.10,
        segments=10,
        mat_idx=0,
    )

    link_mesh(bm, "SeaCandleTower_Mesh", m_list, root, auto_smooth_deg=44.0)

    bm_b = bmesh.new()
    uv_b = bm_b.loops.layers.uv.verify()
    add_cyl_z(bm_b, uv_b, Vector((0.0, 0.0, 53.0)), 4.75, 4.75, 2.2, segments=24, mat_idx=0)
    link_mesh(bm_b, "SeaCandleBeacon", [mats["beacon"]], root, auto_smooth_deg=55.0)
    return root


def build_katase_dragon_station(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """6. KataseDragonStation — 実写 10_katase_enoshima_station_ext.jpg 忠実再現 (竜宮門・緑青銅瓦・黄金カール飾り)。"""
    root = new_root("KataseDragonStation")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    # [0]=vermilion, [1]=plaster, [2]=verdigris_roof, [3]=gold, [4]=dark_glass, [5]=granite, [6]=sign_katase, [7]=cedar
    m_list = [
        mats["vermilion"],
        mats["plaster"],
        mats["verdigris_roof"],
        mats["gold"],
        mats["dark_glass"],
        mats["granite"],
        mats["sign_katase"],
        mats["cedar"],
    ]

    # 駅前基壇エプロン
    add_box(bm, uv, Vector((0.0, 0.0, 0.16)), Vector((26.8, 11.2, 0.32)), mat_idx=5)

    # 左右翼棟 (1F白漆喰 + 暗色コンコース奥行きガラス + 朱塗柱列 + 片流れ緑青銅屋根)
    for sx in (-1.0, 1.0):
        wx = sx * 8.4
        add_box(bm, uv, Vector((wx, 1.2, 2.15)), Vector((9.6, 5.2, 3.7)), mat_idx=1)
        # 暗色ガラス自動ドア帯 (ネオン黄矩形を廃止!)
        add_box(bm, uv, Vector((wx, -1.44, 1.55)), Vector((6.8, 0.18, 2.50)), mat_idx=4)
        for dx in (-2.4, 0.0, 2.4):
            add_box(bm, uv, Vector((wx + dx, -1.54, 1.55)), Vector((0.12, 0.10, 2.52)), mat_idx=0)
        # 前方キャノピー支柱 & 軒下垂木
        for px in (wx - 4.2, wx - 1.4, wx + 1.4, wx + 4.2):
            add_cyl_z(bm, uv, Vector((px, -3.10, 1.95)), 0.16, 0.15, 3.30, segments=12, mat_idx=0)
        add_detailed_hip_roof(
            bm,
            uv,
            (wx, -0.5),
            3.68,
            10.2,
            6.8,
            1.45,
            ridge_ratio=0.72,
            curve_lift=0.22,
            mat_top=2,
            mat_under=7,
            mat_ridge=3,
            mat_rafter=0,
            segs_x=8,
            segs_y=6,
        )

    # 中央突出「竜宮門」アーチ (実写 10_ext!)
    # 左右の太い朱塗壁柱
    for sx in (-1.0, 1.0):
        add_box(bm, uv, Vector((sx * 2.75, -1.2, 2.35)), Vector((2.20, 4.80, 4.10)), mat_idx=0)
        add_box(bm, uv, Vector((sx * 2.75, -1.2, 0.28)), Vector((2.32, 4.92, 0.56)), mat_idx=5)
    # 上部まぐさ梁
    add_box(bm, uv, Vector((0.0, -1.2, 4.10)), Vector((7.70, 4.80, 1.10)), mat_idx=0)
    # 滑らかな朱塗アーチ開口 (実写 10_ext: 半円アーチ竜宮門!)
    add_smooth_arch_spandrel(bm, uv, 0.0, -3.60, 1.20, 2.15, 3.62, 1.65, 1.38, mat_idx=0, segs=18)
    # 暗く奥深いコンコース内壁 + ガラス改札背景 (平面黄矩形を完全廃止!)
    add_box(bm, uv, Vector((0.0, 1.15, 2.25)), Vector((4.80, 0.24, 3.85)), mat_idx=4)
    add_box(bm, uv, Vector((0.0, -1.20, 3.60)), Vector((4.20, 4.60, 0.20)), mat_idx=7)

    # 中央看板 (実写 10_ext: 黒木地金枠「片瀬江ノ島駅」をアーチ直上に完全非遮蔽配置!)
    add_box(bm, uv, Vector((0.0, -3.72, 4.30)), Vector((4.60, 0.18, 1.06)), mat_idx=7)
    add_quad_facing_front(bm, uv, Vector((0.0, -3.82, 4.30)), 4.30, 0.94, mat_idx=6)

    # 中央竜宮門上の朱塗垂木・組物付き反り緑青銅屋根 (黄金カール鬼飾!)
    add_detailed_hip_roof(
        bm,
        uv,
        (0.0, -1.35),
        5.08,
        9.4,
        6.8,
        2.10,
        ridge_ratio=0.42,
        curve_lift=0.68,
        mat_top=2,
        mat_under=0,
        mat_ridge=3,
        mat_rafter=0,
        add_dragon_horns=True,
    )

    # 後方2F白漆喰クレーストーリー + 朱塗縦格子 + 主大屋根 (実写 10_ext!)
    add_box(bm, uv, Vector((0.0, 1.65, 6.20)), Vector((14.6, 5.2, 2.90)), mat_idx=1)
    for px in (-7.2, -4.8, -2.4, 0.0, 2.4, 4.8, 7.2):
        add_cyl_z(bm, uv, Vector((px, -0.98, 6.20)), 0.17, 0.16, 2.96, segments=10, mat_idx=0)
    add_box(bm, uv, Vector((0.0, -1.02, 6.18)), Vector((14.4, 0.12, 0.14)), mat_idx=0)
    add_detailed_hip_roof(
        bm,
        uv,
        (0.0, 1.65),
        7.85,
        18.2,
        8.6,
        2.95,
        ridge_ratio=0.48,
        curve_lift=0.72,
        mat_top=2,
        mat_under=0,
        mat_ridge=3,
        mat_rafter=0,
        add_dragon_horns=True,
    )

    # 頂部中央の黄金宝珠飾り
    add_cyl_z(bm, uv, Vector((0.0, -1.35, 7.65)), 0.28, 0.09, 1.35, segments=12, mat_idx=3)

    link_mesh(bm, "KataseDragonStation_Mesh", m_list, root, auto_smooth_deg=42.0)
    return root


def build_yacht_harbor_lighthouse(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """7. YachtHarborLighthouse (湘南港白灯台 — 赤帯・モールディング・手すり・灯室)。"""
    root = new_root("YachtHarborLighthouse")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [
        mats["steel_white"],
        mats["vermilion"],
        mats["concrete"],
        mats["dark_frame"],
        mats["beacon"],
    ]

    add_cyl_z(
        bm, uv, Vector((0.0, 0.0, 0.70)), 2.95, 2.75, 1.40, segments=8, mat_idx=2, smooth=False
    )
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 1.52)), 2.65, 2.30, 0.30, segments=24, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 4.95)), 2.15, 1.68, 6.80, segments=24, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 9.35)), 1.68, 1.54, 2.00, segments=24, mat_idx=1)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 11.55)), 1.54, 1.42, 2.40, segments=24, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 12.95)), 2.18, 2.18, 0.36, segments=28, mat_idx=0)
    for i in range(16):
        ang = (2.0 * math.pi * i) / 16
        px, py = math.cos(ang) * 2.05, math.sin(ang) * 2.05
        add_cyl_z(bm, uv, Vector((px, py, 13.55)), 0.05, 0.05, 1.0, segments=6, mat_idx=3)
        na = (2.0 * math.pi * (i + 1)) / 16
        add_cyl_between(
            bm,
            uv,
            Vector((px, py, 14.05)),
            Vector((math.cos(na) * 2.05, math.sin(na) * 2.05, 14.05)),
            0.05,
            0.05,
            segments=6,
            mat_idx=3,
        )
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 14.15)), 1.12, 1.12, 1.75, segments=22, mat_idx=4)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 15.30)), 1.32, 0.56, 0.85, segments=22, mat_idx=1)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 16.05)), 0.14, 0.05, 0.90, segments=10, mat_idx=3)
    link_mesh(bm, "YachtHarborLighthouse_Mesh", m_list, root, auto_smooth_deg=44.0)
    return root


def build_moored_yacht(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """8. MooredYacht (9.6m — パルピット・スタンション・ヘルムホイール・マスト・リギング)。"""
    root = new_root("MooredYacht")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [
        mats["steel_white"],
        mats["navy_hull"],
        mats["dark_glass"],
        mats["wood_teak"],
        mats["aluminum"],
        mats["sail_cream"],
    ]

    stations = [
        (-4.80, 0.04, 0.15, 1.18),
        (-3.60, 0.72, 0.04, 1.10),
        (-1.80, 1.32, 0.00, 1.00),
        (0.50, 1.46, 0.00, 0.94),
        (2.80, 1.34, 0.04, 0.92),
        (4.80, 1.06, 0.22, 0.94),
    ]
    rings = []
    for sy, hw, z_bot, z_top in stations:
        z_mid = z_bot + (z_top - z_bot) * 0.42
        pts = [
            Vector((0.0, sy, z_bot)),
            Vector((hw * 0.76, sy, z_bot + 0.16)),
            Vector((hw, sy, z_mid)),
            Vector((hw * 0.98, sy, z_top)),
            Vector((0.0, sy, z_top + 0.08)),
            Vector((-hw * 0.98, sy, z_top)),
            Vector((-hw, sy, z_mid)),
            Vector((-hw * 0.76, sy, z_bot + 0.16)),
        ]
        rings.append([bm.verts.new(p) for p in pts])
    for i in range(len(rings) - 1):
        for j in range(8):
            nj = (j + 1) % 8
            f = bm.faces.new((rings[i][j], rings[i][nj], rings[i + 1][nj], rings[i + 1][j]))
            f.smooth = True
            f.material_index = 3 if j in (3, 4) else (1 if j in (0, 7) else 0)
    bm.faces.new(list(reversed(rings[-1]))).material_index = 0

    add_box(bm, uv, Vector((0.0, -0.55, 1.28)), Vector((1.95, 3.80, 0.56)), mat_idx=0)
    add_box(bm, uv, Vector((0.0, -0.60, 1.32)), Vector((2.00, 2.75, 0.22)), mat_idx=2)
    # ヘルムペデスタル & ホイール
    add_cyl_z(bm, uv, Vector((0.0, 3.35, 1.32)), 0.11, 0.09, 0.85, segments=10, mat_idx=4)
    for k in range(12):
        a0, a1 = (2.0 * math.pi * k) / 12, (2.0 * math.pi * (k + 1)) / 12
        add_cyl_between(
            bm,
            uv,
            Vector((math.cos(a0) * 0.36, 3.45, 1.56 + math.sin(a0) * 0.36)),
            Vector((math.cos(a1) * 0.36, 3.45, 1.56 + math.sin(a1) * 0.36)),
            0.018,
            0.018,
            segments=6,
            mat_idx=4,
        )
    # スタンションレール
    for sx in (-1.0, 1.0):
        st_pts = [
            Vector((sx * 0.45, -4.1, 1.58)),
            Vector((sx * 1.18, -2.0, 1.48)),
            Vector((sx * 1.38, 0.5, 1.42)),
            Vector((sx * 1.25, 3.0, 1.40)),
            Vector((sx * 0.98, 4.6, 1.42)),
        ]
        for pt in st_pts:
            add_cyl_z(
                bm, uv, pt - Vector((0.0, 0.0, 0.25)), 0.016, 0.016, 0.52, segments=6, mat_idx=4
            )
        for k in range(len(st_pts) - 1):
            add_cyl_between(bm, uv, st_pts[k], st_pts[k + 1], 0.012, 0.012, segments=6, mat_idx=4)
    # マスト・スプレッダー・ブーム・ファーリングセール・ステー
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, -0.95, 1.50)),
        Vector((0.0, -0.95, 11.85)),
        0.088,
        0.055,
        segments=12,
        mat_idx=4,
    )
    add_cyl_between(
        bm, uv, Vector((-1.25, -0.95, 6.8)), Vector((1.25, -0.95, 6.8)), 0.028, 0.028, mat_idx=4
    )
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, -0.95, 2.45)),
        Vector((0.0, 2.95, 2.45)),
        0.065,
        0.058,
        segments=10,
        mat_idx=4,
    )
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, -0.82, 2.68)),
        Vector((0.0, 2.85, 2.64)),
        0.17,
        0.14,
        segments=10,
        mat_idx=5,
    )
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, -4.65, 1.15)),
        Vector((0.0, -0.95, 11.6)),
        0.016,
        0.016,
        segments=6,
        mat_idx=4,
    )
    add_cyl_between(
        bm,
        uv,
        Vector((0.0, 4.72, 1.00)),
        Vector((0.0, -0.95, 11.6)),
        0.014,
        0.014,
        segments=6,
        mat_idx=4,
    )
    for sx in (-1.38, 1.38):
        add_cyl_between(
            bm,
            uv,
            Vector((sx, -0.60, 0.96)),
            Vector((0.0, -0.95, 11.2)),
            0.014,
            0.014,
            segments=6,
            mat_idx=4,
        )
    link_mesh(bm, "MooredYacht_Mesh", m_list, root, auto_smooth_deg=44.0)
    return root


def build_ryuren_bell_pavilion(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """9. RyurenBellPavilion — 垂木/組物付き杉造り鐘楼 & 南京錠柵。"""
    root = new_root("RyurenBellPavilion")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [
        mats["cedar"],
        mats["kawara_roof"],
        mats["granite"],
        mats["bronze"],
        mats["gold"],
        mats["dark_frame"],
        mats["vermilion"],
    ]

    add_box(bm, uv, Vector((0.0, 0.0, 0.16)), Vector((4.6, 4.6, 0.32)), mat_idx=2)
    add_box(bm, uv, Vector((0.0, -2.55, 0.08)), Vector((2.0, 0.60, 0.16)), mat_idx=2)
    for sx in (-1.65, 1.65):
        for sy in (-1.65, 1.65):
            add_cyl_z(bm, uv, Vector((sx, sy, 1.85)), 0.155, 0.135, 3.10, segments=14, mat_idx=0)
        add_box(bm, uv, Vector((sx, 0.0, 3.25)), Vector((0.20, 3.70, 0.22)), mat_idx=0)
    for sy in (-1.65, 1.65):
        add_box(bm, uv, Vector((0.0, sy, 3.25)), Vector((3.70, 0.20, 0.22)), mat_idx=0)
    add_box(bm, uv, Vector((0.0, 0.0, 3.18)), Vector((3.50, 0.22, 0.24)), mat_idx=0)
    add_detailed_hip_roof(
        bm,
        uv,
        (0.0, 0.0),
        3.45,
        5.9,
        5.9,
        1.88,
        ridge_ratio=0.06,
        curve_lift=0.34,
        mat_top=1,
        mat_under=0,
        mat_ridge=4,
        mat_rafter=0,
        segs_x=8,
        segs_y=8,
    )
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 2.75)), 0.036, 0.036, 0.72, segments=8, mat_idx=5)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 2.02)), 0.44, 0.24, 0.76, segments=22, mat_idx=3)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 1.64)), 0.46, 0.44, 0.08, segments=22, mat_idx=4)
    # 南京錠柵 (金 & 朱のカラフル錠前)
    add_box(bm, uv, Vector((0.0, 2.08, 1.15)), Vector((3.6, 0.06, 0.06)), mat_idx=5)
    add_box(bm, uv, Vector((0.0, 2.08, 0.75)), Vector((3.6, 0.06, 0.06)), mat_idx=5)
    for ix, lx in enumerate([-1.5, -0.75, 0.0, 0.75, 1.5]):
        add_box(bm, uv, Vector((lx, 2.08, 0.74)), Vector((0.06, 0.06, 0.88)), mat_idx=5)
        for jx, dx in enumerate((-0.18, 0.0, 0.18)):
            add_box(
                bm,
                uv,
                Vector((lx + dx, 2.03, 1.04)),
                Vector((0.08, 0.04, 0.11)),
                mat_idx=4 if (ix + jx) % 2 == 0 else 6,
            )
    link_mesh(bm, "RyurenBellPavilion_Mesh", m_list, root, auto_smooth_deg=42.0)
    return root


def build_benten_bridge_lamp(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """10. BentenBridgeLamp — 鋳鉄装飾台座・双グローブ灯。"""
    root = new_root("BentenBridgeLamp")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["dark_frame"], mats["warm_globe"], mats["bronze"]]
    add_cyl_z(
        bm, uv, Vector((0.0, 0.0, 0.16)), 0.28, 0.24, 0.32, segments=8, mat_idx=0, smooth=False
    )
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 0.68)), 0.20, 0.14, 0.78, segments=10, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 2.52)), 0.092, 0.064, 3.05, segments=14, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 4.18)), 0.11, 0.05, 0.28, segments=12, mat_idx=2)
    for sx in (-1.0, 1.0):
        pts = [
            Vector((0.0, 0.0, 3.75)),
            Vector((sx * 0.32, 0.0, 3.96)),
            Vector((sx * 0.64, 0.0, 4.12)),
            Vector((sx * 0.72, 0.0, 4.26)),
        ]
        for i in range(len(pts) - 1):
            add_cyl_between(bm, uv, pts[i], pts[i + 1], 0.036, 0.030, segments=8, mat_idx=0)
        res_g = bmesh.ops.create_uvsphere(
            bm,
            u_segments=16,
            v_segments=10,
            radius=0.21,
            matrix=Matrix.Translation(Vector((sx * 0.72, 0.0, 4.46))),
        )
        for vert in res_g["verts"]:
            for f in vert.link_faces:
                f.material_index = 1
                f.smooth = True
        add_cyl_z(bm, uv, Vector((sx * 0.72, 0.0, 4.66)), 0.24, 0.08, 0.16, segments=14, mat_idx=2)
    link_mesh(bm, "BentenBridgeLamp_Mesh", m_list, root, auto_smooth_deg=44.0)
    return root


def build_shrine_stone_lantern(mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """11. ShrineStoneLantern — 六角花崗岩灯籠・苔目地・暖色灯芯。"""
    root = new_root("ShrineStoneLantern")
    bm = bmesh.new()
    uv = bm.loops.layers.uv.verify()
    m_list = [mats["granite"], mats["warm_globe"]]
    add_cyl_z(
        bm, uv, Vector((0.0, 0.0, 0.14)), 0.44, 0.36, 0.28, segments=6, mat_idx=0, smooth=False
    )
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 0.68)), 0.14, 0.125, 0.86, segments=10, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 0.68)), 0.165, 0.165, 0.09, segments=10, mat_idx=0)
    add_cyl_z(
        bm, uv, Vector((0.0, 0.0, 1.24)), 0.18, 0.34, 0.28, segments=6, mat_idx=0, smooth=False
    )
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 1.56)), 0.16, 0.16, 0.34, segments=6, mat_idx=1)
    for i in range(6):
        ang = (2.0 * math.pi * i) / 6.0
        add_cyl_z(
            bm,
            uv,
            Vector((math.cos(ang) * 0.23, math.sin(ang) * 0.23, 1.56)),
            0.036,
            0.036,
            0.38,
            segments=6,
            mat_idx=0,
        )
    add_cyl_z(
        bm, uv, Vector((0.0, 0.0, 1.88)), 0.56, 0.22, 0.32, segments=6, mat_idx=0, smooth=False
    )
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 2.12)), 0.13, 0.07, 0.18, segments=10, mat_idx=0)
    add_cyl_z(bm, uv, Vector((0.0, 0.0, 2.26)), 0.09, 0.02, 0.14, segments=10, mat_idx=0)
    link_mesh(bm, "ShrineStoneLantern_Mesh", m_list, root, auto_smooth_deg=35.0)
    return root


# ==============================================================================
# メインビルド & 360度レビュー
# ==============================================================================


def build_all_landmarks(output_glb: Path) -> int:
    clean_scene()

    with tempfile.TemporaryDirectory(prefix="enoshima_lm_p3_") as tmp_dir:
        td = Path(tmp_dir)
        triplets = _generate_pbr_triplets(td)
        signs = _generate_signage_and_ceiling(td)

        mats = {
            "bronze": make_pbr_triplet_mat(
                "Lm_BronzePatina", *triplets["bronze_patina"], metallic=0.62, normal_strength=0.9
            ),
            "bronze_dark": make_pbr_mat(
                "Lm_BronzeDark", (0.14, 0.25, 0.21, 1.0), metallic=0.66, roughness=0.46
            ),
            "vermilion": make_pbr_triplet_mat(
                "Lm_VermilionLacquer",
                *triplets["vermilion_lacquer"],
                coat_weight=0.52,
                coat_roughness=0.08,
                normal_strength=0.7,
            ),
            "plaster": make_pbr_triplet_mat(
                "Lm_ShikkuiPlaster", *triplets["shikkui_plaster"], normal_strength=0.65
            ),
            "kawara_roof": make_pbr_triplet_mat(
                "Lm_KawaraRoof", *triplets["kawara_roof"], metallic=0.14, normal_strength=1.25
            ),
            "verdigris_roof": make_pbr_triplet_mat(
                "Lm_VerdigrisCopperRoof",
                *triplets["verdigris_roof"],
                metallic=0.28,
                normal_strength=1.15,
            ),
            "granite": make_pbr_triplet_mat(
                "Lm_GraniteMoss", *triplets["granite_moss"], normal_strength=1.15
            ),
            "cedar": make_pbr_triplet_mat(
                "Lm_AgedCedar", *triplets["aged_cedar"], normal_strength=1.0
            ),
            "concrete": make_pbr_triplet_mat(
                "Lm_WeatheredConcrete", *triplets["weathered_concrete"], normal_strength=0.85
            ),
            "steel_white": make_pbr_triplet_mat(
                "Lm_BrushedSteelWhite",
                *triplets["brushed_steel_white"],
                metallic=0.22,
                normal_strength=0.55,
            ),
            "slate_dark": make_pbr_mat(
                "Lm_SlateDark", (0.10, 0.11, 0.12, 1.0), roughness=0.54, metallic=0.16
            ),
            "dark_stone": make_pbr_mat("Lm_DarkStone", (0.22, 0.23, 0.24, 1.0), roughness=0.84),
            "gold": make_pbr_mat(
                "Lm_GoldTrim", (0.86, 0.68, 0.22, 1.0), metallic=0.90, roughness=0.24
            ),
            "wood_teak": make_pbr_mat("Lm_WoodTeak", (0.48, 0.31, 0.18, 1.0), roughness=0.64),
            "hemp_rope": make_pbr_mat("Lm_HempRope", (0.72, 0.62, 0.42, 1.0), roughness=0.94),
            "dark_frame": make_pbr_mat(
                "Lm_DarkFrame", (0.16, 0.19, 0.22, 1.0), metallic=0.58, roughness=0.44
            ),
            "aluminum": make_pbr_mat(
                "Lm_Aluminum", (0.82, 0.84, 0.86, 1.0), metallic=0.90, roughness=0.22
            ),
            "navy_hull": make_pbr_mat(
                "Lm_NavyHull", (0.09, 0.18, 0.32, 1.0), roughness=0.24, coat_weight=0.72
            ),
            "sail_cream": make_pbr_mat("Lm_SailCream", (0.92, 0.90, 0.84, 1.0), roughness=0.72),
            "dark_glass": make_pbr_mat(
                "Lm_DarkConcourseGlass",
                (0.09, 0.13, 0.16, 1.0),
                metallic=0.28,
                roughness=0.12,
                ior=1.52,
            ),
            "seacandle_glass": make_pbr_mat(
                "Lm_SeaCandleGlass",
                (0.34, 0.56, 0.68, 1.0),
                metallic=0.35,
                roughness=0.08,
                alpha=0.34,
                ior=1.52,
            ),
            "warm_interior": make_pbr_mat(
                "Lm_WarmInterior",
                (1.0, 0.88, 0.64, 1.0),
                roughness=0.28,
                emission_color=(1.0, 0.78, 0.42, 1.0),
                emission_strength=2.2,
            ),
            "warm_globe": make_pbr_mat(
                "Lm_WarmGlobe",
                (1.0, 0.92, 0.74, 1.0),
                roughness=0.20,
                emission_color=(1.0, 0.86, 0.52, 1.0),
                emission_strength=4.5,
            ),
            "beacon": make_pbr_mat(
                "Lm_SeaCandleBeacon",
                (1.0, 0.96, 0.86, 1.0),
                roughness=0.12,
                emission_color=(1.0, 0.90, 0.62, 1.0),
                emission_strength=9.0,
            ),
            "plaque_bronze": make_textured_mat(
                "Lm_PlaqueBronze", signs["plaque_bronze"], roughness=0.34, metallic=0.58
            ),
            "plaque_hetsumiya": make_textured_mat(
                "Lm_PlaqueHetsumiya", signs["plaque_hetsumiya"], roughness=0.32, metallic=0.35
            ),
            "sign_katase": make_textured_mat(
                "Lm_SignKatase", signs["sign_katase"], roughness=0.32, emission_strength=0.45
            ),
            "coffered_ceiling": make_textured_mat(
                "Lm_CofferedCeiling", signs["coffered_ceiling"], roughness=0.72, extension="REPEAT"
            ),
        }

        build_torii("BronzeTorii", mats, is_bronze=True)
        build_torii("VermilionTorii", mats, is_bronze=False)
        build_zuishinmon_gate(mats)
        build_enoshima_shrine_hall(mats)
        build_sea_candle_tower(mats)
        build_katase_dragon_station(mats)
        build_yacht_harbor_lighthouse(mats)
        build_moored_yacht(mats)
        build_ryuren_bell_pavilion(mats)
        build_benten_bridge_lamp(mats)
        build_shrine_stone_lantern(mats)

        return export_glb(output_glb, draco=True, draco_level=6)


def inspect_glb(glb_path: Path) -> dict[str, object]:
    data = glb_path.read_bytes()
    jlen = struct.unpack("<I", data[12:16])[0]
    g = json.loads(data[20 : 20 + jlen].decode("utf-8"))
    nodes = [n.get("name", "") for n in g.get("nodes", [])]
    return {
        "file_kb": round(glb_path.stat().st_size / 1024.0, 1),
        "packed_images": len(g.get("images", [])),
        "nodes": nodes,
    }


def render_360_review(glb_path: Path, review_dir: Path) -> list[Path]:
    clean_scene()
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    layout = {
        "BronzeTorii": (-24.0, 0.0, 0.0),
        "VermilionTorii": (-14.0, 0.0, 0.0),
        "ZuishinmonGate": (0.0, 0.0, 0.0),
        "EnoshimaShrineHall": (16.0, 0.0, 0.0),
        "KataseDragonStation": (40.0, 0.0, 0.0),
        "RyurenBellPavilion": (-24.0, -14.0, 0.0),
        "BentenBridgeLamp": (-16.0, -14.0, 0.0),
        "ShrineStoneLantern": (-11.0, -14.0, 0.0),
        "MooredYacht": (-3.0, -14.0, 0.0),
        "YachtHarborLighthouse": (10.0, -14.0, 0.0),
        "SeaCandleTower": (76.0, -12.0, 0.0),
    }
    for name, pos in layout.items():
        obj = bpy.data.objects.get(name)
        if obj is not None:
            obj.location = Vector(pos)

    bpy.ops.mesh.primitive_plane_add(size=180.0, location=(18.0, -10.0, 0.0))
    ground = bpy.context.active_object
    ground.data.materials.append(
        make_pbr_mat("ReviewGround", (0.28, 0.30, 0.32, 1.0), roughness=0.92)
    )

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.2
    sun_data.color = (1.0, 0.88, 0.74)
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sun_obj.rotation_euler = (math.radians(56), math.radians(10), math.radians(140))
    bpy.context.scene.collection.objects.link(sun_obj)

    fill_data = bpy.data.lights.new("Fill", type="AREA")
    fill_data.energy = 2600.0
    fill_data.size = 42.0
    fill_obj = bpy.data.objects.new("Fill", fill_data)
    fill_obj.location = (10.0, -52.0, 26.0)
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
    cam_data.clip_end = 500.0
    cam_obj = bpy.data.objects.new("ReviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    angles = [
        ("overview_front", (22.0, -110.0, 32.0), (22.0, -6.0, 12.0), 28.0),
        ("overview_back", (22.0, 92.0, 32.0), (22.0, -6.0, 12.0), 28.0),
        ("closeup_toriis", (-19.0, -14.5, 4.0), (-19.0, 0.0, 3.8), 38.0),
        ("closeup_zuishinmon", (0.0, -16.5, 3.4), (0.0, 0.0, 4.6), 36.0),
        ("closeup_shrine", (16.0, -19.5, 5.2), (16.0, 0.0, 4.2), 36.0),
        ("closeup_katase", (40.0, -28.0, 6.2), (40.0, 0.0, 5.2), 34.0),
        ("closeup_seacandle", (76.0, -124.0, 28.0), (76.0, -12.0, 31.0), 28.0),
        ("closeup_harbor_props", (-6.0, -34.0, 6.0), (-7.0, -14.0, 4.5), 34.0),
    ]

    review_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    for label, pos, tgt, lens in angles:
        cam_data.lens = lens
        cam_obj.location = Vector(pos)
        cam_obj.rotation_euler = (Vector(tgt) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
        out = review_dir / f"lm_p3_{label}.png"
        scene.render.filepath = str(out)
        bpy.ops.render.render(write_still=True)
        paths.append(out)
    return paths


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Generate photoreal Enoshima Island 11 landmarks GLB (Phase 3)."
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
    output_glb = repo_root / "apps" / "web" / "public" / "models" / "enoshima_island_landmarks.glb"
    size_bytes = build_all_landmarks(output_glb)
    info = inspect_glb(output_glb)
    print(f"Exported {output_glb.name}: {size_bytes / 1024:.1f} KB")
    print(json.dumps(info, ensure_ascii=False))

    if args.render_review:
        review_dir = (
            Path(args.review_dir)
            if args.review_dir
            else (repo_root / ".cache" / "blender_review_enoshima_landmarks_p3")
        )
        paths = render_360_review(output_glb, review_dir)
        print(f"Rendered {len(paths)} review PNGs to {review_dir}")


if __name__ == "__main__":
    main()
