# /// script
# requires-python = ">=3.11"
# ///
"""宇宙飛行士ブタさんキャラクターの 3D シーン構築・エクスポート・レンダリング統合スクリプト。

Blender MCP (`execute_blender_code`) および Blender CLI の両方から再現可能に実行できる。
座標系: Blender 標準（+Z 上、正面 -Y、正面視で左 -X / 右 +X、1 Unit = 1.0 m）。

CLI 使用例:
    Blender --background --python blender/scripts/generate_astro_pig.py -- \
        --render-dir blender/output/renders --samples 32 --hero-samples 64
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

import bpy

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from astro_pig_geometry import build_character  # noqa: E402
from astro_pig_lookdev import (  # noqa: E402
    create_materials,
    render_showcase_views,
    setup_studio_environment,
)

# ---------------------------------------------------------------------------
# Scene Lifecycle Helpers
# ---------------------------------------------------------------------------


def clean_scene() -> None:
    """シーン内の既存データブロックをすべて削除する。"""
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for col in list(bpy.data.collections):
        bpy.data.collections.remove(col)
    for mesh in list(bpy.data.meshes):
        bpy.data.meshes.remove(mesh, do_unlink=True)
    for curve in list(bpy.data.curves):
        bpy.data.curves.remove(curve, do_unlink=True)
    for mat in list(bpy.data.materials):
        bpy.data.materials.remove(mat, do_unlink=True)
    for cam in list(bpy.data.cameras):
        bpy.data.cameras.remove(cam, do_unlink=True)
    for light in list(bpy.data.lights):
        bpy.data.lights.remove(light, do_unlink=True)
    for world in list(bpy.data.worlds):
        bpy.data.worlds.remove(world, do_unlink=True)


def ensure_collection(name: str) -> bpy.types.Collection:
    """シーン直下に指定名のコレクションを作成する。"""
    col = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(col)
    return col


# ---------------------------------------------------------------------------
# Main Build & Export Pipeline
# ---------------------------------------------------------------------------


def build_astro_pig_scene() -> dict[str, Any]:
    """シーンを初期化し、宇宙飛行士ブタさんとスタジオ環境を構築する。"""
    clean_scene()

    char_col = ensure_collection("AstroPig")
    studio_col = ensure_collection("Studio")

    mats = create_materials()
    character_info = build_character(mats, char_col)
    camera = setup_studio_environment(studio_col)

    bpy.context.view_layer.update()
    return {
        **character_info,
        "materials_count": len(mats),
        "camera_name": camera.name,
    }


def export_outputs(repo_root: Path) -> dict[str, Any]:
    """.blend ファイルと Draco 圧縮 GLB（キャラクター本体のみ）を保存する。"""
    out_dir = repo_root / "blender" / "output"
    out_dir.mkdir(parents=True, exist_ok=True)

    blend_path = out_dir / "astro_pig.blend"
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

    bpy.ops.object.select_all(action="DESELECT")
    char_col = bpy.data.collections["AstroPig"]
    for obj in char_col.objects:
        obj.select_set(True)

    glb_path = out_dir / "astro_pig.glb"
    bpy.ops.export_scene.gltf(
        filepath=str(glb_path),
        export_format="GLB",
        use_selection=True,
        export_yup=True,
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_draco_mesh_compression_enable=True,
        export_draco_mesh_compression_level=6,
    )
    bpy.ops.object.select_all(action="DESELECT")

    return {
        "blend_path": str(blend_path),
        "blend_bytes": blend_path.stat().st_size,
        "glb_path": str(glb_path),
        "glb_bytes": glb_path.stat().st_size,
    }


# ---------------------------------------------------------------------------
# CLI Entry Point
# ---------------------------------------------------------------------------


def _parse_cli_args(argv: list[str]) -> argparse.Namespace:
    """Blender CLI の `--` 以降に渡されたスクリプト引数を解析する。"""
    has_separator = "--" in argv
    script_argv = argv[argv.index("--") + 1 :] if has_separator else []

    parser = argparse.ArgumentParser(
        description="宇宙飛行士ブタさん 3D シーンのビルド・エクスポート・レンダリングを実行する。",
    )
    parser.add_argument(
        "--render-dir",
        type=Path,
        default=None,
        help="指定した場合、360度ターンアラウンドとヒーローショットをこのディレクトリへ出力する。",
    )
    parser.add_argument(
        "--resolution",
        type=int,
        default=960,
        help="ターンアラウンド各視点の正方形解像度（既定: 960）。",
    )
    parser.add_argument(
        "--samples",
        type=int,
        default=48,
        help="ターンアラウンド各視点の Cycles サンプル数（既定: 48）。",
    )
    parser.add_argument(
        "--hero-resolution",
        type=int,
        default=1440,
        help="ヒーローショットの正方形解像度（既定: 1440）。",
    )
    parser.add_argument(
        "--hero-samples",
        type=int,
        default=128,
        help="ヒーローショットの Cycles サンプル数（既定: 128）。",
    )
    return parser.parse_args(script_argv)


def main() -> None:
    """ビルド・エクスポートおよび任意のショーケースレンダリングを実行する。"""
    args = _parse_cli_args(sys.argv)
    repo_root = Path(__file__).resolve().parents[2]

    build_info = build_astro_pig_scene()
    export_info = export_outputs(repo_root)
    result: dict[str, Any] = {
        "build": build_info,
        "export": export_info,
    }

    should_render = args.render_dir is not None
    if should_render:
        render_dir = (
            args.render_dir if args.render_dir.is_absolute() else (repo_root / args.render_dir)
        )
        result["renders"] = render_showcase_views(
            render_dir,
            resolution=(args.resolution, args.resolution),
            samples=args.samples,
            hero_resolution=(args.hero_resolution, args.hero_resolution),
            hero_samples=args.hero_samples,
        )

    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
