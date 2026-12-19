# /// script
# requires-python = ">=3.11"
# ///
"""宇宙飛行士ブタさんキャラクターの Lookdev・シェーダー・スタジオライティング・レンダリングモジュール。

Blender 5.2.2 LTS（Cycles Metal GPU / AgX）向けに最適化された
デザイナーズトイ／Pixar 級のソフトタッチ質感・透過ラベンダーバイザー・
丸ドット反射ゼロのラップアラウンド・スタジオ照明を提供する。
"""

from __future__ import annotations

import contextlib
import math
from pathlib import Path

import bpy
from mathutils import Quaternion, Vector

# ---------------------------------------------------------------------------
# Color & Node Utilities
# ---------------------------------------------------------------------------


def srgb_to_linear(channel: float) -> float:
    """sRGB (0..1) を Blender のシーンリニア色空間に変換する。"""
    is_low_segment = channel <= 0.04045
    if is_low_segment:
        return channel / 12.92
    return ((channel + 0.055) / 1.055) ** 2.4


def hex_rgba(hex_code: str, alpha: float = 1.0) -> tuple[float, float, float, float]:
    """#RRGGBB をリニア RGBA タプルに変換する。"""
    cleaned = hex_code.lstrip("#")
    r = srgb_to_linear(int(cleaned[0:2], 16) / 255.0)
    g = srgb_to_linear(int(cleaned[2:4], 16) / 255.0)
    b = srgb_to_linear(int(cleaned[4:6], 16) / 255.0)
    return (r, g, b, alpha)


def _ensure_node_tree(data_block: bpy.types.ID) -> bpy.types.NodeTree:
    """Blender 5.2+ の非推奨警告を避けつつノードツリーを取得する。

    Why not 無条件に `use_nodes = True` を代入しないか:
    Blender 5.2 以降では Material / World / Light のノードツリーは既定で有効であり、
    `use_nodes = True` の再代入が DeprecationWarning を発生させるため。
    """
    node_tree = getattr(data_block, "node_tree", None)
    if node_tree is None:
        data_block.use_nodes = True
        node_tree = data_block.node_tree
    return node_tree


def _set_input_if_exists(
    node: bpy.types.Node,
    socket_name: str,
    value: float | tuple[float, ...],
) -> None:
    """指定ソケットが存在する場合のみ既定値を設定する。"""
    has_socket = socket_name in node.inputs
    if not has_socket:
        return
    node.inputs[socket_name].default_value = value


def _add_micro_grain_bump(
    nodes: bpy.types.Nodes,
    links: bpy.types.NodeLinks,
    bsdf: bpy.types.Node,
    *,
    scale: float = 820.0,
    detail: float = 4.0,
    roughness: float = 0.65,
    strength: float = 0.012,
    distance: float = 0.0006,
    tex_coord: bpy.types.Node | None = None,
) -> bpy.types.Node:
    """CG 特有の無機質な平滑感を消す極微細なソフトタッチ表面バンプを追加する。"""
    coord = tex_coord if tex_coord is not None else nodes.new("ShaderNodeTexCoord")
    noise = nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = scale
    noise.inputs["Detail"].default_value = detail
    noise.inputs["Roughness"].default_value = roughness

    bump = nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = strength
    bump.inputs["Distance"].default_value = distance

    links.new(coord.outputs["Object"], noise.inputs["Vector"])
    links.new(noise.outputs["Fac"], bump.inputs["Height"])
    links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return noise


def _configure_soft_vinyl_bsdf(
    bsdf: bpy.types.Node,
    *,
    roughness: float = 0.50,
    diffuse_roughness: float = 0.26,
    specular_ior: float = 0.28,
    subsurface_weight: float = 0.34,
    subsurface_scale: float = 0.026,
    subsurface_radius: tuple[float, float, float] = (1.0, 0.44, 0.36),
    coat_weight: float = 0.0,
    coat_roughness: float = 0.32,
    sheen_weight: float = 0.24,
    sheen_roughness: float = 0.58,
    sheen_tint_hex: str = "#fff1ee",
) -> None:
    """デザイナーズトイ風のソフトタッチビニール／プラッシュクレイ BSDF パラメータを設定する。"""
    bsdf.inputs["Roughness"].default_value = roughness
    _set_input_if_exists(bsdf, "Diffuse Roughness", diffuse_roughness)
    _set_input_if_exists(bsdf, "Specular IOR Level", specular_ior)

    has_subsurface = subsurface_weight > 0.0
    if has_subsurface:
        with contextlib.suppress(AttributeError, TypeError):
            bsdf.subsurface_method = "RANDOM_WALK_SKIN"
        _set_input_if_exists(bsdf, "Subsurface Weight", subsurface_weight)
        _set_input_if_exists(bsdf, "Subsurface Scale", subsurface_scale)
        _set_input_if_exists(bsdf, "Subsurface Radius", subsurface_radius)

    _set_input_if_exists(bsdf, "Coat Weight", coat_weight)
    _set_input_if_exists(bsdf, "Coat Roughness", coat_roughness)
    _set_input_if_exists(bsdf, "Sheen Weight", sheen_weight)
    _set_input_if_exists(bsdf, "Sheen Roughness", sheen_roughness)
    _set_input_if_exists(bsdf, "Sheen Tint", hex_rgba(sheen_tint_hex))


# ---------------------------------------------------------------------------
# Material Builders
# ---------------------------------------------------------------------------


def make_principled_material(
    name: str,
    hex_color: str,
    *,
    roughness: float = 0.35,
    diffuse_roughness: float = 0.0,
    metallic: float = 0.0,
    subsurface: float = 0.0,
    subsurface_scale: float = 0.02,
    subsurface_radius: tuple[float, float, float] = (1.0, 0.45, 0.36),
    coat: float = 0.0,
    coat_roughness: float = 0.14,
    specular_ior: float = 0.5,
    sheen: float = 0.0,
    sheen_roughness: float = 0.6,
    sheen_tint_hex: str = "#ffffff",
    emission_hex: str | None = None,
    emission_strength: float = 0.0,
) -> bpy.types.Material:
    """Stylized PBR Principled BSDF マテリアルを作成する。"""
    mat = bpy.data.materials.new(name=name)
    node_tree = _ensure_node_tree(mat)
    nodes = node_tree.nodes
    links = node_tree.links
    nodes.clear()

    output = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")

    bsdf.inputs["Base Color"].default_value = hex_rgba(hex_color)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    _set_input_if_exists(bsdf, "Diffuse Roughness", diffuse_roughness)
    _set_input_if_exists(bsdf, "Specular IOR Level", specular_ior)

    if subsurface > 0.0:
        with contextlib.suppress(AttributeError, TypeError):
            bsdf.subsurface_method = "RANDOM_WALK_SKIN"
        _set_input_if_exists(bsdf, "Subsurface Weight", subsurface)
        _set_input_if_exists(bsdf, "Subsurface Scale", subsurface_scale)
        _set_input_if_exists(bsdf, "Subsurface Radius", subsurface_radius)

    if coat > 0.0:
        _set_input_if_exists(bsdf, "Coat Weight", coat)
        _set_input_if_exists(bsdf, "Coat Roughness", coat_roughness)

    if sheen > 0.0:
        _set_input_if_exists(bsdf, "Sheen Weight", sheen)
        _set_input_if_exists(bsdf, "Sheen Roughness", sheen_roughness)
        _set_input_if_exists(bsdf, "Sheen Tint", hex_rgba(sheen_tint_hex))

    has_emission = emission_hex is not None and emission_strength > 0.0
    if has_emission:
        _set_input_if_exists(bsdf, "Emission Color", hex_rgba(emission_hex))
        _set_input_if_exists(bsdf, "Emission Strength", emission_strength)

    links.new(bsdf.outputs["BSDF"], output.inputs["Surface"])
    return mat


def _make_helmet_cream_material(name: str) -> bpy.types.Material:
    """温かいバタークリーム磁器／高級レトロソフビ調のヘルメット外殻マテリアル。

    Why not 鏡面に近い低 Roughness / 低 Coat Roughness にしないか:
    鏡面寄りだとスタジオライトが丸ドット状の白いスポットとして張り付くため、
    やや広めのサテン粗さ（Roughness 0.24 / Coat Roughness 0.16）と極微細な粗さ揺らぎで
    シルキーな面グラデーション反射を実現する。
    """
    mat = make_principled_material(
        name,
        "#fef6d2",
        roughness=0.24,
        specular_ior=0.45,
        subsurface=0.05,
        subsurface_scale=0.012,
        subsurface_radius=(1.0, 0.88, 0.56),
        coat=0.25,
        coat_roughness=0.21,
    )
    node_tree = _ensure_node_tree(mat)
    nodes = node_tree.nodes
    links = node_tree.links
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")

    tex_coord = nodes.new("ShaderNodeTexCoord")
    noise = nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 220.0
    noise.inputs["Detail"].default_value = 3.0
    noise.inputs["Roughness"].default_value = 0.55

    rough_map = nodes.new("ShaderNodeMapRange")
    rough_map.clamp = True
    rough_map.inputs["From Min"].default_value = 0.25
    rough_map.inputs["From Max"].default_value = 0.75
    rough_map.inputs["To Min"].default_value = 0.225
    rough_map.inputs["To Max"].default_value = 0.255

    links.new(tex_coord.outputs["Object"], noise.inputs["Vector"])
    links.new(noise.outputs["Fac"], rough_map.inputs["Value"])
    links.new(rough_map.outputs["Result"], bsdf.inputs["Roughness"])
    return mat


def _make_pig_skin_material(name: str) -> bpy.types.Material:
    """腕のプラスチック光沢を排した、ベビーピーチ色のソフトタッチビニール肌マテリアル。"""
    mat = bpy.data.materials.new(name=name)
    node_tree = _ensure_node_tree(mat)
    nodes = node_tree.nodes
    links = node_tree.links
    nodes.clear()

    output = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = hex_rgba("#f5a699")
    _configure_soft_vinyl_bsdf(
        bsdf,
        roughness=0.45,
        diffuse_roughness=0.22,
        specular_ior=0.30,
        subsurface_weight=0.28,
        subsurface_scale=0.024,
        subsurface_radius=(1.0, 0.42, 0.32),
        coat_weight=0.0,
        sheen_weight=0.09,
        sheen_roughness=0.60,
        sheen_tint_hex="#ffebe5",
    )

    tex_coord = nodes.new("ShaderNodeTexCoord")
    noise = _add_micro_grain_bump(
        nodes,
        links,
        bsdf,
        scale=880.0,
        detail=4.0,
        roughness=0.65,
        strength=0.012,
        distance=0.0006,
        tex_coord=tex_coord,
    )

    rough_map = nodes.new("ShaderNodeMapRange")
    rough_map.clamp = True
    rough_map.inputs["From Min"].default_value = 0.2
    rough_map.inputs["From Max"].default_value = 0.8
    rough_map.inputs["To Min"].default_value = 0.435
    rough_map.inputs["To Max"].default_value = 0.475
    links.new(noise.outputs["Fac"], rough_map.inputs["Value"])
    links.new(rough_map.outputs["Result"], bsdf.inputs["Roughness"])

    links.new(bsdf.outputs["BSDF"], output.inputs["Surface"])
    return mat


def _make_pig_face_material(name: str) -> bpy.types.Material:
    """バイザー越しにもふんわり甘いチークが映えるブタさん顔マテリアル。

    Why not Object 空間の固定メートル座標だけでチーク位置を決めないか:
    `Generated` 座標（0..1 正規化バウンディングボックス空間）を使うことで、
    `Pig_Head` の中心座標やスケールがジオメトリ調整で微変更されても
    頬の左右対称チーク位置が常に正確に追従する。
    """
    mat = bpy.data.materials.new(name=name)
    node_tree = _ensure_node_tree(mat)
    nodes = node_tree.nodes
    links = node_tree.links
    nodes.clear()

    output = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    _configure_soft_vinyl_bsdf(
        bsdf,
        roughness=0.50,
        diffuse_roughness=0.24,
        specular_ior=0.24,
        subsurface_weight=0.28,
        subsurface_scale=0.022,
        subsurface_radius=(1.0, 0.36, 0.28),
        coat_weight=0.0,
        sheen_weight=0.08,
        sheen_roughness=0.60,
        sheen_tint_hex="#ffded8",
    )

    tex_coord = nodes.new("ShaderNodeTexCoord")

    def add_elliptical_mask(
        center: tuple[float, float, float],
        axis_scale: tuple[float, float, float],
        inner_radius: float,
        outer_radius: float,
        peak_weight: float,
    ) -> bpy.types.Node:
        delta = nodes.new("ShaderNodeVectorMath")
        delta.operation = "SUBTRACT"
        delta.inputs[1].default_value = center
        links.new(tex_coord.outputs["Generated"], delta.inputs[0])

        scaled = nodes.new("ShaderNodeVectorMath")
        scaled.operation = "MULTIPLY"
        scaled.inputs[1].default_value = axis_scale
        links.new(delta.outputs["Vector"], scaled.inputs[0])

        dist = nodes.new("ShaderNodeVectorMath")
        dist.operation = "LENGTH"
        links.new(scaled.outputs["Vector"], dist.inputs[0])

        falloff = nodes.new("ShaderNodeMapRange")
        falloff.clamp = True
        falloff.interpolation_type = "SMOOTHSTEP"
        falloff.inputs["From Min"].default_value = inner_radius
        falloff.inputs["From Max"].default_value = outer_radius
        falloff.inputs["To Min"].default_value = peak_weight
        falloff.inputs["To Max"].default_value = 0.0
        links.new(dist.outputs["Value"], falloff.inputs["Value"])
        return falloff

    # 左右ほっぺのごく繊細な温かみチーク（元画像の落ち着いたラベンダーグレー統一感を壊さない控えめ配合）
    cheek_l = add_elliptical_mask((0.74, 0.11, 0.45), (0.95, 0.80, 1.30), 0.040, 0.220, 0.08)
    cheek_r = add_elliptical_mask((0.26, 0.11, 0.45), (0.95, 0.80, 1.30), 0.040, 0.220, 0.08)

    combine_cheeks = nodes.new("ShaderNodeMath")
    combine_cheeks.operation = "MAXIMUM"
    links.new(cheek_l.outputs["Result"], combine_cheeks.inputs[0])
    links.new(cheek_r.outputs["Result"], combine_cheeks.inputs[1])

    # 顔中央にほんのりクリーンな明るさを添え、バイザー越しに #928ea9 系の涼しい統一感へ導く
    center_glow = add_elliptical_mask((0.50, 0.06, 0.54), (1.10, 0.90, 1.15), 0.04, 0.36, 0.12)

    base_with_glow = nodes.new("ShaderNodeMix")
    base_with_glow.data_type = "RGBA"
    base_with_glow.inputs["A"].default_value = hex_rgba("#dfd0d4")
    base_with_glow.inputs["B"].default_value = hex_rgba("#eae0e4")
    links.new(center_glow.outputs["Result"], base_with_glow.inputs["Factor"])

    mix_cheek = nodes.new("ShaderNodeMix")
    mix_cheek.data_type = "RGBA"
    mix_cheek.inputs["B"].default_value = hex_rgba("#e69ba4")
    links.new(combine_cheeks.outputs["Value"], mix_cheek.inputs["Factor"])
    links.new(base_with_glow.outputs["Result"], mix_cheek.inputs["A"])
    links.new(mix_cheek.outputs["Result"], bsdf.inputs["Base Color"])

    _add_micro_grain_bump(
        nodes,
        links,
        bsdf,
        scale=880.0,
        detail=4.0,
        roughness=0.65,
        strength=0.010,
        distance=0.0005,
        tex_coord=tex_coord,
    )

    links.new(bsdf.outputs["BSDF"], output.inputs["Surface"])
    return mat


def _make_pig_snout_material(name: str) -> bpy.types.Material:
    """ぷっくり柔らかい SSS と鼻先グローを持つブタ鼻マテリアル。"""
    mat = bpy.data.materials.new(name=name)
    node_tree = _ensure_node_tree(mat)
    nodes = node_tree.nodes
    links = node_tree.links
    nodes.clear()

    output = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    _configure_soft_vinyl_bsdf(
        bsdf,
        roughness=0.42,
        diffuse_roughness=0.22,
        specular_ior=0.30,
        subsurface_weight=0.26,
        subsurface_scale=0.018,
        subsurface_radius=(1.0, 0.44, 0.40),
        coat_weight=0.04,
        coat_roughness=0.36,
        sheen_weight=0.07,
        sheen_roughness=0.60,
        sheen_tint_hex="#f2dce0",
    )

    tex_coord = nodes.new("ShaderNodeTexCoord")

    # 鼻の上部前面にふんわり明るいローズピーチグローを載せてぷっくり立体感を強調
    delta = nodes.new("ShaderNodeVectorMath")
    delta.operation = "SUBTRACT"
    delta.inputs[1].default_value = (0.50, 0.08, 0.62)
    links.new(tex_coord.outputs["Generated"], delta.inputs[0])

    scaled = nodes.new("ShaderNodeVectorMath")
    scaled.operation = "MULTIPLY"
    scaled.inputs[1].default_value = (0.85, 0.90, 1.25)
    links.new(delta.outputs["Vector"], scaled.inputs[0])

    dist = nodes.new("ShaderNodeVectorMath")
    dist.operation = "LENGTH"
    links.new(scaled.outputs["Vector"], dist.inputs[0])

    glow_fac = nodes.new("ShaderNodeMapRange")
    glow_fac.clamp = True
    glow_fac.interpolation_type = "SMOOTHSTEP"
    glow_fac.inputs["From Min"].default_value = 0.05
    glow_fac.inputs["From Max"].default_value = 0.36
    glow_fac.inputs["To Min"].default_value = 0.24
    glow_fac.inputs["To Max"].default_value = 0.0
    links.new(dist.outputs["Value"], glow_fac.inputs["Value"])

    mix_col = nodes.new("ShaderNodeMix")
    mix_col.data_type = "RGBA"
    mix_col.inputs["A"].default_value = hex_rgba("#d8c2c8")
    mix_col.inputs["B"].default_value = hex_rgba("#e6d4d8")
    links.new(glow_fac.outputs["Result"], mix_col.inputs["Factor"])
    links.new(mix_col.outputs["Result"], bsdf.inputs["Base Color"])

    _add_micro_grain_bump(
        nodes,
        links,
        bsdf,
        scale=920.0,
        detail=4.0,
        roughness=0.65,
        strength=0.009,
        distance=0.0005,
        tex_coord=tex_coord,
    )

    links.new(bsdf.outputs["BSDF"], output.inputs["Surface"])
    return mat


def _make_visor_glass_material(name: str) -> bpy.types.Material:
    """クリアなラベンダー透過・左上ストリップ艶・右縁の深青フレネルを持つバイザーガラス。

    Why not 厚み付き物理屈折 Glass BSDF だけを使わないか:
    物理屈折はヘルメット内部の目・鼻を歪ませ、影を落として顔を暗く沈ませてしまうため、
    Thin Glass（透過着色＋フレネル鏡面反射）に Shadow / Diffuse レイ透過バイパスを組み合わせ、
    イラスト通りの透明感あるラベンダーブルーと上品なハイライト・右縁の青反射を両立する。
    """
    mat = bpy.data.materials.new(name=name)
    node_tree = _ensure_node_tree(mat)
    nodes = node_tree.nodes
    links = node_tree.links
    nodes.clear()

    output = nodes.new("ShaderNodeOutputMaterial")

    layer_weight = nodes.new("ShaderNodeLayerWeight")
    layer_weight.inputs["Blend"].default_value = 0.24

    geom = nodes.new("ShaderNodeNewGeometry")
    sep_n = nodes.new("ShaderNodeSeparateXYZ")
    links.new(geom.outputs["Normal"], sep_n.inputs["Vector"])

    # 向かって右側（+X 法線）のバイザー縁ほど繊細な深いサファイア青を強く効かせる
    right_bias = nodes.new("ShaderNodeMapRange")
    right_bias.clamp = True
    right_bias.interpolation_type = "SMOOTHSTEP"
    right_bias.inputs["From Min"].default_value = 0.10
    right_bias.inputs["From Max"].default_value = 0.48
    right_bias.inputs["To Min"].default_value = 0.12
    right_bias.inputs["To Max"].default_value = 1.0
    links.new(sep_n.outputs["X"], right_bias.inputs["Value"])

    edge_grazing = nodes.new("ShaderNodeMapRange")
    edge_grazing.clamp = True
    edge_grazing.interpolation_type = "SMOOTHSTEP"
    edge_grazing.inputs["From Min"].default_value = 0.48
    edge_grazing.inputs["From Max"].default_value = 0.92
    edge_grazing.inputs["To Min"].default_value = 0.0
    edge_grazing.inputs["To Max"].default_value = 0.82
    links.new(layer_weight.outputs["Facing"], edge_grazing.inputs["Value"])

    right_edge_fac = nodes.new("ShaderNodeMath")
    right_edge_fac.operation = "MULTIPLY"
    links.new(edge_grazing.outputs["Result"], right_edge_fac.inputs[0])
    links.new(right_bias.outputs["Result"], right_edge_fac.inputs[1])

    # 透過色: 元画像 #928ea9 の彩度を抑えた澄んだシルバーラベンダーへ統一、右内縁は深い青影へ
    trans_color_mix = nodes.new("ShaderNodeMix")
    trans_color_mix.data_type = "RGBA"
    trans_color_mix.inputs["A"].default_value = hex_rgba("#626785")
    trans_color_mix.inputs["B"].default_value = hex_rgba("#16285c")
    links.new(right_edge_fac.outputs["Value"], trans_color_mix.inputs["Factor"])

    trans_tint = nodes.new("ShaderNodeBsdfTransparent")
    links.new(trans_color_mix.outputs["Result"], trans_tint.inputs["Color"])

    # 鏡面反射色: 左上〜正面は白飛びしない柔らかな半透明スカイブルー、右縁は深いクールネイビーへ
    glossy_color_mix = nodes.new("ShaderNodeMix")
    glossy_color_mix.data_type = "RGBA"
    glossy_color_mix.inputs["A"].default_value = hex_rgba("#a8c4eb")
    glossy_color_mix.inputs["B"].default_value = hex_rgba("#162e6e")
    links.new(right_edge_fac.outputs["Value"], glossy_color_mix.inputs["Factor"])

    glossy = nodes.new("ShaderNodeBsdfGlossy")
    glossy.inputs["Roughness"].default_value = 0.095
    links.new(glossy_color_mix.outputs["Result"], glossy.inputs["Color"])

    # 正面中央の反射率を低く抑えて目・頬をくっきり見せ、曲面縁で優雅に反射を立ち上げる
    fresnel_fac = nodes.new("ShaderNodeMapRange")
    fresnel_fac.clamp = True
    fresnel_fac.interpolation_type = "SMOOTHSTEP"
    fresnel_fac.inputs["From Min"].default_value = 0.0
    fresnel_fac.inputs["From Max"].default_value = 1.0
    fresnel_fac.inputs["To Min"].default_value = 0.020
    fresnel_fac.inputs["To Max"].default_value = 0.25
    links.new(layer_weight.outputs["Facing"], fresnel_fac.inputs["Value"])

    mix_glass = nodes.new("ShaderNodeMixShader")
    links.new(fresnel_fac.outputs["Result"], mix_glass.inputs["Fac"])
    links.new(trans_tint.outputs["BSDF"], mix_glass.inputs[1])
    links.new(glossy.outputs["BSDF"], mix_glass.inputs[2])

    # Diffuse 間接光は明るくクリアな透過にしてバイザー上部の暗い影を飛ばす
    light_path = nodes.new("ShaderNodeLightPath")
    trans_diffuse = nodes.new("ShaderNodeBsdfTransparent")
    trans_diffuse.inputs["Color"].default_value = hex_rgba("#dce0f2")

    mix_diffuse = nodes.new("ShaderNodeMixShader")
    links.new(light_path.outputs["Is Diffuse Ray"], mix_diffuse.inputs["Fac"])
    links.new(mix_glass.outputs["Shader"], mix_diffuse.inputs[1])
    links.new(trans_diffuse.outputs["BSDF"], mix_diffuse.inputs[2])

    # Shadow Ray は完全透過にして顔を明るく可愛く保つ
    trans_shadow = nodes.new("ShaderNodeBsdfTransparent")
    trans_shadow.inputs["Color"].default_value = (1.0, 1.0, 1.0, 1.0)

    mix_shadow = nodes.new("ShaderNodeMixShader")
    links.new(light_path.outputs["Is Shadow Ray"], mix_shadow.inputs["Fac"])
    links.new(mix_diffuse.outputs["Shader"], mix_shadow.inputs[1])
    links.new(trans_shadow.outputs["BSDF"], mix_shadow.inputs[2])

    links.new(mix_shadow.outputs["Shader"], output.inputs["Surface"])

    if hasattr(mat, "blend_method"):
        mat.blend_method = "BLEND"
    return mat


def _make_collar_red_material(name: str) -> bpy.types.Material:
    """元画像の優しいサーモンコーラル（#ea6b65 目標）のソフトシリコン調首輪マテリアル。"""
    mat = make_principled_material(
        name,
        "#b42a24",
        roughness=0.46,
        diffuse_roughness=0.22,
        specular_ior=0.22,
        subsurface=0.01,
        subsurface_scale=0.008,
        subsurface_radius=(1.0, 0.24, 0.16),
        coat=0.0,
        sheen=0.02,
        sheen_roughness=0.68,
        sheen_tint_hex="#ffa09a",
    )
    node_tree = _ensure_node_tree(mat)
    nodes = node_tree.nodes
    links = node_tree.links
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
    _add_micro_grain_bump(
        nodes,
        links,
        bsdf,
        scale=620.0,
        detail=5.0,
        roughness=0.68,
        strength=0.020,
        distance=0.0008,
    )
    return mat


def _make_bell_gold_material(name: str) -> bpy.types.Material:
    """暗く濁らず元画像の明るい山吹ゴールド（#d6b30d 系）に華やかに映えるサテンゴールド鈴マテリアル。

    Why not Clearcoat を乗せないか:
    無着色の誘電体クリアコートはラベンダー環境光をそのまま反射して金色をベージュ寄りに白濁させるため、
    コートを排し着色金属反射（Metallic 0.72 + 山吹色 #d8b800）で澄んだ明るいゴールド発色を維持する。
    """
    mat = make_principled_material(
        name,
        "#caa800",
        metallic=0.76,
        roughness=0.28,
        specular_ior=0.35,
        coat=0.0,
    )
    node_tree = _ensure_node_tree(mat)
    nodes = node_tree.nodes
    links = node_tree.links
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")

    tex_coord = nodes.new("ShaderNodeTexCoord")
    noise = nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 360.0
    noise.inputs["Detail"].default_value = 4.0
    noise.inputs["Roughness"].default_value = 0.60

    rough_map = nodes.new("ShaderNodeMapRange")
    rough_map.clamp = True
    rough_map.inputs["From Min"].default_value = 0.25
    rough_map.inputs["From Max"].default_value = 0.75
    rough_map.inputs["To Min"].default_value = 0.265
    rough_map.inputs["To Max"].default_value = 0.295

    links.new(tex_coord.outputs["Object"], noise.inputs["Vector"])
    links.new(noise.outputs["Fac"], rough_map.inputs["Value"])
    links.new(rough_map.outputs["Result"], bsdf.inputs["Roughness"])
    return mat


def _make_mic_foam_material(name: str) -> bpy.types.Material:
    """二層多孔質バンプ＋微細シェーンを備えた極マット黒マイクスポンジマテリアル。"""
    mat = make_principled_material(
        name,
        "#07090e",
        roughness=0.94,
        diffuse_roughness=0.48,
        specular_ior=0.10,
        sheen=0.06,
        sheen_roughness=0.78,
        sheen_tint_hex="#1c202a",
    )
    node_tree = _ensure_node_tree(mat)
    nodes = node_tree.nodes
    links = node_tree.links
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")

    tex_coord = nodes.new("ShaderNodeTexCoord")

    voronoi = nodes.new("ShaderNodeTexVoronoi")
    voronoi.inputs["Scale"].default_value = 680.0
    links.new(tex_coord.outputs["Object"], voronoi.inputs["Vector"])

    noise = nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 420.0
    noise.inputs["Detail"].default_value = 6.0
    noise.inputs["Roughness"].default_value = 0.78
    links.new(tex_coord.outputs["Object"], noise.inputs["Vector"])

    blend_height = nodes.new("ShaderNodeMix")
    blend_height.data_type = "FLOAT"
    blend_height.inputs["Factor"].default_value = 0.45
    links.new(voronoi.outputs["Distance"], blend_height.inputs["A"])
    links.new(noise.outputs["Fac"], blend_height.inputs["B"])

    bump = nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.30
    bump.inputs["Distance"].default_value = 0.0015
    links.new(blend_height.outputs["Result"], bump.inputs["Height"])
    links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


def create_materials() -> dict[str, bpy.types.Material]:
    """宇宙飛行士ブタさん用の全 18 種デザイナーズトイ PBR マテリアルを生成して返す。"""
    return {
        "helmet_cream": _make_helmet_cream_material("Mat_Helmet_Cream"),
        "helmet_inner": make_principled_material(
            "Mat_Helmet_Inner",
            "#8388a8",
            roughness=0.76,
            diffuse_roughness=0.32,
            specular_ior=0.14,
            sheen=0.06,
            sheen_roughness=0.68,
            sheen_tint_hex="#c6cce8",
        ),
        "helmet_seam": make_principled_material(
            "Mat_Helmet_Seam",
            "#0c1428",
            roughness=0.50,
            specular_ior=0.20,
        ),
        "visor_glass": _make_visor_glass_material("Mat_Visor_Glass"),
        "pig_skin": _make_pig_skin_material("Mat_Pig_Skin"),
        "pig_face": _make_pig_face_material("Mat_Pig_Face"),
        "pig_snout": _make_pig_snout_material("Mat_Pig_Snout"),
        "pig_inner_ear": make_principled_material(
            "Mat_Pig_InnerEar",
            "#df7884",
            roughness=0.58,
            diffuse_roughness=0.30,
            specular_ior=0.18,
            subsurface=0.26,
            subsurface_scale=0.016,
            subsurface_radius=(1.0, 0.34, 0.30),
            sheen=0.08,
            sheen_roughness=0.62,
            sheen_tint_hex="#ffc8d0",
        ),
        "pig_hoof": make_principled_material(
            "Mat_Pig_Hoof",
            "#cf7d85",
            roughness=0.40,
            specular_ior=0.32,
            subsurface=0.12,
            subsurface_scale=0.014,
            subsurface_radius=(1.0, 0.38, 0.32),
            coat=0.08,
            coat_roughness=0.30,
        ),
        "ink_navy_gloss": make_principled_material(
            "Mat_Ink_Navy_Gloss",
            "#050e24",
            roughness=0.06,
            specular_ior=0.62,
            coat=0.95,
            coat_roughness=0.025,
        ),
        "ink_navy_matte": make_principled_material(
            "Mat_Ink_Navy_Matte",
            "#0a1634",
            roughness=0.48,
            specular_ior=0.16,
        ),
        "eye_sclera": make_principled_material(
            "Mat_Eye_Sclera",
            "#d8e4f8",
            roughness=0.11,
            coat=0.82,
            coat_roughness=0.05,
            emission_hex="#dce7fc",
            emission_strength=0.06,
        ),
        "eye_highlight": make_principled_material(
            "Mat_Eye_Highlight",
            "#eef4ff",
            roughness=0.03,
            emission_hex="#eef4ff",
            emission_strength=1.25,
        ),
        "collar_red": _make_collar_red_material("Mat_Collar_Red"),
        "bell_gold": _make_bell_gold_material("Mat_Bell_Gold"),
        "bell_slit": make_principled_material(
            "Mat_Bell_Slit",
            "#1c1106",
            metallic=0.20,
            roughness=0.82,
            specular_ior=0.08,
        ),
        "mic_plastic": make_principled_material(
            "Mat_Mic_Plastic",
            "#080a10",
            roughness=0.30,
            specular_ior=0.36,
            coat=0.18,
            coat_roughness=0.16,
        ),
        "mic_foam": _make_mic_foam_material("Mat_Mic_Foam"),
    }


# ---------------------------------------------------------------------------
# Studio World, Softbox Lighting & Camera Environment
# ---------------------------------------------------------------------------


def _build_studio_world(scene: bpy.types.Scene) -> bpy.types.World:
    """AgX 較正済み #a49bc5 パステルラベンダー背景と 360° シルキー環境 IBL ドームを構築する。"""
    world = bpy.data.worlds.new("StudioWorld")
    scene.world = world
    node_tree = _ensure_node_tree(world)
    nodes = node_tree.nodes
    links = node_tree.links
    nodes.clear()

    w_out = nodes.new("ShaderNodeOutputWorld")

    # カメラ直接背景: AgX - Medium High Contrast (exposure=0.0) 下で元画像 #aa9acb (170, 154, 203) に
    # 完全一致するよう実測較正したリニア色値
    bg_cam = nodes.new("ShaderNodeBackground")
    bg_cam.inputs["Color"].default_value = (0.462, 0.246, 0.842, 1.0)
    bg_cam.inputs["Strength"].default_value = 1.0

    # 環境 IBL ドーム（非カメラレイ用）: 360° 全周で丸ドットゼロのシルキーなスタジオグラデーションを提供
    tex_coord = nodes.new("ShaderNodeTexCoord")
    sep_dir = nodes.new("ShaderNodeSeparateXYZ")
    links.new(tex_coord.outputs["Generated"], sep_dir.inputs["Vector"])

    vert_fac = nodes.new("ShaderNodeMapRange")
    vert_fac.clamp = True
    vert_fac.interpolation_type = "SMOOTHSTEP"
    vert_fac.inputs["From Min"].default_value = -0.55
    vert_fac.inputs["From Max"].default_value = 0.72
    vert_fac.inputs["To Min"].default_value = 0.0
    vert_fac.inputs["To Max"].default_value = 1.0
    links.new(sep_dir.outputs["Z"], vert_fac.inputs["Value"])

    dome_base = nodes.new("ShaderNodeMix")
    dome_base.data_type = "RGBA"
    dome_base.inputs["A"].default_value = hex_rgba("#9b93be")
    dome_base.inputs["B"].default_value = hex_rgba("#e6e3f6")
    links.new(vert_fac.outputs["Result"], dome_base.inputs["Factor"])

    # 広い左上方スタジオソフトボックスの環境ローブ（ヘルメットと左肩・金の鈴に滑らかな艶グラデーション）
    key_dir = Vector((-0.56, -0.58, 0.58)).normalized()
    dot_key = nodes.new("ShaderNodeVectorMath")
    dot_key.operation = "DOT_PRODUCT"
    dot_key.inputs[1].default_value = tuple(key_dir)
    links.new(tex_coord.outputs["Generated"], dot_key.inputs[0])

    key_lobe = nodes.new("ShaderNodeMapRange")
    key_lobe.clamp = True
    key_lobe.interpolation_type = "SMOOTHSTEP"
    key_lobe.inputs["From Min"].default_value = 0.35
    key_lobe.inputs["From Max"].default_value = 0.96
    key_lobe.inputs["To Min"].default_value = 0.0
    key_lobe.inputs["To Max"].default_value = 0.62
    links.new(dot_key.outputs["Value"], key_lobe.inputs["Value"])

    dome_with_key = nodes.new("ShaderNodeMix")
    dome_with_key.data_type = "RGBA"
    dome_with_key.inputs["B"].default_value = hex_rgba("#fffaf0")
    links.new(key_lobe.outputs["Result"], dome_with_key.inputs["Factor"])
    links.new(dome_base.outputs["Result"], dome_with_key.inputs["A"])

    # 広い右後方の柔らかクールリム環境ローブ（背面・側面でも均一な高級ソフト反射）
    rim_dir = Vector((0.62, 0.42, 0.66)).normalized()
    dot_rim = nodes.new("ShaderNodeVectorMath")
    dot_rim.operation = "DOT_PRODUCT"
    dot_rim.inputs[1].default_value = tuple(rim_dir)
    links.new(tex_coord.outputs["Generated"], dot_rim.inputs[0])

    rim_lobe = nodes.new("ShaderNodeMapRange")
    rim_lobe.clamp = True
    rim_lobe.interpolation_type = "SMOOTHSTEP"
    rim_lobe.inputs["From Min"].default_value = 0.42
    rim_lobe.inputs["From Max"].default_value = 0.95
    rim_lobe.inputs["To Min"].default_value = 0.0
    rim_lobe.inputs["To Max"].default_value = 0.40
    links.new(dot_rim.outputs["Value"], rim_lobe.inputs["Value"])

    dome_final = nodes.new("ShaderNodeMix")
    dome_final.data_type = "RGBA"
    dome_final.inputs["B"].default_value = hex_rgba("#dce4fc")
    links.new(rim_lobe.outputs["Result"], dome_final.inputs["Factor"])
    links.new(dome_with_key.outputs["Result"], dome_final.inputs["A"])

    bg_env = nodes.new("ShaderNodeBackground")
    bg_env.inputs["Strength"].default_value = 0.36
    links.new(dome_final.outputs["Result"], bg_env.inputs["Color"])

    light_path = nodes.new("ShaderNodeLightPath")
    mix_bg = nodes.new("ShaderNodeMixShader")
    links.new(light_path.outputs["Is Camera Ray"], mix_bg.inputs["Fac"])
    links.new(bg_env.outputs["Background"], mix_bg.inputs[1])
    links.new(bg_cam.outputs["Background"], mix_bg.inputs[2])
    links.new(mix_bg.outputs["Shader"], w_out.inputs["Surface"])
    return world


def _apply_feathered_softbox_nodes(
    light_data: bpy.types.AreaLight,
    color_hex: str,
) -> None:
    """矩形エリアライトの外周を楕円 SMOOTHSTEP でフェードさせ、硬いエッジのない反射を作る。"""
    node_tree = _ensure_node_tree(light_data)
    nodes = node_tree.nodes
    links = node_tree.links
    nodes.clear()

    out = nodes.new("ShaderNodeOutputLight")
    emission = nodes.new("ShaderNodeEmission")
    emission.inputs["Color"].default_value = hex_rgba(color_hex)

    geom = nodes.new("ShaderNodeNewGeometry")
    delta = nodes.new("ShaderNodeVectorMath")
    delta.operation = "SUBTRACT"
    delta.inputs[1].default_value = (0.5, 0.5, 0.0)
    links.new(geom.outputs["Parametric"], delta.inputs[0])

    dist = nodes.new("ShaderNodeVectorMath")
    dist.operation = "LENGTH"
    links.new(delta.outputs["Vector"], dist.inputs[0])

    feather = nodes.new("ShaderNodeMapRange")
    feather.clamp = True
    feather.interpolation_type = "SMOOTHSTEP"
    feather.inputs["From Min"].default_value = 0.06
    feather.inputs["From Max"].default_value = 0.49
    feather.inputs["To Min"].default_value = 1.0
    feather.inputs["To Max"].default_value = 0.0
    links.new(dist.outputs["Value"], feather.inputs["Value"])

    links.new(feather.outputs["Result"], emission.inputs["Strength"])
    links.new(emission.outputs["Emission"], out.inputs["Surface"])


def _add_rect_softbox(
    studio_col: bpy.types.Collection,
    name: str,
    location: tuple[float, float, float],
    target: tuple[float, float, float],
    *,
    energy: float,
    size_x: float,
    size_y: float,
    color_hex: str,
    spread_deg: float = 115.0,
    roll_deg: float = 0.0,
    feathered: bool = False,
    visible_glossy: bool = False,
    visible_diffuse: bool = True,
    visible_shadow: bool = True,
) -> bpy.types.Object:
    """指定ターゲットを狙う矩形スタジオソフトボックスを作成する。"""
    ldata = bpy.data.lights.new(name=name, type="AREA")
    ldata.shape = "RECTANGLE"
    ldata.size = size_x
    ldata.size_y = size_y
    ldata.energy = energy
    ldata.color = hex_rgba(color_hex)[:3]
    if hasattr(ldata, "spread"):
        ldata.spread = math.radians(spread_deg)

    if feathered:
        _apply_feathered_softbox_nodes(ldata, color_hex)

    lobj = bpy.data.objects.new(name=name, object_data=ldata)
    lobj.location = Vector(location)
    direction = Vector(target) - Vector(location)
    track_quat = direction.to_track_quat("-Z", "Y")
    has_roll = abs(roll_deg) > 1e-6
    if has_roll:
        roll_quat = Quaternion((0.0, 0.0, 1.0), math.radians(roll_deg))
        track_quat = track_quat @ roll_quat
    lobj.rotation_euler = track_quat.to_euler()

    lobj.visible_glossy = visible_glossy
    lobj.visible_diffuse = visible_diffuse
    lobj.visible_shadow = visible_shadow
    studio_col.objects.link(lobj)
    return lobj


def _aim_camera(
    cam_obj: bpy.types.Object,
    cam_pos: tuple[float, float, float],
    target_pos: tuple[float, float, float],
    lens: float,
) -> None:
    """カメラの位置・注視点・焦点距離を設定する。"""
    cam_obj.data.lens = lens
    cam_obj.location = Vector(cam_pos)
    direction = Vector(target_pos) - Vector(cam_pos)
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


HERO_34_CAMERA = ((-1.18, -2.32, 0.65), (-0.02, 0.0, 0.53), 76.0)
HERO_PORTRAIT_CAMERA = ((0.0, -2.18, 0.645), (0.0, 0.0, 0.640), 85.0)


def setup_studio_environment(studio_col: bpy.types.Collection) -> bpy.types.Object:
    """Cycles Metal GPU・AgX・#a49bc5 ラベンダー背景・ソフトスタジオ照明・カメラを構築する。"""
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "GPU"
    scene.cycles.samples = 48
    scene.cycles.use_denoising = True
    scene.cycles.max_bounces = 10
    scene.cycles.diffuse_bounces = 6
    scene.cycles.glossy_bounces = 6
    scene.cycles.transmission_bounces = 8
    scene.cycles.transparent_max_bounces = 10

    cycles_addon = bpy.context.preferences.addons.get("cycles")
    if cycles_addon is not None:
        cp = cycles_addon.preferences
        cp.compute_device_type = "METAL"
        cp.get_devices()
        for dev in cp.devices:
            dev.use = dev.type == "METAL"

    scene.view_settings.view_transform = "AgX"
    for preferred_look in (
        "AgX - Medium High Contrast",
        "AgX - Punchy",
        "AgX - Base Contrast",
    ):
        try:
            scene.view_settings.look = preferred_look
            break
        except TypeError:
            continue
    scene.view_settings.exposure = 0.0

    _build_studio_world(scene)

    # 足元にふんわり柔らかな接地影だけを受ける無限大 Shadow Catcher フロア（背景に水平線を一切出さない）
    bpy.ops.mesh.primitive_circle_add(
        vertices=64,
        radius=12.0,
        fill_type="NGON",
        location=(0.0, 0.0, 0.0),
    )
    floor = bpy.context.active_object
    floor.name = "Studio_ShadowFloor"
    floor.is_shadow_catcher = True
    floor_mat = make_principled_material(
        "Studio_FloorMat",
        "#a8a0c8",
        roughness=1.0,
        specular_ior=0.0,
    )
    floor.data.materials.append(floor_mat)
    for col in list(floor.users_collection):
        col.objects.unlink(floor)
    studio_col.objects.link(floor)

    # 1. メイン大型ソフトボックス（立体感ある造形モデリング＋柔らか接地影。丸ドット反射防止で glossy オフ）
    _add_rect_softbox(
        studio_col,
        "KeyLight_Softbox",
        (-1.85, -1.65, 2.25),
        (0.0, 0.0, 0.58),
        energy=102.0,
        size_x=2.00,
        size_y=2.55,
        color_hex="#fff8ee",
        spread_deg=88.0,
        visible_glossy=False,
    )

    # 2. バイザー左上隅の柔らかな半透明スカイブルー斜めカーブ艶専用フェザードストリップ（白飛び回避）
    _add_rect_softbox(
        studio_col,
        "VisorHighlight_Strip",
        (-1.74, -1.42, 2.18),
        (-0.160, -0.22, 0.825),
        energy=19.0,
        size_x=0.24,
        size_y=1.48,
        color_hex="#9ec0f4",
        spread_deg=78.0,
        roll_deg=46.0,
        feathered=True,
        visible_glossy=True,
        visible_diffuse=False,
        visible_shadow=False,
    )

    # 3. 右側からのクールパステルラップフィル（立体的な明暗差を残しつつ影を澄んだラベンダーへ）
    _add_rect_softbox(
        studio_col,
        "FillLight_Right",
        (2.15, -1.35, 1.05),
        (0.0, 0.0, 0.56),
        energy=38.0,
        size_x=2.00,
        size_y=2.20,
        color_hex="#dde5ff",
        spread_deg=110.0,
        visible_glossy=False,
    )

    # 4. 後ろ上方からのルミナス・リムライト（輪郭と耳・尻尾の SSS を美しく際立たせつつ鏡面ドット無し）
    _add_rect_softbox(
        studio_col,
        "RimLight_BackTop",
        (0.30, 2.10, 1.88),
        (0.0, 0.0, 0.64),
        energy=78.0,
        size_x=2.40,
        size_y=1.10,
        color_hex="#fff3fa",
        spread_deg=100.0,
        visible_glossy=False,
    )

    # 5. 顔専用ソフトフロントフィル（やや高めからバイザー上部の暗い影を飛ばし、元画像の均一ラベンダーグレーへ）
    _add_rect_softbox(
        studio_col,
        "FaceFill_Front",
        (0.0, -1.65, 0.90),
        (0.0, 0.0, 0.76),
        energy=20.0,
        size_x=0.72,
        size_y=0.42,
        color_hex="#eef2ff",
        spread_deg=95.0,
        visible_glossy=False,
    )

    # 6. 床面からの優しいペールラベンダー反射バウンス（顎下・お腹の影を柔らかく持ち上げる）
    _add_rect_softbox(
        studio_col,
        "BounceLight_Under",
        (0.0, -1.10, -0.35),
        (0.0, 0.0, 0.45),
        energy=13.0,
        size_x=1.90,
        size_y=1.90,
        color_hex="#efe3f8",
        spread_deg=125.0,
        visible_glossy=False,
        visible_shadow=False,
    )

    cam_data = bpy.data.cameras.new("StudioCamera")
    cam_obj = bpy.data.objects.new("StudioCamera", cam_data)
    _aim_camera(cam_obj, *HERO_34_CAMERA)
    studio_col.objects.link(cam_obj)
    scene.camera = cam_obj
    return cam_obj


# ---------------------------------------------------------------------------
# Showcase & Turnaround Rendering
# ---------------------------------------------------------------------------


def render_showcase_views(
    out_dir: str | Path,
    *,
    resolution: tuple[int, int] = (960, 960),
    samples: int = 48,
    hero_resolution: tuple[int, int] = (1440, 1440),
    hero_samples: int = 128,
) -> dict[str, list[str]]:
    """360度ターンアラウンド 8 視点と高解像度ヒーローショット 2 視点をレンダリングする。"""
    output_path = Path(out_dir)
    output_path.mkdir(parents=True, exist_ok=True)

    scene = bpy.context.scene
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"

    cam_obj = scene.camera
    if cam_obj is None:
        raise RuntimeError("StudioCamera がシーンに設定されていません。")

    turnaround_views: list[
        tuple[str, tuple[float, float, float], tuple[float, float, float], float]
    ] = [
        ("01_portrait_front", *HERO_PORTRAIT_CAMERA),
        ("02_full_front", (0.0, -2.65, 0.58), (0.0, 0.0, 0.53), 74.0),
        ("03_front_right_34", (1.70, -2.04, 0.68), (0.0, 0.0, 0.53), 74.0),
        ("04_front_left_34", (-1.70, -2.04, 0.68), (0.0, 0.0, 0.53), 74.0),
        ("05_side_left", (-2.65, 0.0, 0.58), (0.0, 0.0, 0.53), 74.0),
        ("06_side_right", (2.65, 0.0, 0.58), (0.0, 0.0, 0.53), 74.0),
        ("07_back", (0.0, 2.65, 0.60), (0.0, 0.0, 0.53), 74.0),
        ("08_top_34", (-1.42, -1.75, 1.88), (0.0, 0.0, 0.54), 70.0),
    ]

    hero_views: list[tuple[str, tuple[float, float, float], tuple[float, float, float], float]] = [
        ("hero_portrait", *HERO_PORTRAIT_CAMERA),
        ("hero_34_left", *HERO_34_CAMERA),
    ]

    scene.render.resolution_x = resolution[0]
    scene.render.resolution_y = resolution[1]
    scene.cycles.samples = samples

    turnaround_paths: list[str] = []
    for stem, cam_pos, target_pos, lens in turnaround_views:
        _aim_camera(cam_obj, cam_pos, target_pos, lens)
        filepath = output_path / f"{stem}.png"
        scene.render.filepath = str(filepath)
        bpy.ops.render.render(write_still=True)
        turnaround_paths.append(str(filepath))

    scene.render.resolution_x = hero_resolution[0]
    scene.render.resolution_y = hero_resolution[1]
    scene.cycles.samples = hero_samples

    hero_paths: list[str] = []
    for stem, cam_pos, target_pos, lens in hero_views:
        _aim_camera(cam_obj, cam_pos, target_pos, lens)
        filepath = output_path / f"{stem}.png"
        scene.render.filepath = str(filepath)
        bpy.ops.render.render(write_still=True)
        hero_paths.append(str(filepath))

    # 最終カメラを可愛く映える 3/4 ヒーローアングルに戻す
    _aim_camera(cam_obj, *HERO_34_CAMERA)

    return {
        "turnaround": turnaround_paths,
        "hero": hero_paths,
    }
