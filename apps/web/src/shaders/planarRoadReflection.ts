import * as THREE from "three";
import { getGraphicsQualityPreset } from "../core/graphicsQuality";
import type { GraphicsQuality } from "../types";
import { resolvePostProcessRenderTargetType } from "./postProcessUtils";
import type { AtmosphericSky } from "./skyShader";

/**
 * 路面 1 平面 Planar Reflection 専用の Three.js レイヤー番号。
 * - Layer 0: メインカメラ通常描画（全オブジェクト既定）
 * - Layer 2: 路面平面反射パス描画対象（空・建築物・1階店舗・街灯・信号・街路樹・車両・電車など）
 *
 * Why 専用レイヤーで反射対象を絞るか:
 * 路面・歩道・地形・航空写真地表・路面標示・マンホール・雨粒・屋上設備・微細歩道プロップを
 * 反射カメラから構造的に除外することで、(1) 反射パスのドローコールを大幅に削減し、
 * (2) 反射マップをサンプルする路面マテリアル自身が反射パスで描かれることによる
 * WebGL2 フィードバックループ（GL_INVALID_OPERATION）と二重描画を完全に防止するため。
 */
export const PLANAR_REFLECTION_LAYER = 2;

/** 路面湿潤度がこの値以下の晴天・乾燥状態では平面反射パスを完全スキップし、GPU/CPU コストを 0 に保つ */
export const PLANAR_REFLECTION_WETNESS_THRESHOLD = 0.02;

/** 反射パス中の空ボリュメトリック雲レイマーチング上限ステップ数（半解像度水たまり向けに軽量化） */
export const PLANAR_REFLECTION_CLOUD_MAX_MARCH_STEPS = 4;

/** 反射カメラの最小テクスチャ寸法（極小リサイズやゼロ割りを防止） */
const MIN_REFLECTION_RT_SIZE = 32;

/**
 * 濡れ路面・水たまり PBR 係数の実測ベース SSOT 定数テーブル（PR6）。
 *
 * 【実測光学根拠（Lekner & Dorf 1988 / 多孔質アスファルト・石材の湿潤反射モデル）】
 * - Albedo 暗化: 多孔質舗装の空隙が水（IOR = 1.333）で満たされると内部多重散乱・吸収が増え、
 *   拡散反射率はおおむね 30〜50% 低下する（乗算係数 0.50〜0.70）。
 *   旧実装では JapaneseRoadMaterial 0.38×0.18（合計 93% 暗化）、PuddleMaterial 0.36×0.18（93.5% 暗化）と
 *   過度に黒潰れしており、逆に WetRoadMaterial は 0.72（28% 暗化）とやや浅かった。
 * - Roughness: 湿りアスファルトは薄膜水膜でも粗骨材の凹凸が残るため 0.30〜0.50（実測 0.34〜0.42）、
 *   水たまり内部は微風さざ波・降雨波紋・濁りによる広がりを含め 0.05〜0.15（雨上がり 0.07〜0.08、降雨時 0.11〜0.12）。
 *   旧実装（水たまり 0.015〜0.02、湿り 0.24〜0.26）は非物理な完全鏡面化・プラスチック光沢を生んでいた。
 * - Metalness: 水は誘電体（dielectric, F0 ≈ 0.02）であり金属ではないため、旧実装の 0.84〜0.86 / 0.40 を撤廃し
 *   0.04 へ正規化。鏡面反射は Schlick フレネル（F0 = 0.02）と実景 Planar Reflection + PMREM IBL で表現する。
 */
export const WET_ROAD_PBR_COEFFICIENTS = {
  wetRoad: {
    /** 濡れによる diffuse albedo 乗算係数（0.58 = 42% 暗化。目安 30〜50% 暗化） */
    albedoDarkenMultiplier: 0.58,
    /** 湿りアスファルトの roughness（目安 0.30〜0.50） */
    dampRoughness: 0.38,
    /** 水たまり内部の roughness（目安 0.05〜0.15） */
    puddleRoughness: 0.09,
    /** 水たまり内部の誘電体 metalness（非金属水膜） */
    puddleMetalness: 0.04,
  },
  japaneseRoad: {
    /** 湿りアスファルトの diffuse albedo 乗算係数（0.56 = 44% 暗化。目安 30〜50% 暗化） */
    dampAlbedoMultiplier: 0.56,
    /** 水たまり内部での追加 albedo 減衰（0.56 × 0.84 ≈ 0.47 = 合計 53% 暗化） */
    puddleAdditionalAlbedoMultiplier: 0.84,
    /** 水際メニスカス縁の追加暗化率（14%） */
    meniscusDarken: 0.14,
    /** 湿りアスファルト（非水たまり部）の roughness（目安 0.30〜0.50） */
    dampRoughness: 0.36,
    /** 静止/雨上がり水たまりの基準 roughness（降雨リップル時に +0.04 で最大 0.11。目安 0.05〜0.15） */
    puddleRoughnessBase: 0.07,
    puddleRoughnessRippleBoost: 0.04,
    /** 水たまり内部の誘電体 metalness（非金属水膜） */
    puddleMetalness: 0.04,
  },
  puddleMaterial: {
    /** 歩道・広場の一般湿潤 diffuse albedo 乗算係数（0.62 = 38% 暗化。目安 30〜50% 暗化） */
    dampAlbedoMultiplier: 0.62,
    /** 水たまり濡れ縁での追加暗化乗算係数（0.62 × 0.86 ≈ 0.53 = 合計 47% 暗化） */
    wetEdgeAdditionalMultiplier: 0.86,
    /** 水たまり内部での追加暗化乗算係数（合計約 50% 暗化） */
    puddleAdditionalAlbedoMultiplier: 0.85,
    /** 水際メニスカス縁の追加暗化率（12%） */
    meniscusDarken: 0.12,
    /** 湿り舗装（非水たまり部）の roughness（目安 0.30〜0.50） */
    dampRoughness: 0.38,
    /** 水たまり内部の基準 roughness（降雨リップル時に +0.04 で最大 0.12。目安 0.05〜0.15） */
    puddleRoughnessBase: 0.08,
    puddleRoughnessRippleBoost: 0.04,
    /** 水たまり内部の誘電体 metalness（非金属水膜） */
    puddleMetalness: 0.04,
  },
  plateauRoad: {
    /** MVT 道路の濡れ albedo 乗算係数（0.60 = 40% 暗化。目安 30〜50% 暗化） */
    wetAlbedoMultiplier: 0.6,
    carriagewayWetRoughness: 0.36,
    lod1WetRoughness: 0.4,
    sidewalkWetRoughness: 0.44,
    islandWetRoughness: 0.46,
  },
} as const;

export interface SharedPlanarReflectionUniforms {
  uPlanarReflectionMap: { value: THREE.Texture };
  uPlanarReflectionMatrix: { value: THREE.Matrix4 };
  uPlanarReflectionStrength: { value: number };
  uPlanarReflectionPlaneY: { value: number };
  uPlanarReflectionMaxHeightDelta: { value: number };
  uPlanarReflectionTexelSize: { value: THREE.Vector2 };
}

function createDummyPlanarReflectionTexture(): THREE.DataTexture {
  const data = new Uint8Array([0, 0, 0, 255]);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  tex.name = "PlanarRoadReflection.DummyBlack1x1";
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

const SHARED_DUMMY_REFLECTION_TEXTURE = createDummyPlanarReflectionTexture();

/**
 * 全路面・水たまり系マテリアル（`JapaneseRoadMaterial` / `PuddleMaterial` / `WetRoadMaterial`）が
 * 単一の 1 平面反射レンダーターゲットをゼロコピー共有するためのユニフォーム束。
 * 晴天・乾燥時や Low プリセット時は `uPlanarReflectionStrength = 0.0` となりシェーダー側で即時スキップされる。
 */
export const SHARED_PLANAR_REFLECTION_UNIFORMS: SharedPlanarReflectionUniforms = {
  uPlanarReflectionMap: { value: SHARED_DUMMY_REFLECTION_TEXTURE },
  uPlanarReflectionMatrix: { value: new THREE.Matrix4() },
  uPlanarReflectionStrength: { value: 0.0 },
  uPlanarReflectionPlaneY: { value: 0.0 },
  uPlanarReflectionMaxHeightDelta: { value: 3.2 },
  uPlanarReflectionTexelSize: { value: new THREE.Vector2(1 / 512, 1 / 256) },
};

/**
 * 路面・歩道・水たまりマテリアル共通の Planar Reflection サンプリング GLSL ヘルパー。
 * - `uPlanarReflectionMatrix * vec4(worldPos, 1.0)` で単一平面の鏡映カメラ射影 UV を復元し、
 *   雨滴リップル傾斜 `rippleGradXZ` で UV を摂動させて水面揺らぎを表現する。
 * - 水たまり内部はシャープに、湿潤アスファルト膜（`blurRadius > 0`）は 4 タップソフトサンプリングで
 *   roughness に応じた柔らかな街灯・ネオン映り込みを得る。
 * - 渋谷等の起伏斜面で単一平面高さ `uPlanarReflectionPlaneY` から大きく離れた遠方路面は
 *   `heightFade` で滑らかにフェードさせ、浮いた偽反射や継ぎ目を防ぐ。
 */
export const PLANAR_ROAD_REFLECTION_GLSL_HELPERS = /* glsl */ `
uniform sampler2D uPlanarReflectionMap;
uniform mat4 uPlanarReflectionMatrix;
uniform float uPlanarReflectionStrength;
uniform float uPlanarReflectionPlaneY;
uniform float uPlanarReflectionMaxHeightDelta;
uniform vec2 uPlanarReflectionTexelSize;

vec4 samplePlanarRoadReflection(
  vec3 worldPos,
  vec2 rippleGradXZ,
  float distortScale,
  float blurPixels,
  float camDist
) {
  if (uPlanarReflectionStrength <= 0.001) {
    return vec4(0.0);
  }
  vec4 projCoord = uPlanarReflectionMatrix * vec4(worldPos, 1.0);
  if (projCoord.w <= 0.0001) {
    return vec4(0.0);
  }
  vec2 baseUv = projCoord.xy / projCoord.w;
  float distAtten = 1.0 - smoothstep(25.0, 130.0, camDist);
  vec2 distortedUv = baseUv + rippleGradXZ * distortScale * (0.25 + 0.75 * distAtten);
  vec2 clampedUv = clamp(distortedUv, vec2(0.002), vec2(0.998));

  // 画面端での途切れを防ぐソフトエッジマスク
  vec2 edgeDist = min(baseUv, vec2(1.0) - baseUv);
  float uvEdgeFade = smoothstep(0.0, 0.065, min(edgeDist.x, edgeDist.y));

  // 単一反射平面の高さズレ減衰（丸の内は全領域 1.0、渋谷の急坂遠方のみ IBL へ自然移行）
  float heightDelta = abs(worldPos.y - uPlanarReflectionPlaneY);
  float heightFade = 1.0 - smoothstep(0.65, max(1.2, uPlanarReflectionMaxHeightDelta), heightDelta);
  float weight = clamp(uPlanarReflectionStrength, 0.0, 1.0) * uvEdgeFade * heightFade;
  if (weight <= 0.001) {
    return vec4(0.0);
  }

  vec3 sampledColor;
  if (blurPixels > 0.25) {
    vec2 stepUv = uPlanarReflectionTexelSize * blurPixels;
    vec3 c0 = texture2D(uPlanarReflectionMap, clamp(clampedUv + vec2( stepUv.x,  stepUv.y), vec2(0.002), vec2(0.998))).rgb;
    vec3 c1 = texture2D(uPlanarReflectionMap, clamp(clampedUv + vec2(-stepUv.x,  stepUv.y), vec2(0.002), vec2(0.998))).rgb;
    vec3 c2 = texture2D(uPlanarReflectionMap, clamp(clampedUv + vec2( stepUv.x, -stepUv.y), vec2(0.002), vec2(0.998))).rgb;
    vec3 c3 = texture2D(uPlanarReflectionMap, clamp(clampedUv + vec2(-stepUv.x, -stepUv.y), vec2(0.002), vec2(0.998))).rgb;
    sampledColor = (c0 + c1 + c2 + c3) * 0.25;
  } else {
    sampledColor = texture2D(uPlanarReflectionMap, clampedUv).rgb;
  }

  // 極端な HDR スパイクによる白点エイリアシングを抑えつつ信号・ヘッドライトの HDR 輝度を保持
  sampledColor = clamp(sampledColor, vec3(0.0), vec3(6.0));
  return vec4(sampledColor, weight);
}
`;

export function bindSharedPlanarReflectionUniforms(
  uniforms: Record<string, THREE.IUniform | { value: unknown }>,
): void {
  uniforms.uPlanarReflectionMap = SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMap;
  uniforms.uPlanarReflectionMatrix = SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMatrix;
  uniforms.uPlanarReflectionStrength = SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionStrength;
  uniforms.uPlanarReflectionPlaneY = SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionPlaneY;
  uniforms.uPlanarReflectionMaxHeightDelta =
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMaxHeightDelta;
  uniforms.uPlanarReflectionTexelSize =
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionTexelSize;
}

/** 反射パスでサブツリーごと除外するグループ／オブジェクト名（地面・雨粒・微細プロップ・車内ミラー等） */
const EXCLUDED_SUBTREE_NAMES = new Set<string>([
  "RainParticles",
  "RainSplashParticles",
  "VolumetricCloudDome",
  "GsiAerialGroundSystem",
  "PlateauRoadNetworkStreamerRoot",
  "PlateauVectorDataSystemRoot",
  "JapaneseRoadSurfaceSystemGroup",
  "RoadSurfacePropsInstancedBatch",
  "JapaneseRooftopPropsSystem",
  "JapaneseStreetPropsSystem",
  "UrbanStreetscapeSystem",
  "RoadBarrierInstancedBatch",
  "RoadBarrierGroup",
  "RoadUtilityInstancedBatch",
  "StreetFurnitureInstancedBatch",
  "BlenderGuardrailGlbInstance",
  "GuardrailRoot",
  "SignBackMountingRibs",
  "DelineatorFoot",
  "SteeringColumnAssembly",
  "TurnSignalStalk_R",
  "TurnSignalStalk_L",
  "InstrumentClusterGroup",
  "ElectroShifterGroup",
  "VehicleContactShadow",
  "HeadlightBeamConeGroup",
  "RearviewMirror",
  "SideMirror_L",
  "SideMirror_R",
  "CenterLineGroup",
  "LaneDividersGroup",
  "ShoulderLinesGroup",
  "CrosswalkGroup",
  "CrosswalkDiamondGroup",
  "StopTextGroup",
  "ZebraZoneGroup",
  "IntersectionMarkings",
  "SidewalkTactileWarningGroup",
  "JunctionSidewalkConnectors",
  "LaneDebugOverlay",
  "CityWideGroundMesh",
  "ShibuyaTerrainMesh",
  "CurvedRoadway_Asphalt",
]);

const EXCLUDED_NAME_PREFIXES: readonly string[] = [
  "RuleDrivenRoadMarkings_",
  "LaneArrowGroup_",
  "SpeedMarkingGroup_",
  "StraightSidewalk_",
  "StraightCurb_",
  "StraightLGutter_",
  "StraightCatchBasins_",
  "StraightMarking_",
  "StraightCentralMedian_",
  "CurvedSidewalk_",
  "CurvedCurb_",
  "CurvedLGutter_",
  "CurvedCatchBasins_",
  "CurvedTactileWarning_",
  "CurvedMarking_",
  "CurvedCrosswalk_",
  "CurvedStopLine_",
  "CurvedChevron_",
  "CurvedCentralMedian_",
  "IntersectionLGutter",
  "IntersectionCurb",
  "IntersectionCatchBasin",
  "IntersectionTactile",
  "CenterLine_",
  "LaneDivider_",
  "ShoulderLine_",
  "CrosswalkStripe",
  "StopLine_",
  "ZebraZone_",
  "LaneArrow_",
  "SpeedMarking_",
  "OverheadCatenaryWires_",
  "RoadManhole",
  "RoadGrating",
  "BrailleWarningPad",
  "Guardrail",
  "JapaneseGuardrailSlot",
  "Tree_Guard_Mesh",
  "CantileverSaddleBracket",
  "GantryUpperBeam",
  "GantryLowerBeam",
  "GantryColumn_",
  // 信号機は点灯中のみ可視化される発光グロー (VehicleLampGlow_* / ArrowSignalGlow / TrafficSignalActiveLight) に絞り、
  // 常時可視の支柱・箱・バイザー・3色消灯レンズ等を除外してドローコールを約 95% 削減する
  "TrafficSignalPole",
  "TrafficPoleBaseFlange",
  "TrafficControllerCabinet",
  "JunctionBox",
  "ArmUpperPipe",
  "ArmLowerPipe",
  "ArmArchStrut",
  "VehicleLamp_",
  "VehicleVisor_",
  "ArrowSignalLens",
  "PedSignalArm",
  "PedBicycleHeaderPlate",
  "PedPushButton",
  "PedLamp_",
  "SignalPushButton",
  "SignalIntersectionPlate",
  "IntersectionNamePlate",
  "RoadSignPole",
];

/** 信号機サブツリー内で路面反射に採用する発光メッシュ名プレフィックス */
const SIGNAL_GLOW_INCLUDE_PREFIXES: readonly string[] = [
  "VehicleLampGlow_",
  "ArrowSignalGlow",
  "TrafficSignalActiveLight",
];

function isSignalGlowMeshName(name: string): boolean {
  for (let i = 0; i < SIGNAL_GLOW_INCLUDE_PREFIXES.length; i += 1) {
    if (name.startsWith(SIGNAL_GLOW_INCLUDE_PREFIXES[i]!)) {
      return true;
    }
  }
  return false;
}

/** 反射マップ自身をサンプルするため反射パス描画を禁止するマテリアル cacheKey プレフィックス */
const SELF_REFLECTING_OR_SURFACE_CACHE_PREFIXES: readonly string[] = [
  "japanese-road-mat-",
  "puddle-planar-mirror-",
  "wet-road-",
  "water-surface-",
];

function isExcludedName(name: string): boolean {
  const isEmptyName = name.length === 0;
  if (isEmptyName) {
    return false;
  }
  if (EXCLUDED_SUBTREE_NAMES.has(name)) {
    return true;
  }
  for (let i = 0; i < EXCLUDED_NAME_PREFIXES.length; i += 1) {
    if (name.startsWith(EXCLUDED_NAME_PREFIXES[i]!)) {
      return true;
    }
  }
  return false;
}

function isSelfReflectingOrSurfaceMaterial(material: THREE.Material | null | undefined): boolean {
  if (!material) {
    return false;
  }
  if (material.userData?.skipInPlanarReflection === true) {
    return true;
  }
  const cacheKey =
    typeof material.customProgramCacheKey === "function" ? material.customProgramCacheKey() : "";
  for (let i = 0; i < SELF_REFLECTING_OR_SURFACE_CACHE_PREFIXES.length; i += 1) {
    if (cacheKey.startsWith(SELF_REFLECTING_OR_SURFACE_CACHE_PREFIXES[i]!)) {
      return true;
    }
  }
  // 相模湾カスタム ShaderMaterial（EnoshimaOceanMaterial）も除外
  const shaderMat = material as THREE.ShaderMaterial;
  if (shaderMat.isShaderMaterial && shaderMat.uniforms?.uShoreZ && shaderMat.uniforms?.uDeepColor) {
    return true;
  }
  return false;
}

/**
 * 任意の Object3D が路面平面反射パスの描画対象レイヤー（`PLANAR_REFLECTION_LAYER`）に属するべきか判定する。
 * - 地面・路面・歩道・水面・雨粒・微細路面プロップ・接触影・架空電線は除外
 * - 空・建築物・1階店舗・街灯・信号・街路樹・車両・電車・大型構造物は採用
 */
export function isPlanarReflectionEligibleObject(obj: THREE.Object3D): boolean {
  if (obj.userData?.skipInPlanarReflection === true) {
    return false;
  }
  if (obj.name === "AtmosphericSkyDome") {
    return true;
  }
  if (isExcludedName(obj.name)) {
    return false;
  }
  const isPureRoadInfra =
    obj.userData?.isRoadInfrastructure === true && obj.userData?.isLargeStructure !== true;
  if (isPureRoadInfra) {
    return false;
  }

  // 信号灯器本体（VehicleSignalHead / ArrowSignalSubUnit）やガントリー細部の無名ボディは除外し、発光グロー・看板面のみ残す
  const parentName = obj.parent?.name ?? "";
  const isUnnamedSignalHousingPart =
    obj.name.length === 0 &&
    (parentName === "VehicleSignalHead" ||
      parentName === "ArrowSignalSubUnit" ||
      parentName === "OverheadGuideSignGantry" ||
      parentName.startsWith("GantryColumn_"));
  if (isUnnamedSignalHousingPart) {
    return false;
  }

  // 道路セグメント配下の無名路面パーツ・デカール（路面標示や縁石等）を除外しつつ、
  // 案内板や照明・信号等の名前付き上部構造は維持する
  const isUnnamedRoadSubPart =
    Boolean(obj.userData?.roadName) && obj.name.length === 0 && !obj.userData?.isLargeStructure;
  if (isUnnamedRoadSubPart) {
    return false;
  }

  const renderable = obj as THREE.Mesh;
  const rawMaterial = renderable.material;
  if (!rawMaterial) {
    return false;
  }
  if (Array.isArray(rawMaterial)) {
    for (let i = 0; i < rawMaterial.length; i += 1) {
      if (isSelfReflectingOrSurfaceMaterial(rawMaterial[i])) {
        return false;
      }
    }
    return true;
  }
  if (isSelfReflectingOrSurfaceMaterial(rawMaterial)) {
    return false;
  }
  return true;
}

export interface PlanarRoadReflectionRenderParams {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  quality: GraphicsQuality;
  wetness: number;
  /** 単一反射平面のワールド Y 座標 [m]（車両/カメラ直下の路面標高。丸の内=0.0、渋谷=DEM標高） */
  planeY?: number;
  /** 反射パス中に雲ステップを一時軽量化するためのスカイドーム参照（任意） */
  sky?: AtmosphericSky | null;
  /** 反射パス中のみ一時的に除外するオブジェクト（例: コックピット視点時の自車グループ） */
  excludeObjects?: readonly THREE.Object3D[];
}

export interface PlanarRoadReflectionDiagnostics {
  enabledByPreset: boolean;
  userEnabled: boolean;
  activeLastFrame: boolean;
  quality: GraphicsQuality;
  resolutionScale: number;
  renderTargetWidth: number;
  renderTargetHeight: number;
  maxFar: number;
  planeY: number;
  lastWetness: number;
  lastDrawCalls: number;
  lastTriangles: number;
  lastRenderCpuMs: number;
  classifiedEligibleCount: number;
  classifiedExcludedCount: number;
  skippedDryFrames: number;
  renderedFrames: number;
}

const BIAS_TEXTURE_MATRIX = new THREE.Matrix4().set(
  0.5,
  0.0,
  0.0,
  0.5,
  0.0,
  0.5,
  0.0,
  0.5,
  0.0,
  0.0,
  0.5,
  0.5,
  0.0,
  0.0,
  0.0,
  1.0,
);

/**
 * 路面 1 平面 Planar Reflection コントローラー（`three/addons/objects/Reflector.js` 数学モデル準拠）。
 *
 * 【責務・設計原則】
 * 1. **1 平面＋既存水たまりマスク**: 複数高さの水たまりを個別 Reflector にせず、
 *    現在路面標高 `planeY` の 1 平面のみを半解像度（High）/ 1/4 解像度（Medium）で 1 回描画し、
 *    共有ユニフォーム `SHARED_PLANAR_REFLECTION_UNIFORMS` 経由で `JapaneseRoadMaterial` /
 *    `PuddleMaterial` / `WetRoadMaterial` の水たまりマスクへブレンドする。
 * 2. **Lengyel Oblique Near-Plane Clipping**: 鏡映カメラの `projectionMatrix` 第 3 行を
 *    斜めクリップ面で置換し、反射平面より下のジオメトリをハードウェア深度クリップで確実に除外する。
 * 3. **レイヤー絞り込み＆晴天ゼロコスト**: `PLANAR_REFLECTION_LAYER` へ空・建物・1階・街灯・信号・
 *    街路樹・車両のみを増分登録し、地面・雨粒・微細プロップを描画しない。
 *    `wetness <= 0.02` または `Low` プリセットでは RT 生成・シーン走査・描画をすべてバイパスする。
 * 4. **SSR 不採用の設計整合**: 画面外の上空・高層ビル・信号機を完全に映せ、運転中の視線移動で
 *    画面端欠損が起きない Planar Reflection のみを採用する。
 */
export class PlanarRoadReflectionController {
  public readonly reflectionCamera: THREE.PerspectiveCamera;
  public readonly textureMatrix: THREE.Matrix4;

  private readonly rtType: THREE.TextureDataType;
  private readonly clipBias: number;
  private renderTarget: THREE.WebGLRenderTarget | null = null;
  private baseWidth: number;
  private baseHeight: number;
  private quality: GraphicsQuality;
  private userEnabled = true;
  private activeLastFrame = false;
  private lastPlaneY = 0.0;
  private lastWetness = 0.0;
  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private lastRenderCpuMs = 0;
  private skippedDryFrames = 0;
  private renderedFrames = 0;
  private isDisposed = false;

  // レイヤー自動分類キャッシュ（新規追加オブジェクトのみ増分判定）
  private classifiedObjects = new WeakSet<THREE.Object3D>();
  private classifiedEligibleCount = 0;
  private classifiedExcludedCount = 0;
  private lastLayerSyncFrame = -999;
  private lastSceneChildCount = -1;
  private cachedSceneRef: THREE.Scene | null = null;

  // 毎フレームの GC 回避用ワーク領域
  private readonly planeNormal = new THREE.Vector3(0, 1, 0);
  private readonly planePoint = new THREE.Vector3();
  private readonly cameraWorldPos = new THREE.Vector3();
  private readonly rotationMatrix = new THREE.Matrix4();
  private readonly lookAtPosition = new THREE.Vector3();
  private readonly viewVec = new THREE.Vector3();
  private readonly targetVec = new THREE.Vector3();
  private readonly reflectorPlane = new THREE.Plane();
  private readonly clipPlane = new THREE.Vector4();
  private readonly clipQ = new THREE.Vector4();
  private readonly hiddenExcludeBuffer: THREE.Object3D[] = [];
  private readonly cachedPrunableSubtrees: THREE.Object3D[] = [];
  private cachedPruneSceneRef: THREE.Scene | null = null;
  private cachedPruneSignature = -1;

  constructor(
    renderer: THREE.WebGLRenderer,
    baseWidth: number,
    baseHeight: number,
    initialQuality: GraphicsQuality = "high",
    clipBias = 0.003,
  ) {
    this.baseWidth = Math.max(1, Math.round(baseWidth));
    this.baseHeight = Math.max(1, Math.round(baseHeight));
    this.quality = initialQuality;
    this.clipBias = clipBias;
    this.rtType = resolvePostProcessRenderTargetType(renderer);
    this.reflectionCamera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 260);
    this.reflectionCamera.layers.set(PLANAR_REFLECTION_LAYER);
    this.textureMatrix = new THREE.Matrix4();
  }

  public isEnabledByPreset(quality: GraphicsQuality = this.quality): boolean {
    const preset = getGraphicsQualityPreset(quality);
    return preset.planarReflectionEnabled && preset.planarReflectionScale > 0;
  }

  public isEffectivelyEnabled(quality: GraphicsQuality = this.quality): boolean {
    return this.userEnabled && this.isEnabledByPreset(quality);
  }

  public setUserEnabled(enabled: boolean): void {
    this.userEnabled = enabled;
    if (!enabled) {
      this.deactivate();
    }
  }

  public isUserEnabled(): boolean {
    return this.userEnabled;
  }

  public setQuality(quality: GraphicsQuality, baseWidth?: number, baseHeight?: number): void {
    this.quality = quality;
    if (baseWidth !== undefined) {
      this.baseWidth = Math.max(1, Math.round(baseWidth));
    }
    if (baseHeight !== undefined) {
      this.baseHeight = Math.max(1, Math.round(baseHeight));
    }
    if (!this.isEffectivelyEnabled(quality)) {
      this.deactivate();
      return;
    }
    if (this.renderTarget) {
      const dims = this.computeReflectionDimensions(quality);
      if (this.renderTarget.width !== dims.width || this.renderTarget.height !== dims.height) {
        this.renderTarget.setSize(dims.width, dims.height);
        SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionTexelSize.value.set(
          1 / dims.width,
          1 / dims.height,
        );
      }
    }
  }

  public setSize(baseWidth: number, baseHeight: number, quality?: GraphicsQuality): void {
    this.setQuality(quality ?? this.quality, baseWidth, baseHeight);
  }

  public getRenderTarget(): THREE.WebGLRenderTarget | null {
    return this.renderTarget;
  }

  public computeReflectionDimensions(quality: GraphicsQuality = this.quality): {
    width: number;
    height: number;
  } {
    const preset = getGraphicsQualityPreset(quality);
    const scale = THREE.MathUtils.clamp(preset.planarReflectionScale, 0, 1);
    if (scale <= 0) {
      return { width: 0, height: 0 };
    }
    return {
      width: Math.max(MIN_REFLECTION_RT_SIZE, Math.round(this.baseWidth * scale)),
      height: Math.max(MIN_REFLECTION_RT_SIZE, Math.round(this.baseHeight * scale)),
    };
  }

  /**
   * 反射を非アクティブ化し、共有ユニフォームを安全な初期状態へ戻す（晴天・乾燥・Low 時）。
   */
  public deactivate(): void {
    this.activeLastFrame = false;
    this.lastDrawCalls = 0;
    this.lastTriangles = 0;
    this.lastRenderCpuMs = 0;
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMap.value = SHARED_DUMMY_REFLECTION_TEXTURE;
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionStrength.value = 0.0;
  }

  /**
   * 反射対象レイヤー (`PLANAR_REFLECTION_LAYER`) の増分分類を即時同期する。
   * 既に判定済みのオブジェクトは `WeakSet` でスキップするため、定常フレームの CPU 負荷は極小。
   */
  public syncReflectionLayers(scene: THREE.Scene, forceFullRescan = false): void {
    if (forceFullRescan || this.cachedSceneRef !== scene) {
      this.classifiedObjects = new WeakSet<THREE.Object3D>();
      this.classifiedEligibleCount = 0;
      this.classifiedExcludedCount = 0;
      this.cachedSceneRef = scene;
    }

    const visit = (node: THREE.Object3D, insideSignalGroup: boolean): void => {
      const isSignalGlow = insideSignalGroup && isSignalGlowMeshName(node.name);
      if (!node.visible && !isSignalGlow) {
        return;
      }
      if (node.userData?.skipInPlanarReflection === true || isExcludedName(node.name)) {
        return;
      }

      const nextInsideSignalGroup = insideSignalGroup || node.name === "JapaneseTrafficSignalGroup";
      const isRenderable = Boolean(
        (node as THREE.Mesh).isMesh ||
        (node as THREE.Line).isLine ||
        (node as THREE.Points).isPoints ||
        (node as THREE.Sprite).isSprite,
      );
      if (isRenderable && !this.classifiedObjects.has(node)) {
        this.classifiedObjects.add(node);
        const eligible = nextInsideSignalGroup
          ? isSignalGlowMeshName(node.name)
          : isPlanarReflectionEligibleObject(node);
        if (eligible) {
          node.layers.enable(PLANAR_REFLECTION_LAYER);
          this.classifiedEligibleCount += 1;
        } else {
          node.layers.disable(PLANAR_REFLECTION_LAYER);
          this.classifiedExcludedCount += 1;
        }
      }

      const children = node.children;
      for (let i = 0; i < children.length; i += 1) {
        visit(children[i]!, nextInsideSignalGroup);
      }
    };

    visit(scene, false);
    this.lastSceneChildCount = scene.children.length;
  }

  /**
   * 鏡映カメラ行列・射影テクスチャ行列・Oblique Near-Plane Clipping 行列を算出する（純粋計算メソッド）。
   * - カメラが反射平面以下 (`cameraY <= planeY + 0.05`) の場合は `false` を返してスキップする。
   */
  public updateReflectionCamera(
    camera: THREE.PerspectiveCamera,
    planeY: number,
    maxFar: number,
  ): boolean {
    camera.updateMatrixWorld();
    this.cameraWorldPos.setFromMatrixPosition(camera.matrixWorld);

    const isBelowOrOnPlane = this.cameraWorldPos.y <= planeY + 0.05;
    if (isBelowOrOnPlane) {
      return false;
    }

    this.planeNormal.set(0, 1, 0);
    this.planePoint.set(this.cameraWorldPos.x, planeY, this.cameraWorldPos.z);

    // 1. カメラ位置を水平反射平面 y = planeY で鏡映（Reflector.js 準拠）
    this.viewVec.subVectors(this.planePoint, this.cameraWorldPos);
    this.viewVec.reflect(this.planeNormal).negate();
    this.viewVec.add(this.planePoint);

    // 2. 視線ターゲットを鏡映
    this.rotationMatrix.extractRotation(camera.matrixWorld);
    this.lookAtPosition.set(0, 0, -1).applyMatrix4(this.rotationMatrix).add(this.cameraWorldPos);
    this.targetVec.subVectors(this.planePoint, this.lookAtPosition);
    this.targetVec.reflect(this.planeNormal).negate();
    this.targetVec.add(this.planePoint);

    // 3. 反射カメラ姿勢を構築（up も鏡映することで右手系 det=+1 を維持し背面カリング破綻を防ぐ）
    this.reflectionCamera.position.copy(this.viewVec);
    this.reflectionCamera.up
      .set(0, 1, 0)
      .applyMatrix4(this.rotationMatrix)
      .reflect(this.planeNormal);
    this.reflectionCamera.lookAt(this.targetVec);

    const effectiveFar = Math.max(camera.near + 10, Math.min(camera.far, maxFar));
    this.reflectionCamera.fov = camera.fov;
    this.reflectionCamera.aspect = camera.aspect;
    this.reflectionCamera.near = camera.near;
    this.reflectionCamera.far = effectiveFar;
    this.reflectionCamera.zoom = camera.zoom;
    if (camera.view) {
      this.reflectionCamera.view = { ...camera.view };
    } else {
      this.reflectionCamera.view = null;
    }
    this.reflectionCamera.updateProjectionMatrix();
    this.reflectionCamera.updateMatrixWorld();

    // viewOffset（斜めフラスタム等）の水平鏡像反転（Reflector.js 準拠）
    this.reflectionCamera.projectionMatrix.elements[8] *= -1;
    this.reflectionCamera.projectionMatrix.elements[12] *= -1;

    // 4. ワールド座標 → 反射テクスチャ射影 UV 変換行列を構築（Oblique クリップ前）
    this.textureMatrix.copy(BIAS_TEXTURE_MATRIX);
    this.textureMatrix.multiply(this.reflectionCamera.projectionMatrix);
    this.textureMatrix.multiply(this.reflectionCamera.matrixWorldInverse);

    // 5. Lengyel Oblique Near-Plane Clipping（反射平面より下のジオメトリを深度クリップ）
    // Reference: http://www.terathon.com/lengyel/Lengyel-Oblique.pdf
    this.reflectorPlane.setFromNormalAndCoplanarPoint(this.planeNormal, this.planePoint);
    this.reflectorPlane.applyMatrix4(this.reflectionCamera.matrixWorldInverse);
    this.clipPlane.set(
      this.reflectorPlane.normal.x,
      this.reflectorPlane.normal.y,
      this.reflectorPlane.normal.z,
      this.reflectorPlane.constant,
    );

    const proj = this.reflectionCamera.projectionMatrix;
    this.clipQ.x = (Math.sign(this.clipPlane.x) + proj.elements[8]) / proj.elements[0];
    this.clipQ.y = (Math.sign(this.clipPlane.y) + proj.elements[9]) / proj.elements[5];
    this.clipQ.z = -1.0;
    this.clipQ.w = (1.0 + proj.elements[10]) / proj.elements[14];

    const dotQ = this.clipPlane.dot(this.clipQ);
    if (Math.abs(dotQ) > 1e-6) {
      this.clipPlane.multiplyScalar(2.0 / dotQ);
      proj.elements[2] = this.clipPlane.x;
      proj.elements[6] = this.clipPlane.y;
      proj.elements[10] = this.clipPlane.z + 1.0 - this.clipBias;
      proj.elements[14] = this.clipPlane.w;
      this.reflectionCamera.projectionMatrixInverse.copy(proj).invert();
    }

    return true;
  }

  /**
   * 1 フレーム分の路面 1 平面反射をオフスクリーンレンダーターゲットへ描画する。
   * - 晴天・乾燥 (`wetness <= 0.02`) または品質プリセット OFF (`Low`) のときは即座に返却し、コスト 0 を保証する。
   */
  public render(params: PlanarRoadReflectionRenderParams): boolean {
    if (this.isDisposed) {
      return false;
    }

    const { renderer, scene, camera, quality, wetness, sky, excludeObjects } = params;
    const safeWetness = Number.isFinite(wetness) ? THREE.MathUtils.clamp(wetness, 0, 1) : 0;
    this.quality = quality;
    this.lastWetness = safeWetness;

    const shouldSkipForDry = safeWetness <= PLANAR_REFLECTION_WETNESS_THRESHOLD;
    const shouldSkipForQuality = !this.isEffectivelyEnabled(quality);
    if (shouldSkipForDry || shouldSkipForQuality) {
      if (shouldSkipForDry) {
        this.skippedDryFrames += 1;
      }
      this.deactivate();
      return false;
    }

    const preset = getGraphicsQualityPreset(quality);
    const planeY = Number.isFinite(params.planeY) ? (params.planeY as number) : 0.0;
    this.lastPlaneY = planeY;

    const isCameraValid = this.updateReflectionCamera(
      camera,
      planeY,
      preset.planarReflectionMaxFar,
    );
    if (!isCameraValid) {
      this.deactivate();
      return false;
    }

    // 遅延確保（晴天乾燥しか経験しないセッションでは VRAM 0 バイト）
    const rt = this.ensureRenderTarget(quality);
    if (!rt) {
      this.deactivate();
      return false;
    }

    // 非同期 GLB やストリーミングタイル追加に追従して 12 フレームごと（またはシーン変化時）に増分分類
    const shouldSyncLayers =
      this.cachedSceneRef !== scene ||
      this.lastSceneChildCount !== scene.children.length ||
      this.renderedFrames - this.lastLayerSyncFrame >= 12;
    if (shouldSyncLayers) {
      this.syncReflectionLayers(scene);
      this.lastLayerSyncFrame = this.renderedFrames;
    }

    const startCpuMs = typeof performance !== "undefined" ? performance.now() : 0;
    const prevRenderTarget = renderer.getRenderTarget();
    const hasShadowMap = renderer.shadowMap !== undefined;
    const prevShadowAutoUpdate = hasShadowMap ? renderer.shadowMap.autoUpdate : false;
    const hasXr = renderer.xr !== undefined;
    const prevXrEnabled = hasXr ? renderer.xr.enabled : false;
    const prevDepthMask = renderer.state?.buffers?.depth !== undefined;

    // 反射パス中は共有ユニフォームを必ずダミーへ切り替えて WebGL2 フィードバックループを構造的に根絶
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMap.value = SHARED_DUMMY_REFLECTION_TEXTURE;
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionStrength.value = 0.0;

    // コックピット時の自車および反射対象外の巨大サブツリーを一時非表示にし、
    // Three.js WebGLRenderer.projectObject() の全シーン走査 CPU コストを大幅に削減する
    this.refreshPrunableSubtreeCacheIfNeeded(scene);
    this.hiddenExcludeBuffer.length = 0;
    for (let i = 0; i < this.cachedPrunableSubtrees.length; i += 1) {
      const obj = this.cachedPrunableSubtrees[i]!;
      if (obj.visible) {
        obj.visible = false;
        this.hiddenExcludeBuffer.push(obj);
      }
    }
    if (excludeObjects) {
      for (let i = 0; i < excludeObjects.length; i += 1) {
        const obj = excludeObjects[i];
        if (obj && obj.visible) {
          obj.visible = false;
          this.hiddenExcludeBuffer.push(obj);
        }
      }
    }

    // スカイドームのボリュメトリック雲ステップを反射パス中だけ軽量化（半解像度では視覚差ほぼゼロ）
    const skyMarchUniform = sky?.material?.uniforms?.uCloudMarchSteps;
    const skySunUniform = sky?.material?.uniforms?.uCloudSunSteps;
    const prevSkyMarchSteps =
      skyMarchUniform && typeof skyMarchUniform.value === "number" ? skyMarchUniform.value : null;
    const prevSkySunSteps =
      skySunUniform && typeof skySunUniform.value === "number" ? skySunUniform.value : null;
    if (skyMarchUniform && prevSkyMarchSteps !== null) {
      skyMarchUniform.value = Math.min(prevSkyMarchSteps, PLANAR_REFLECTION_CLOUD_MAX_MARCH_STEPS);
    }
    if (skySunUniform && prevSkySunSteps !== null) {
      skySunUniform.value = 0;
    }

    const info = renderer.info;
    const infoRender = info?.render;
    const isAutoResetInfo = info?.autoReset !== false;
    const callsBefore = infoRender?.calls ?? 0;
    const trianglesBefore = infoRender?.triangles ?? 0;

    try {
      if (hasXr) {
        renderer.xr.enabled = false;
      }
      if (hasShadowMap) {
        renderer.shadowMap.autoUpdate = false;
      }

      renderer.setRenderTarget(rt);
      if (prevDepthMask) {
        renderer.state.buffers.depth.setMask(true);
      }
      if (renderer.autoClear === false) {
        renderer.clear();
      }
      renderer.render(scene, this.reflectionCamera);
    } finally {
      for (let i = 0; i < this.hiddenExcludeBuffer.length; i += 1) {
        this.hiddenExcludeBuffer[i]!.visible = true;
      }
      this.hiddenExcludeBuffer.length = 0;

      if (skyMarchUniform && prevSkyMarchSteps !== null) {
        skyMarchUniform.value = prevSkyMarchSteps;
      }
      if (skySunUniform && prevSkySunSteps !== null) {
        skySunUniform.value = prevSkySunSteps;
      }
      if (hasXr) {
        renderer.xr.enabled = prevXrEnabled;
      }
      if (hasShadowMap) {
        renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;
      }
      renderer.setRenderTarget(prevRenderTarget);
    }

    const callsAfter = infoRender?.calls ?? callsBefore;
    const trianglesAfter = infoRender?.triangles ?? trianglesBefore;
    this.lastDrawCalls = isAutoResetInfo
      ? Math.max(0, callsAfter)
      : Math.max(0, callsAfter - callsBefore);
    this.lastTriangles = isAutoResetInfo
      ? Math.max(0, trianglesAfter)
      : Math.max(0, trianglesAfter - trianglesBefore);
    this.lastRenderCpuMs =
      typeof performance !== "undefined"
        ? Math.max(0, Number((performance.now() - startCpuMs).toFixed(3)))
        : 0;
    this.renderedFrames += 1;
    this.activeLastFrame = true;

    // 濡れ度に応じたスムーズ立ち上げ（wetness 0.02..0.18 で 0→1 へ滑らか接続）
    const wetnessStrength = THREE.MathUtils.smoothstep(safeWetness, 0.02, 0.18);
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMap.value = rt.texture;
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionMatrix.value.copy(this.textureMatrix);
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionStrength.value = wetnessStrength;
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionPlaneY.value = planeY;
    SHARED_PLANAR_REFLECTION_UNIFORMS.uPlanarReflectionTexelSize.value.set(
      1 / rt.width,
      1 / rt.height,
    );

    return true;
  }

  public getDiagnostics(): PlanarRoadReflectionDiagnostics {
    const preset = getGraphicsQualityPreset(this.quality);
    return {
      enabledByPreset: this.isEnabledByPreset(this.quality),
      userEnabled: this.userEnabled,
      activeLastFrame: this.activeLastFrame,
      quality: this.quality,
      resolutionScale: preset.planarReflectionScale,
      renderTargetWidth: this.renderTarget?.width ?? 0,
      renderTargetHeight: this.renderTarget?.height ?? 0,
      maxFar: preset.planarReflectionMaxFar,
      planeY: this.lastPlaneY,
      lastWetness: this.lastWetness,
      lastDrawCalls: this.lastDrawCalls,
      lastTriangles: this.lastTriangles,
      lastRenderCpuMs: this.lastRenderCpuMs,
      classifiedEligibleCount: this.classifiedEligibleCount,
      classifiedExcludedCount: this.classifiedExcludedCount,
      skippedDryFrames: this.skippedDryFrames,
      renderedFrames: this.renderedFrames,
    };
  }

  public dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    this.deactivate();
    if (this.renderTarget) {
      this.renderTarget.dispose();
      this.renderTarget = null;
    }
    this.cachedSceneRef = null;
    this.cachedPruneSceneRef = null;
    this.cachedPrunableSubtrees.length = 0;
    this.hiddenExcludeBuffer.length = 0;
  }

  /**
   * 反射対象が一切含まれないトップレベルおよび 1 段下（cityMap.group 直下等）の
   * 巨大サブツリーをキャッシュし、反射パス中のみ `visible = false` で枝刈りできるようにする。
   */
  private refreshPrunableSubtreeCacheIfNeeded(scene: THREE.Scene): void {
    let signature = scene.children.length;
    for (let i = 0; i < scene.children.length; i += 1) {
      signature = (signature * 31 + scene.children[i]!.children.length) | 0;
    }
    const isCacheValid =
      this.cachedPruneSceneRef === scene && this.cachedPruneSignature === signature;
    if (isCacheValid) {
      return;
    }
    this.cachedPruneSceneRef = scene;
    this.cachedPruneSignature = signature;
    this.cachedPrunableSubtrees.length = 0;

    for (let i = 0; i < scene.children.length; i += 1) {
      const top = scene.children[i]!;
      if (top.userData?.skipInPlanarReflection === true || isExcludedName(top.name)) {
        this.cachedPrunableSubtrees.push(top);
        continue;
      }
      const subChildren = top.children;
      for (let j = 0; j < subChildren.length; j += 1) {
        const sub = subChildren[j]!;
        if (sub.userData?.skipInPlanarReflection === true || isExcludedName(sub.name)) {
          this.cachedPrunableSubtrees.push(sub);
        }
      }
    }
  }

  private ensureRenderTarget(quality: GraphicsQuality): THREE.WebGLRenderTarget | null {
    const dims = this.computeReflectionDimensions(quality);
    if (dims.width <= 0 || dims.height <= 0) {
      return null;
    }
    if (!this.renderTarget) {
      // Why samples: 0 + HalfFloatType か:
      // 反射は半解像度/1/4解像度で水たまり波紋歪みと合わせてサンプルするため MSAA の恩恵より帯域節約が大きく、
      // HalfFloat により信号機・ヘッドライト・ネオンの Linear HDR 輝度をクリップせず保持できる。
      this.renderTarget = new THREE.WebGLRenderTarget(dims.width, dims.height, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: this.rtType,
        samples: 0,
        depthBuffer: true,
        stencilBuffer: false,
      });
      this.renderTarget.texture.name = "PlanarRoadReflection.ColorRT";
      this.renderTarget.texture.colorSpace = THREE.NoColorSpace;
      this.renderTarget.texture.generateMipmaps = false;
    } else if (this.renderTarget.width !== dims.width || this.renderTarget.height !== dims.height) {
      this.renderTarget.setSize(dims.width, dims.height);
    }
    return this.renderTarget;
  }
}
