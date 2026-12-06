"""Blender Principled BSDF ベースの共通 PBR マテリアルビルダー。"""

from __future__ import annotations

import bpy


def create_pbr_material(
    name: str,
    base_color: tuple[float, float, float, float] = (1.0, 1.0, 1.0, 1.0),
    *,
    metallic: float = 0.0,
    roughness: float = 0.5,
    emission_color: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    coat_weight: float = 0.0,
    coat_roughness: float = 0.05,
    subsurface_weight: float = 0.0,
    alpha: float = 1.0,
    ior: float = 1.45,
    transmission_weight: float = 0.0,
) -> bpy.types.Material:
    """glTF 2.0 互換の Principled BSDF マテリアルを作成する。"""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf is None:
        return mat

    bsdf.inputs["Base Color"].default_value = base_color
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness

    if "IOR" in bsdf.inputs:
        bsdf.inputs["IOR"].default_value = ior
    if "Alpha" in bsdf.inputs:
        bsdf.inputs["Alpha"].default_value = alpha
    if "Coat Weight" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
    if "Coat Roughness" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    if "Subsurface Weight" in bsdf.inputs and subsurface_weight > 0.0:
        bsdf.inputs["Subsurface Weight"].default_value = subsurface_weight
    if "Transmission Weight" in bsdf.inputs and transmission_weight > 0.0:
        bsdf.inputs["Transmission Weight"].default_value = transmission_weight
    if emission_color is not None and emission_strength > 0.0:
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = emission_color
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = emission_strength

    return mat
