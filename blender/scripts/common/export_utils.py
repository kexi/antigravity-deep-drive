"""GLB (Draco 圧縮対応) エクスポートおよび 360度収束レビュー用レンダリング共通ユーティリティ。"""

from __future__ import annotations

from pathlib import Path

import bpy
from mathutils import Vector


def export_glb(
    filepath: str | Path,
    *,
    draco: bool = True,
    draco_level: int = 6,
    position_quantization: int = 14,
    normal_quantization: int = 10,
    texcoord_quantization: int = 12,
    export_apply: bool = True,
    export_yup: bool = True,
    export_extras: bool = True,
) -> int:
    """シーンを glTF Binary (.glb) 形式でエクスポートし、出力ファイルのバイトサイズを返す。"""
    out_path = Path(filepath)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    kwargs: dict[str, object] = {
        "filepath": str(out_path),
        "export_format": "GLB",
        "export_yup": export_yup,
        "export_apply": export_apply,
        "export_texcoords": True,
        "export_normals": True,
        "export_extras": export_extras,
        "export_draco_mesh_compression_enable": draco,
    }
    if draco:
        kwargs["export_draco_mesh_compression_level"] = draco_level
        kwargs["export_draco_position_quantization"] = position_quantization
        kwargs["export_draco_normal_quantization"] = normal_quantization
        kwargs["export_draco_texcoord_quantization"] = texcoord_quantization

    bpy.ops.export_scene.gltf(**kwargs)
    return out_path.stat().st_size


def render_review_angles(
    output_dir: str | Path,
    views: list[tuple[str, tuple[float, float, float], tuple[float, float, float], float]],
    *,
    resolution: tuple[int, int] = (1280, 720),
    samples: int = 16,
) -> list[Path]:
    """360度収束レビュー用に複数カメラアングルから PNG 画像を一括レンダリングする。

    views: [(filename_stem, camera_location, look_at_target, lens_mm), ...]
    """
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    scene = bpy.context.scene
    scene.render.engine = "BLENDER_EEVEE_NEXT"
    scene.render.resolution_x = resolution[0]
    scene.render.resolution_y = resolution[1]
    scene.render.image_settings.file_format = "PNG"
    if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
        scene.eevee.taa_render_samples = samples

    cam_data = bpy.data.cameras.new("ReviewCamera")
    cam_obj = bpy.data.objects.new("ReviewCamera", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    rendered_paths: list[Path] = []
    for name, cam_pos, target_pos, lens_mm in views:
        cam_data.lens = lens_mm
        cam_obj.location = Vector(cam_pos)
        direction = Vector(target_pos) - Vector(cam_pos)
        cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

        out_file = out_dir / f"{name}.png"
        scene.render.filepath = str(out_file)
        bpy.ops.render.render(write_still=True)
        rendered_paths.append(out_file)

    bpy.data.objects.remove(cam_obj, do_unlink=True)
    bpy.data.cameras.remove(cam_data, do_unlink=True)
    return rendered_paths
