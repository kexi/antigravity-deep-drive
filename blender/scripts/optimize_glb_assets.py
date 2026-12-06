#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.11.*"
# dependencies = [
#   "bpy>=5.0.1",
# ]
# [tool.uv]
# exclude-newer = "1 day"
# ///
"""GLB アセット一括 Draco 圧縮 & 過剰ポリゴン最適化スクリプト。

実行例:
  /Applications/Blender.app/Contents/MacOS/Blender --background --python blender/scripts/optimize_glb_assets.py
  uv run --script blender/scripts/optimize_glb_assets.py -- --targets car.glb street_tree.glb
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import bpy

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from common.export_utils import export_glb  # noqa: E402
from common.scene_utils import clean_scene, resolve_repo_root  # noqa: E402

DEFAULT_TARGET_GLBS = [
    "car.glb",
    "guardrail.glb",
    "shibuya_stream.glb",
    "street_tree.glb",
    "tokyo_station.glb",
]


def parse_args(argv: list[str]) -> argparse.Namespace:
    """Blender の `--` 以降の CLI 引数をパースする。"""
    script_args = argv[argv.index("--") + 1 :] if "--" in argv else []

    parser = argparse.ArgumentParser(description="GLB Draco compression & geometry optimization")
    parser.add_argument(
        "--targets",
        nargs="+",
        default=DEFAULT_TARGET_GLBS,
        help="最適化対象の GLB ファイル名一覧",
    )
    parser.add_argument(
        "--tree-decimate-ratio",
        type=float,
        default=0.18,
        help="street_tree.glb の高密度メッシュに対する Decimate 比率 (0.0 < r <= 1.0)",
    )
    parser.add_argument(
        "--draco-level",
        type=int,
        default=6,
        help="Draco 圧縮レベル (0-10)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="ファイルを上書きせず対象確認のみ行う",
    )
    return parser.parse_args(script_args)


def count_scene_triangles() -> int:
    """現在シーン内の全メッシュ三角形数を返す。"""
    depsgraph = bpy.context.evaluated_depsgraph_get()
    total_tris = 0
    for obj in bpy.data.objects:
        if obj.type != "MESH":
            continue
        eval_obj = obj.evaluated_get(depsgraph)
        mesh = eval_obj.to_mesh()
        if mesh is not None:
            mesh.calc_loop_triangles()
            total_tris += len(mesh.loop_triangles)
            eval_obj.to_mesh_clear()
    return total_tris


def decimate_high_density_meshes(ratio: float, min_faces: int = 2000) -> None:
    """指定ポリゴン数以上のメッシュへ Collapse Decimate モディファイアを適用する。"""
    is_valid_ratio = 0.0 < ratio < 1.0
    if not is_valid_ratio:
        return

    for obj in list(bpy.data.objects):
        is_target_mesh = (
            obj.type == "MESH" and obj.data is not None and len(obj.data.polygons) >= min_faces
        )
        if not is_target_mesh:
            continue
        mod = obj.modifiers.new(name="OptimizeDecimate", type="DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = ratio
        mod.use_collapse_triangulate = True


def optimize_single_glb(
    glb_path: Path,
    *,
    draco_level: int,
    tree_decimate_ratio: float,
    dry_run: bool,
) -> tuple[int, int, int, int]:
    """単一 GLB ファイルをインポート・最適化・Draco 再エクスポートする。"""
    before_bytes = glb_path.stat().st_size
    clean_scene()
    bpy.ops.import_scene.gltf(filepath=str(glb_path))
    before_tris = count_scene_triangles()

    is_street_tree = glb_path.name == "street_tree.glb"
    if is_street_tree and tree_decimate_ratio < 1.0:
        decimate_high_density_meshes(tree_decimate_ratio, min_faces=2000)

    after_tris = count_scene_triangles()
    if dry_run:
        return before_bytes, before_bytes, before_tris, after_tris

    after_bytes = export_glb(
        glb_path,
        draco=True,
        draco_level=draco_level,
        export_apply=True,
        export_yup=True,
        export_extras=True,
    )
    return before_bytes, after_bytes, before_tris, after_tris


def main() -> None:
    args = parse_args(sys.argv)
    repo_root = resolve_repo_root(__file__)
    models_dir = repo_root / "apps" / "web" / "public" / "models"

    total_before = 0
    total_after = 0
    print(f"[optimize_glb_assets] models_dir={models_dir} draco_level={args.draco_level}")
    for name in args.targets:
        glb_path = models_dir / name
        if not glb_path.exists():
            print(f"  SKIP {name} (not found)")
            continue
        before_b, after_b, before_t, after_t = optimize_single_glb(
            glb_path,
            draco_level=args.draco_level,
            tree_decimate_ratio=args.tree_decimate_ratio,
            dry_run=args.dry_run,
        )
        total_before += before_b
        total_after += after_b
        reduction_pct = (1.0 - after_b / before_b) * 100.0 if before_b > 0 else 0.0
        print(
            f"  {name:24s}: {before_b / 1024 / 1024:6.2f} MB -> {after_b / 1024 / 1024:6.2f} MB "
            f"(-{reduction_pct:5.1f}%) | tris: {before_t:,} -> {after_t:,}"
        )

    total_pct = (1.0 - total_after / total_before) * 100.0 if total_before > 0 else 0.0
    print(
        f"  TOTAL                   : {total_before / 1024 / 1024:6.2f} MB -> "
        f"{total_after / 1024 / 1024:6.2f} MB (-{total_pct:5.1f}%)"
    )


if __name__ == "__main__":
    main()
