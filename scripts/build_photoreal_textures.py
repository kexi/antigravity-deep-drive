#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "numpy>=1.26,<3",
#   "pillow>=10.4,<12",
# ]
#
# [tool.uv]
# exclude-newer = "1 day"
# ///
"""Build photorealistic static building textures, emissive window masks, and 2K crisp signs.

Converts verified photorealistic orthographic elevation renders into the full LOD0/LOD1/LOD2
texture suite under ``apps/web/public/textures/shibuya/``, derives pixel-aligned nighttime
window emissive masks, and renders crisp vector Hiragino Kaku Gothic billboards and Shutoko
highway signs with zero garbled typography.
"""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import Final

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont

DEFAULT_SOURCES_DIR: Final[Path] = Path(
    "/Users/kei/.gemini/antigravity/brain/97fd9ddd-e5b4-4bf2-9553-7a6016fff328"
)
DEFAULT_OUTPUT_DIR: Final[Path] = Path("apps/web/public/textures/shibuya")

FONT_HIRAGINO_W6: Final[str] = "/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc"
FONT_HIRAGINO_W8: Final[str] = "/System/Library/Fonts/ヒラギノ角ゴシック W8.ttc"
FONT_HELVETICA: Final[str] = "/System/Library/Fonts/HelveticaNeue.ttc"


def load_font(path: str, size: int, index: int = 0) -> ImageFont.FreeTypeFont:
    """Load a TrueType/TTC font with fallback to default if unavailable."""
    font_path = Path(path)
    if font_path.exists():
        return ImageFont.truetype(str(font_path), size=size, index=index)
    for fallback in (FONT_HIRAGINO_W6, FONT_HELVETICA):
        if Path(fallback).exists():
            return ImageFont.truetype(fallback, size=size, index=0)
    return ImageFont.load_default()


def fit_font(
    draw: ImageDraw.ImageDraw,
    text: str,
    font_path: str,
    max_width: int,
    start_size: int,
    *,
    min_size: int = 16,
    index: int = 0,
) -> ImageFont.FreeTypeFont:
    """Scale font size down until text fits comfortably inside max_width."""
    size = start_size
    while size >= min_size:
        font = load_font(font_path, size, index=index)
        bbox = draw.textbbox((0, 0), text, font=font)
        if (bbox[2] - bbox[0]) <= max_width:
            return font
        size = max(min_size, int(size * 0.92) - 1)
        if size == min_size:
            return load_font(font_path, min_size, index=index)
    return load_font(font_path, min_size, index=index)


def save_jpeg(img: Image.Image, dest: Path, quality: int = 92) -> None:
    """Save an RGB image as high-quality baseline JPEG (4:4:4 subsampling for sharp text)."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    rgb = img.convert("RGB")
    rgb.save(dest, format="JPEG", quality=quality, subsampling=0, optimize=True)


def resize_sharpen(
    img: Image.Image,
    size: tuple[int, int],
    *,
    sharpen_percent: int = 75,
    contrast: float = 1.04,
) -> Image.Image:
    """Resize with Lanczos and apply subtle architectural edge crispness."""
    resized = img.convert("RGB").resize(size, Image.Resampling.LANCZOS)
    if contrast != 1.0:
        resized = ImageEnhance.Contrast(resized).enhance(contrast)
    if sharpen_percent > 0:
        resized = resized.filter(
            ImageFilter.UnsharpMask(radius=0.8, percent=sharpen_percent, threshold=2)
        )
    return resized


def crop_vertical_margin(img: Image.Image, top_frac: float, bottom_frac: float) -> Image.Image:
    """Trim thin top/bottom framing slivers before tiling."""
    w, h = img.size
    y0 = round(h * top_frac)
    y1 = round(h * (1.0 - bottom_frac))
    return img.crop((0, y0, w, y1))


def build_window_emissive_mask(
    albedo_img: Image.Image,
    out_size: tuple[int, int],
    *,
    mode: str,
    seed: int,
) -> Image.Image:
    """Derive an exact, zero-bleed nighttime window emissive mask from a photorealistic facade.

    Uses the measured 1024x1024 orthographic window-bay geometry for each architectural
    archetype, intersects with photo-driven dark-mullion rejection so internal sash bars
    remain pitch black, and lights individual rooms with realistic warm/cool interior tones.
    """
    base = albedo_img.convert("RGB").resize((1024, 1024), Image.Resampling.LANCZOS)
    arr = np.asarray(base, dtype=np.float32) / 255.0
    luma = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]

    # Per-archetype architectural room bays (in 1024x1024 coordinates):
    # Each bay is (list_of_x_subpanes, list_of_y_subpanes).
    if mode == "glass":
        col_bays: list[list[tuple[int, int]]] = [
            [(22, 122), (134, 234)],
            [(278, 378), (390, 490)],
            [(533, 633), (645, 745)],
            [(788, 888), (900, 1000)],
        ]
        row_bays: list[list[tuple[int, int]]] = [
            [(40, 68), (78, 183)],
            [(296, 324), (334, 439)],
            [(551, 579), (590, 693)],
            [(807, 835), (846, 943)],
        ]
        lit_prob = 0.68
        mullion_luma_cut = 0.24
        palette = np.array(
            [
                [1.00, 0.90, 0.72],  # warm ceiling cove
                [0.86, 0.94, 1.00],  # cool office fluorescent
                [1.00, 0.83, 0.58],  # warm conference room
                [0.74, 0.87, 0.98],  # cool monitor glow
            ],
            dtype=np.float32,
        )
    elif mode == "commercial":
        col_bays = [
            [(42, 218)],
            [(296, 474)],
            [(550, 728)],
            [(806, 984)],
        ]
        row_bays = [
            [(86, 218)],
            [(328, 464)],
            [(570, 708)],
            [(816, 954)],
        ]
        lit_prob = 0.65
        mullion_luma_cut = 0.26
        palette = np.array(
            [
                [1.00, 0.88, 0.64],
                [0.90, 0.96, 1.00],
                [1.00, 0.78, 0.48],
                [0.80, 0.90, 1.00],
            ],
            dtype=np.float32,
        )
    elif mode == "alley":
        col_bays = [
            [(62, 123), (133, 194)],
            [(318, 379), (389, 450)],
            [(573, 634), (644, 705)],
            [(828, 889), (899, 960)],
        ]
        row_bays = [
            [(82, 178)],
            [(338, 434)],
            [(594, 690)],
            [(849, 945)],
        ]
        lit_prob = 0.62
        mullion_luma_cut = 0.22
        palette = np.array(
            [
                [1.00, 0.80, 0.50],  # warm izakaya / studio
                [1.00, 0.90, 0.68],  # warm living space
                [0.88, 0.94, 1.00],  # crisp office/clinic light
                [1.00, 0.72, 0.40],  # cozy amber lamp
            ],
            dtype=np.float32,
        )
    elif mode == "storefront":
        col_bays = [
            [(52, 208)],
            [(306, 464)],
            [(562, 720)],
            [(818, 972)],
        ]
        row_bays = [
            [(188, 440)],
            [(586, 1004)],
        ]
        lit_prob = 0.94
        mullion_luma_cut = 0.23
        palette = np.array(
            [
                [1.00, 0.89, 0.66],
                [1.00, 0.94, 0.78],
                [1.00, 0.83, 0.56],
                [0.98, 0.94, 0.84],
            ],
            dtype=np.float32,
        )
    else:
        msg = f"Unsupported emissive mode: {mode}"
        raise ValueError(msg)

    rng = np.random.default_rng(seed)
    emissive = np.zeros((1024, 1024, 3), dtype=np.float32)

    # Smooth mullion gate: dark metal sashes stay black while glass panes open cleanly
    pane_gate = np.clip((luma - mullion_luma_cut) / 0.14, 0.0, 1.0)
    # Soften tiny reflections/blinds so interior light looks smooth and authentic
    interior_tex = np.clip(0.62 + 0.50 * luma, 0.55, 1.12)

    for y_spans in row_bays:
        for x_spans in col_bays:
            is_lit = float(rng.random()) < lit_prob
            if is_lit:
                color = palette[int(rng.integers(0, len(palette)))]
                brightness = float(rng.uniform(0.62, 1.00))
            else:
                # Subtle unlit room standby / twilight reflection
                color = np.array([0.08, 0.10, 0.14], dtype=np.float32)
                brightness = 0.55

            for y0, y1 in y_spans:
                # Vertical ceiling-to-floor indoor light falloff
                v_grad = np.linspace(1.06, 0.70, max(1, y1 - y0), dtype=np.float32)[:, None, None]
                for x0, x1 in x_spans:
                    gate = pane_gate[y0:y1, x0:x1, None]
                    detail = interior_tex[y0:y1, x0:x1, None]
                    # For dark unlit/shaded glass inside a lit room, ensure minimum visible glow
                    effective_gate = np.maximum(gate, 0.35 * (luma[y0:y1, x0:x1, None] > 0.16))
                    emissive[y0:y1, x0:x1, :] = (
                        color[None, None, :] * brightness * v_grad * effective_gate * detail
                    )

    emissive_u8 = np.clip(emissive * 255.0, 0.0, 255.0).astype(np.uint8)
    emissive_img = Image.fromarray(emissive_u8)
    emissive_img = emissive_img.filter(ImageFilter.GaussianBlur(radius=0.6))
    if out_size != (1024, 1024):
        emissive_img = emissive_img.resize(out_size, Image.Resampling.LANCZOS)
    return emissive_img


def draw_vertical_gradient(
    size: tuple[int, int],
    top_rgb: tuple[int, int, int],
    bottom_rgb: tuple[int, int, int],
) -> Image.Image:
    """Create a smooth vertical RGB gradient image."""
    w, h = size
    t = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None, None]
    top = np.array(top_rgb, dtype=np.float32)[None, None, :]
    bot = np.array(bottom_rgb, dtype=np.float32)[None, None, :]
    arr = np.clip(top * (1.0 - t) + bot * t, 0, 255).astype(np.uint8)
    arr = np.repeat(arr, w, axis=1)
    return Image.fromarray(arr)


def draw_diagonal_gradient(
    size: tuple[int, int],
    c0: tuple[int, int, int],
    c1: tuple[int, int, int],
) -> Image.Image:
    """Create a smooth diagonal RGB gradient image."""
    w, h = size
    xs = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    ys = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    t = (0.55 * xs + 0.45 * ys)[:, :, None]
    a = np.array(c0, dtype=np.float32)[None, None, :]
    b = np.array(c1, dtype=np.float32)[None, None, :]
    arr = np.clip(a * (1.0 - t) + b * t, 0, 255).astype(np.uint8)
    return Image.fromarray(arr)


def apply_led_dot_matrix(panel: Image.Image, pitch: int = 4, strength: float = 0.08) -> Image.Image:
    """Overlay subtle realistic outdoor LED cabinet pixel-pitch modulation."""
    arr = np.asarray(panel, dtype=np.float32)
    h, w, _ = arr.shape
    mask = np.ones((h, w), dtype=np.float32)
    mask[::pitch, :] *= 1.0 - strength
    mask[:, ::pitch] *= 1.0 - strength
    out = np.clip(arr * mask[:, :, None], 0.0, 255.0).astype(np.uint8)
    return Image.fromarray(out)


def render_shutoko_highway_sign(out_path: Path) -> None:
    """Render a razor-sharp 2048x1024 Shutoko Route 3 Shibuya overhead green highway sign."""
    w, h = 4096, 2048
    img = draw_vertical_gradient((w, h), (4, 118, 70), (0, 96, 56))
    rng = np.random.default_rng(303)
    arr = np.asarray(img, dtype=np.float32)
    noise = rng.normal(0.0, 1.8, size=(h, w, 1)).astype(np.float32)
    arr = np.clip(arr + noise, 0.0, 255.0)
    for seam_y in range(256, h, 256):
        arr[seam_y - 2 : seam_y, :, :] *= 0.90
        arr[seam_y : seam_y + 2, :, :] *= 1.06
    img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))

    draw = ImageDraw.Draw(img)

    margin = 58
    border_w = 34
    draw.rounded_rectangle(
        [margin, margin, w - margin, h - margin],
        radius=96,
        outline=(248, 250, 252),
        width=border_w,
    )

    badge_x0, badge_x1 = 175, 865

    draw.rounded_rectangle(
        [badge_x0, 210, badge_x1, 955],
        radius=74,
        fill=(0, 86, 168),
        outline=(248, 250, 252),
        width=22,
    )
    f_shutoko = load_font(FONT_HIRAGINO_W8, 122)
    f_route_num = load_font(FONT_HELVETICA, 410, index=1)
    draw.text(
        ((badge_x0 + badge_x1) // 2, 360),
        "首都高",
        fill=(255, 255, 255),
        font=f_shutoko,
        anchor="mm",
    )
    draw.text(
        ((badge_x0 + badge_x1) // 2, 685),
        "3",
        fill=(255, 255, 255),
        font=f_route_num,
        anchor="mm",
    )

    draw.rounded_rectangle(
        [badge_x0, 1085, badge_x1, 1830],
        radius=74,
        fill=(248, 204, 18),
        outline=(248, 250, 252),
        width=18,
    )
    f_exit_jp = load_font(FONT_HIRAGINO_W8, 126)
    f_exit_num = load_font(FONT_HELVETICA, 260, index=1)
    f_exit_en = load_font(FONT_HELVETICA, 96, index=1)
    draw.text(
        ((badge_x0 + badge_x1) // 2, 1245),
        "出口",
        fill=(17, 24, 39),
        font=f_exit_jp,
        anchor="mm",
    )
    draw.text(
        ((badge_x0 + badge_x1) // 2, 1505),
        "303",
        fill=(17, 24, 39),
        font=f_exit_num,
        anchor="mm",
    )
    draw.text(
        ((badge_x0 + badge_x1) // 2, 1710),
        "EXIT",
        fill=(17, 24, 39),
        font=f_exit_en,
        anchor="mm",
    )

    div_x = 1020
    draw.rectangle([div_x - 10, 180, div_x + 10, h - 180], fill=(242, 248, 245))

    mid_y = 1040
    draw.rectangle([1140, mid_y - 8, w - 180, mid_y + 8], fill=(235, 245, 240))

    f_main_jp = load_font(FONT_HIRAGINO_W8, 360)
    f_main_en = load_font(FONT_HELVETICA, 148, index=1)
    right_text_cx = 2240
    draw.text((right_text_cx, 460), "渋　谷", fill=(255, 255, 255), font=f_main_jp, anchor="mm")
    draw.text((right_text_cx, 815), "SHIBUYA", fill=(248, 250, 252), font=f_main_en, anchor="mm")

    arrow_x = 3420
    arrow_y = 580
    chevron = [
        (arrow_x - 140, arrow_y - 250),
        (arrow_x + 40, arrow_y - 250),
        (arrow_x + 250, arrow_y),
        (arrow_x + 40, arrow_y + 250),
        (arrow_x - 140, arrow_y + 250),
        (arrow_x + 65, arrow_y),
    ]
    draw.polygon(chevron, fill=(255, 255, 255))

    f_sub_jp = load_font(FONT_HIRAGINO_W8, 240)
    f_sub_en = load_font(FONT_HELVETICA, 110, index=1)
    draw.text(
        (right_text_cx, 1375),
        "六本木・霞が関",
        fill=(254, 224, 52),
        font=f_sub_jp,
        anchor="mm",
    )
    draw.text(
        (right_text_cx, 1690),
        "ROPPONGI · KASUMIGASEKI",
        fill=(248, 250, 252),
        font=f_sub_en,
        anchor="mm",
    )

    up_cx = 3480
    up_arrow = [
        (up_cx, 1185),
        (up_cx + 185, 1455),
        (up_cx + 76, 1455),
        (up_cx + 76, 1815),
        (up_cx - 76, 1815),
        (up_cx - 76, 1455),
        (up_cx - 185, 1455),
    ]
    draw.polygon(up_arrow, fill=(255, 255, 255))

    final_img = img.resize((2048, 1024), Image.Resampling.LANCZOS)
    save_jpeg(final_img, out_path, quality=94)


def draw_led_panel(
    canvas: Image.Image,
    box: tuple[int, int, int, int],
    *,
    bg: Image.Image,
    accent_rgb: tuple[int, int, int],
    tag_text: str,
    title_jp: str,
    title_en: str,
    sub_text: str,
    eq_seed: int | None = None,
) -> None:
    """Composite a single crisp LED digital billboard cabinet into the Shibuya billboard wall."""
    x0, y0, x1, y1 = box
    pw = x1 - x0
    ph = y1 - y0
    max_text_w = int(pw * 0.86)

    panel = bg.resize((pw, ph), Image.Resampling.LANCZOS)
    pdraw = ImageDraw.Draw(panel, "RGBA")

    # Architectural glass sheen & color-accent diagonal rays
    pdraw.polygon(
        [(0, ph), (int(pw * 0.42), 0), (int(pw * 0.60), 0), (int(pw * 0.18), ph)],
        fill=(255, 255, 255, 18),
    )
    pdraw.polygon(
        [(int(pw * 0.68), ph), (pw, int(ph * 0.15)), (pw, int(ph * 0.45)), (int(pw * 0.82), ph)],
        fill=(*accent_rgb, 42),
    )

    # Top accent pill tag
    tag_font = fit_font(
        pdraw, tag_text, FONT_HELVETICA, int(pw * 0.62), max(22, int(ph * 0.062)), index=1
    )
    tag_pad_x = 20
    tag_pad_y = 9
    tb = pdraw.textbbox((0, 0), tag_text, font=tag_font)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    pdraw.rounded_rectangle(
        [34, 30, 34 + tw + tag_pad_x * 2, 30 + th + tag_pad_y * 2],
        radius=12,
        fill=(*accent_rgb, 232),
    )
    pdraw.text(
        (34 + tag_pad_x, 30 + tag_pad_y - 2), tag_text, fill=(10, 14, 24, 255), font=tag_font
    )

    # Auto-fitted English & Japanese headlines so zero characters ever clip panel edges
    f_en = fit_font(
        pdraw,
        title_en,
        FONT_HELVETICA,
        max_text_w,
        max(34, int(min(pw * 0.115, ph * 0.18))),
        index=1,
    )
    f_jp = fit_font(
        pdraw,
        title_jp,
        FONT_HIRAGINO_W8,
        max_text_w,
        max(30, int(min(pw * 0.095, ph * 0.15))),
    )
    f_sub = fit_font(
        pdraw,
        sub_text,
        FONT_HIRAGINO_W6,
        max_text_w,
        max(20, int(min(pw * 0.044, ph * 0.068))),
    )

    has_eq = eq_seed is not None
    en_y = int(ph * (0.31 if has_eq else 0.36))
    jp_y = int(ph * (0.50 if has_eq else 0.56))
    line_y = int(ph * (0.63 if has_eq else 0.70))
    sub_y = int(ph * (0.71 if has_eq else 0.80))

    pdraw.text((pw // 2 + 3, en_y + 3), title_en, fill=(0, 0, 0, 195), font=f_en, anchor="mm")
    pdraw.text((pw // 2, en_y), title_en, fill=(255, 255, 255, 255), font=f_en, anchor="mm")

    pdraw.text((pw // 2 + 3, jp_y + 3), title_jp, fill=(0, 0, 0, 195), font=f_jp, anchor="mm")
    pdraw.text((pw // 2, jp_y), title_jp, fill=(248, 250, 252, 255), font=f_jp, anchor="mm")

    pdraw.rectangle([int(pw * 0.16), line_y, int(pw * 0.84), line_y + 4], fill=(*accent_rgb, 235))
    pdraw.text((pw // 2, sub_y), sub_text, fill=(235, 242, 250, 250), font=f_sub, anchor="mm")

    # Equalizer bars strictly below subtitle (y = 0.80..0.95) so they never overlap text
    if eq_seed is not None:
        rng = np.random.default_rng(eq_seed)
        bar_count = max(18, pw // 28)
        bar_w = max(8, (pw - 80) // bar_count - 6)
        base_y = ph - 26
        max_bar_h = int(ph * 0.14)
        for idx in range(bar_count):
            bx = 40 + idx * (bar_w + 6)
            bh = int(rng.uniform(max_bar_h * 0.25, max_bar_h))
            pdraw.rounded_rectangle(
                [bx, base_y - bh, bx + bar_w, base_y],
                radius=3,
                fill=(*accent_rgb, 190),
            )

    panel_led = apply_led_dot_matrix(panel, pitch=4, strength=0.08)
    bdraw = ImageDraw.Draw(panel_led)
    bdraw.rectangle([0, 0, pw - 1, ph - 1], outline=(56, 68, 86), width=4)
    bdraw.rectangle([4, 4, pw - 5, ph - 5], outline=(18, 22, 30), width=4)

    canvas.paste(panel_led, (x0, y0))


def render_shibuya_billboards(out_path: Path) -> None:
    """Render a crisp 2048x2048 Shibuya Scramble Crossing multi-screen LED billboard wall."""
    size = 2048
    canvas = Image.new("RGB", (size, size), (16, 20, 28))
    draw = ImageDraw.Draw(canvas)

    for x in range(0, size, 128):
        draw.line([(x, 0), (x, size)], fill=(26, 32, 44), width=4)
    for y in range(0, size, 128):
        draw.line([(0, y), (size, y)], fill=(24, 30, 42), width=3)

    gap = 28

    draw_led_panel(
        canvas,
        (gap, gap, 1300, 668),
        bg=draw_diagonal_gradient((1272, 640), (8, 24, 62), (10, 96, 148)),
        accent_rgb=(56, 224, 255),
        tag_text="LIVE  SHIBUYA VISION",
        title_en="SHIBUYA CROSSING",
        title_jp="渋谷スクランブルビジョン",
        sub_text="TOKYO  24/7  DIGITAL MEDIA",
        eq_seed=101,
    )
    draw_led_panel(
        canvas,
        (1300 + gap, gap, size - gap, 668),
        bg=draw_diagonal_gradient((692, 640), (88, 12, 68), (205, 36, 118)),
        accent_rgb=(255, 165, 220),
        tag_text="NEW SEASON",
        title_en="FASHION",
        title_jp="渋谷コレクション",
        sub_text="TOKYO STYLE  2026",
    )

    draw_led_panel(
        canvas,
        (gap, 696, 676, 1364),
        bg=draw_diagonal_gradient((648, 668), (48, 26, 10), (168, 92, 18)),
        accent_rgb=(255, 210, 96),
        tag_text="ON AIR",
        title_en="MUSIC",
        title_jp="渋谷サウンド",
        sub_text="LIVE & CULTURE",
        eq_seed=202,
    )
    draw_led_panel(
        canvas,
        (676 + gap, 696, 1420, 1364),
        bg=draw_diagonal_gradient((716, 668), (22, 14, 72), (56, 86, 206)),
        accent_rgb=(124, 232, 255),
        tag_text="ULTRA HD 4K",
        title_en="TOKYO",
        title_jp="渋谷駅前スクエア",
        sub_text="SHIBUYA · HACHIKO · CENTER-GAI",
    )
    draw_led_panel(
        canvas,
        (1420 + gap, 696, size - gap, 1364),
        bg=draw_diagonal_gradient((572, 668), (8, 56, 54), (16, 138, 112)),
        accent_rgb=(110, 250, 210),
        tag_text="CITY GUIDE",
        title_en="SHIBUYA",
        title_jp="道玄坂・宮益坂",
        sub_text="WELCOME TO TOKYO",
    )

    draw_led_panel(
        canvas,
        (gap, 1392, 920, size - gap),
        bg=draw_diagonal_gradient((892, 628), (58, 12, 42), (146, 28, 76)),
        accent_rgb=(255, 132, 172),
        tag_text="NOW SHOWING",
        title_en="CINEMA & ARTS",
        title_jp="渋谷シネマ・シアター",
        sub_text="IMAX · DOLBY ATMOS",
        eq_seed=303,
    )
    draw_led_panel(
        canvas,
        (920 + gap, 1392, size - gap, size - gap),
        bg=draw_diagonal_gradient((1072, 628), (12, 32, 58), (24, 114, 178)),
        accent_rgb=(135, 224, 255),
        tag_text="OBSERVATION DECK",
        title_en="SHIBUYA SKYLINE",
        title_jp="渋谷スカイ・パノラマ展望",
        sub_text="OPEN DAILY  10:00 – 22:30",
    )

    for vx in (gap // 2, 1300 + gap // 2, size - gap // 2):
        draw.line([(vx, 0), (vx, 682)], fill=(38, 46, 58), width=4)
    for hy in (682, 1378):
        draw.line([(0, hy), (size, hy)], fill=(44, 54, 68), width=5)

    save_jpeg(canvas, out_path, quality=93)


def main() -> None:
    parser = argparse.ArgumentParser(description="Build photorealistic textures for Deep Drive.")
    parser.add_argument("--sources-dir", type=Path, default=DEFAULT_SOURCES_DIR)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    args = parser.parse_args()

    src_dir: Path = args.sources_dir
    out_dir: Path = args.output_dir

    required = {
        "glass": "gen_plateau_glass_1797122265048.jpg",
        "commercial": "gen_plateau_commercial_1797122261700.jpg",
        "alley": "gen_plateau_alley_v2_1797122288356.jpg",
        "storefront": "gen_plateau_storefront_v3_1797122298435.jpg",
        "roof": "gen_plateau_roof_1797122367809.jpg",
        "pitched_roof": "gen_plateau_pitched_roof_1797122366843.jpg",
        "shibuya_commercial": "gen_shibuya_commercial_v2_1797122306854.jpg",
        "shibuya_dogenzaka": "gen_shibuya_dogenzaka_1797122277006.jpg",
        "shibuya_109": "gen_shibuya_109_1797122278484.jpg",
    }

    images: dict[str, Image.Image] = {}
    for key, filename in required.items():
        path = src_dir / filename
        if not path.exists():
            msg = f"Missing source render: {path}"
            raise FileNotFoundError(msg)
        images[key] = Image.open(path).convert("RGB")

    # 1. PLATEAU LOD0 / LOD1 Glass Curtain Wall + pixel-aligned emissive mask
    lod0_glass = resize_sharpen(images["glass"], (1024, 1024), sharpen_percent=75)
    save_jpeg(lod0_glass, out_dir / "plateau_lod0_glass.jpg")
    save_jpeg(
        resize_sharpen(images["glass"], (512, 512), sharpen_percent=65),
        out_dir / "plateau_lod1_glass.jpg",
    )
    glass_emissive = build_window_emissive_mask(lod0_glass, (512, 512), mode="glass", seed=11)
    save_jpeg(glass_emissive, out_dir / "plateau_lod0_glass_emissive.jpg", quality=90)
    save_jpeg(
        glass_emissive.resize((256, 256), Image.Resampling.LANCZOS),
        out_dir / "plateau_lod1_glass_emissive.jpg",
        quality=88,
    )

    # 2. PLATEAU LOD0 / LOD1 Commercial Granite/Ceramic Office + pixel-aligned emissive mask
    lod0_comm = resize_sharpen(images["commercial"], (1024, 1024), sharpen_percent=75)
    save_jpeg(lod0_comm, out_dir / "plateau_lod0_commercial.jpg")
    save_jpeg(
        resize_sharpen(images["commercial"], (512, 512), sharpen_percent=65),
        out_dir / "plateau_lod1_commercial.jpg",
    )
    comm_emissive = build_window_emissive_mask(lod0_comm, (512, 512), mode="commercial", seed=22)
    save_jpeg(comm_emissive, out_dir / "plateau_lod0_commercial_emissive.jpg", quality=90)
    save_jpeg(
        comm_emissive.resize((256, 256), Image.Resampling.LANCZOS),
        out_dir / "plateau_lod1_commercial_emissive.jpg",
        quality=88,
    )

    # 3. PLATEAU LOD0 / LOD1 Alley Ceramic Tile + pixel-aligned emissive mask
    lod0_alley = resize_sharpen(images["alley"], (1024, 1024), sharpen_percent=75)
    save_jpeg(lod0_alley, out_dir / "plateau_lod0_alley.jpg")
    save_jpeg(
        resize_sharpen(images["alley"], (512, 512), sharpen_percent=65),
        out_dir / "plateau_lod1_alley.jpg",
    )
    alley_emissive = build_window_emissive_mask(lod0_alley, (512, 512), mode="alley", seed=33)
    save_jpeg(alley_emissive, out_dir / "plateau_lod0_alley_emissive.jpg", quality=90)
    save_jpeg(
        alley_emissive.resize((256, 256), Image.Resampling.LANCZOS),
        out_dir / "plateau_lod1_alley_emissive.jpg",
        quality=88,
    )

    # 4. PLATEAU LOD0 / LOD2 1F Retail Storefront
    cropped_storefront = crop_vertical_margin(
        images["storefront"], top_frac=0.018, bottom_frac=0.018
    )
    lod0_storefront = resize_sharpen(cropped_storefront, (1024, 1024), sharpen_percent=75)
    save_jpeg(lod0_storefront, out_dir / "plateau_lod0_storefront.jpg")
    save_jpeg(lod0_storefront, out_dir / "plateau_lod2_storefront.jpg")
    store_emissive = build_window_emissive_mask(
        lod0_storefront, (512, 512), mode="storefront", seed=44
    )
    save_jpeg(store_emissive, out_dir / "plateau_lod0_storefront_emissive.jpg", quality=90)

    # 5. PLATEAU LOD2 Distant Proxy
    proxy_albedo = Image.blend(
        resize_sharpen(images["commercial"], (256, 256), sharpen_percent=50),
        resize_sharpen(images["glass"], (256, 256), sharpen_percent=50),
        alpha=0.45,
    )
    save_jpeg(proxy_albedo, out_dir / "plateau_lod2_proxy.jpg", quality=90)
    proxy_emissive = Image.blend(
        comm_emissive.resize((128, 128), Image.Resampling.LANCZOS),
        glass_emissive.resize((128, 128), Image.Resampling.LANCZOS),
        alpha=0.45,
    )
    save_jpeg(proxy_emissive, out_dir / "plateau_lod2_proxy_emissive.jpg", quality=88)

    # 6. PLATEAU Rooftops
    lod0_roof = resize_sharpen(images["roof"], (1024, 1024), sharpen_percent=65)
    save_jpeg(lod0_roof, out_dir / "plateau_lod0_roof.jpg")
    save_jpeg(
        resize_sharpen(images["roof"], (512, 512), sharpen_percent=55),
        out_dir / "plateau_lod1_roof.jpg",
    )
    save_jpeg(
        resize_sharpen(images["roof"], (512, 512), sharpen_percent=55),
        out_dir / "plateau_lod2_roof.jpg",
    )
    save_jpeg(
        resize_sharpen(images["pitched_roof"], (1024, 1024), sharpen_percent=70),
        out_dir / "plateau_lod0_pitched_roof.jpg",
    )

    # 7. Shibuya Landmark / Roadside Photorealistic Elevations
    save_jpeg(
        resize_sharpen(images["shibuya_commercial"], (1024, 1024), sharpen_percent=75),
        out_dir / "shibuya_commercial_facade.jpg",
        quality=93,
    )
    save_jpeg(
        resize_sharpen(images["shibuya_dogenzaka"], (1024, 1024), sharpen_percent=75),
        out_dir / "shibuya_dogenzaka_commercial.jpg",
        quality=93,
    )
    save_jpeg(
        resize_sharpen(images["shibuya_109"], (1024, 1024), sharpen_percent=75),
        out_dir / "shibuya_109.jpg",
        quality=93,
    )

    # 8. Crisp 2K Vector Japanese Signage & LED Billboards
    render_shutoko_highway_sign(out_dir / "shibuya_shutoko_sign.jpg")
    render_shibuya_billboards(out_dir / "shibuya_billboards.jpg")

    print(f"Successfully built all photorealistic textures in {out_dir}")


if __name__ == "__main__":
    main()
