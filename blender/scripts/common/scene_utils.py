"""Blender シーン初期化・パス解決・基本 BMesh ビルダーの共通ユーティリティ。"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

import bpy
from mathutils import Vector

if TYPE_CHECKING:
    import bmesh


def resolve_repo_root(script_file: str | os.PathLike[str] | None = None) -> Path:
    """リポジトリルートを相対パスから解決する。

    Why not 個人の絶対パス (/Users/...) へフォールバックしないか:
    別マシン・CI・他開発者環境での再現性を損なうため、__file__ または環境変数から常に動的に解決する。
    """
    env_root = os.environ.get("DEEP_DRIVE_REPO_ROOT")
    if env_root:
        return Path(env_root).resolve()

    if script_file:
        candidate = Path(script_file).resolve()
        for parent in candidate.parents:
            is_repo_root = (parent / "apps" / "web" / "public" / "models").exists()
            if is_repo_root:
                return parent
        return candidate.parents[2]

    return Path(__file__).resolve().parents[3]


def resolve_temp_dir(subdir: str) -> Path:
    """OS 標準の一時ディレクトリ配下に作業用ディレクトリパスを構築して返す。"""
    temp_dir = Path(tempfile.gettempdir()) / subdir
    temp_dir.mkdir(parents=True, exist_ok=True)
    return temp_dir


def clean_scene() -> None:
    """Blender シーン内の全オブジェクト・メッシュ・マテリアル・画像・カメラ・ライトをクリアする。"""
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for mesh in list(bpy.data.meshes):
        bpy.data.meshes.remove(mesh, do_unlink=True)
    for mat in list(bpy.data.materials):
        bpy.data.materials.remove(mat, do_unlink=True)
    for img in list(bpy.data.images):
        bpy.data.images.remove(img, do_unlink=True)
    for cam in list(bpy.data.cameras):
        bpy.data.cameras.remove(cam, do_unlink=True)
    for light in list(bpy.data.lights):
        bpy.data.lights.remove(light, do_unlink=True)


def add_box(
    bm: bmesh.types.BMesh,
    center: Vector,
    size: Vector,
    mat_idx: int = 0,
    smooth: bool = False,
) -> list[bmesh.types.BMFace]:
    """BMesh にワールド軸平行の直方体を追加し、生成された6面を返す。"""
    half = size * 0.5
    v0 = bm.verts.new(center + Vector((-half.x, -half.y, -half.z)))
    v1 = bm.verts.new(center + Vector((half.x, -half.y, -half.z)))
    v2 = bm.verts.new(center + Vector((half.x, half.y, -half.z)))
    v3 = bm.verts.new(center + Vector((-half.x, half.y, -half.z)))
    v4 = bm.verts.new(center + Vector((-half.x, -half.y, half.z)))
    v5 = bm.verts.new(center + Vector((half.x, -half.y, half.z)))
    v6 = bm.verts.new(center + Vector((half.x, half.y, half.z)))
    v7 = bm.verts.new(center + Vector((-half.x, half.y, half.z)))

    face_defs = [
        (v0, v3, v2, v1),
        (v4, v5, v6, v7),
        (v0, v1, v5, v4),
        (v2, v3, v7, v6),
        (v0, v4, v7, v3),
        (v1, v2, v6, v5),
    ]
    faces = []
    for verts in face_defs:
        face = bm.faces.new(verts)
        face.material_index = mat_idx
        face.smooth = smooth
        faces.append(face)
    return faces
