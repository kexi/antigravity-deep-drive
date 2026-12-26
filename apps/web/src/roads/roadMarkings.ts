import * as THREE from "three";
import {
  configureSharpTexture,
  createHiResCanvas2D,
  SHARP_JP_FONT_FAMILY,
} from "../textures/canvasTextureUtils";
import { Procedural3DTextureGenerator } from "../textures/procedural3DTexture";
import type { GraphicsQuality } from "../types";
import {
  attachMarkingWearAttribute,
  createJapaneseStopTextTexture,
  packMarkingWearTuple,
  ROAD_MARKING_WEATHERING_GLSL_HELPERS,
  sampleMarkingWearAt,
  setRoadWeatheringGraphicsQuality,
  setRoadWeatheringRainWetness,
  SHARED_ROAD_WEATHERING_UNIFORMS,
} from "./japaneseRoadWeathering";
import { JAPANESE_ROAD_LAW_SPEC, resolveStopLineWidth } from "./lanes/japaneseRoadLawSpec";
import type { LaneArrowType } from "./lanes/laneSchema";
import { japaneseRoadRuleEngine, type IntersectionRulePlan, type RoadRulePlan } from "./rules";

export type RoadMarking3DTextureVariant =
  | "white-paint"
  | "yellow-paint"
  | "braille"
  | "braille-guidance";

export type RoadLaneArrowType = LaneArrowType;

export interface RoadLaneSpec {
  laneIndex: number;
  direction: "inbound" | "oncoming";
  centerX: number;
  width: number;
  innerBoundaryX: number;
  outerBoundaryX: number;
  arrowType: RoadLaneArrowType;
  rotationY: number;
}

export interface RoadLaneLayout {
  lanesPerDirection: number;
  laneWidth: number;
  carriagewayWidth: number;
  halfCarriagewayWidth: number;
  centerLineWidth: number;
  laneDividerOffsets: number[];
  shoulderLineOffsets: [number, number];
  lanes: RoadLaneSpec[];
  crosswalkExcludeZRanges: Array<[number, number]>;
  centerLineExcludeZRanges: Array<[number, number]>;
  inboundNoLaneChangeZRanges: Array<[number, number]>;
  oncomingNoLaneChangeZRanges: Array<[number, number]>;
}

/**
 * 道路セグメントの車線構造（各車線の中心X座標・境界線X座標・進行方向矢印種別）および
 * 横断歩道・停止線・導流帯との非重複除外Z区間（excludeZRanges）を構造的に算出する。
 * Why 車線レイアウトと横断歩道除外区間を一元計算するか:
 * 車線境界線（白破線）・中央線（黄実線/白破線）・路肩外側線・進行方向矢印・予告ダイヤ（◇）・速度標示が
 * 横断歩道や停止線と重なるのを構造的にゼロにし、3D 道路網・2D 道路プレビュー・車載ナビで一貫した車線構造を共有するため。
 */
export function computeRoadLaneLayout(config: {
  lanesPerDirection: number;
  laneWidth: number;
  length: number;
  medianWidth?: number;
  crosswalkZPositions?: ReadonlyArray<number>;
  zebraZoneZRanges?: ReadonlyArray<readonly [number, number]>;
  segmentEndExclusionBuffer?: number;
  crosswalkExclusionHalfSpan?: number;
}): RoadLaneLayout {
  const safeLanes = Math.max(1, Math.floor(config.lanesPerDirection));
  const safeLaneWidth = Math.max(2.5, config.laneWidth);
  const safeMedianWidth = Math.max(0, config.medianWidth ?? 0);
  const crosswalkPositions = [...(config.crosswalkZPositions ?? [])];
  const zebraZones = (config.zebraZoneZRanges ?? []).map(([z0, z1]) => {
    const lo = Math.min(z0, z1);
    const hi = Math.max(z0, z1);
    return {
      centerPosM: (lo + hi) * 0.5,
      lengthM: Math.max(0.5, hi - lo),
      widthM: 0.75,
    };
  });

  const { plan } = japaneseRoadRuleEngine.evaluateRoad({
    roadId: "lane-layout",
    geometryKind: "straight",
    lengthM: Math.max(1.0, config.length),
    lanesPerDirection: safeLanes,
    laneWidthM: safeLaneWidth,
    medianWidthM: safeMedianWidth,
    hasCrosswalks: crosswalkPositions.length > 0,
    crosswalkPositionsM: crosswalkPositions,
    zebraZones: zebraZones.length > 0 ? zebraZones : undefined,
    segmentEndExclusionBufferM: Math.max(0, config.segmentEndExclusionBuffer ?? 1.5),
    crosswalkExclusionHalfSpanM: Math.max(4.5, config.crosswalkExclusionHalfSpan ?? 5.2),
  });

  // 明示的に渡された zebraZoneZRanges をそのまま中央線除外区間へ反映（端点マージン互換維持）
  const centerLineExcludeZRanges: Array<[number, number]> = [...plan.crosswalkExcludeRanges];
  for (const [zMin, zMax] of config.zebraZoneZRanges ?? []) {
    centerLineExcludeZRanges.push([Math.min(zMin, zMax), Math.max(zMin, zMax)]);
  }

  return {
    lanesPerDirection: plan.lanesPerDirection,
    laneWidth: plan.laneWidthM,
    carriagewayWidth: plan.carriagewayWidthM,
    halfCarriagewayWidth: plan.halfCarriagewayWidthM,
    centerLineWidth: JAPANESE_ROAD_LAW_SPEC.centerLine.arterialWidthM,
    laneDividerOffsets: plan.laneDividerOffsetsM,
    shoulderLineOffsets: plan.shoulderLine.offsetsM,
    lanes: plan.lanes.map((lane) => ({
      laneIndex: lane.laneIndex,
      direction: lane.direction,
      centerX: lane.centerX,
      width: lane.widthM,
      innerBoundaryX: lane.innerBoundaryX,
      outerBoundaryX: lane.outerBoundaryX,
      arrowType: lane.arrowType,
      rotationY: lane.rotationY,
    })),
    crosswalkExcludeZRanges: plan.crosswalkExcludeRanges,
    centerLineExcludeZRanges,
    inboundNoLaneChangeZRanges: plan.noLaneChange.inboundRanges,
    oncomingNoLaneChangeZRanges: plan.noLaneChange.oncomingRanges,
  };
}

/**
 * 日本の道路標示（路面ペイント）ジェネレーター
 * 国土交通省 道路標識、区画線及び道路標示に関する命令 準拠
 */
export class RoadMarkings {
  private whitePaintMat: THREE.MeshStandardMaterial;
  private yellowPaintMat: THREE.MeshStandardMaterial;
  private brailleTileMat: THREE.MeshStandardMaterial;
  private brailleGuidanceMat: THREE.MeshStandardMaterial;
  private speedLimitMatCache = new Map<number, THREE.MeshStandardMaterial>();
  private stopTextMatCache: THREE.MeshStandardMaterial | null = null;

  public static setGraphicsQuality(quality: GraphicsQuality): void {
    setRoadWeatheringGraphicsQuality(quality);
  }

  public static setRainWetness(wetness: number): void {
    setRoadWeatheringRainWetness(wetness);
  }

  constructor() {
    // Why not: polygonOffset を設定しないと、同一平面付近の路面や交差標示同士でカメラ俯角が浅いときに
    // 深度バッファの量子化誤差による Z ファイティング（チラつき・縞模様）が発生するため、polygonOffset で手前へバイアスする。
    // また JIS K 5665 路面標示用塗料（ガラスビーズ混入）の再帰反射輝度を emissive で担保し、
    // 濡れたアスファルト路面や浅い俯角でも白線・黄線が黒いシルエットにならず鮮明に視認できるようにする。
    // side: THREE.DoubleSide により急勾配・曲線リボンでもカリングによる白線消失を防止する。
    this.whitePaintMat = new THREE.MeshStandardMaterial({
      name: "RoadMarking_WhitePaint",
      color: 0xf4f6f8,
      emissive: 0xdce2e8,
      emissiveIntensity: 0.34,
      roughness: 0.5,
      metalness: 0.08,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    this.applyRoadMarking3DTexture(this.whitePaintMat, "white-paint");

    this.yellowPaintMat = new THREE.MeshStandardMaterial({
      name: "RoadMarking_YellowPaint",
      color: 0xefa114, // 日本の道路規制標示オレンジイエロー（経年退色前の基準色）
      emissive: 0xe69512,
      emissiveIntensity: 0.34,
      roughness: 0.52,
      metalness: 0.08,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    this.applyRoadMarking3DTexture(this.yellowPaintMat, "yellow-paint");

    this.brailleTileMat = new THREE.MeshStandardMaterial({
      name: "RoadMarking_BrailleTile",
      color: 0xe8b50c, // 点字警告ブロック警戒色イエロー（JIS T 9251 点状）
      emissive: 0xd9a20b,
      emissiveIntensity: 0.24,
      roughness: 0.6,
      metalness: 0.08,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.applyRoadMarking3DTexture(this.brailleTileMat, "braille");

    this.brailleGuidanceMat = new THREE.MeshStandardMaterial({
      name: "RoadMarking_BrailleGuidanceTile",
      color: 0xe8b50c, // 点字誘導ブロック警戒色イエロー（JIS T 9251 線状4本凸リブ）
      emissive: 0xd9a20b,
      emissiveIntensity: 0.22,
      roughness: 0.6,
      metalness: 0.08,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.applyRoadMarking3DTexture(this.brailleGuidanceMat, "braille-guidance");
  }

  /**
   * 道路標示ペイント（白線・黄線・点状/線状点字ブロック）へ 3D ボリュームテクスチャ（sampler3D）および
   * シード付き個体差摩耗・退色・剥離シェーダーを注入する。
   * How:
   * - 頂点属性 `aMarkingWear` (wear, fade, categoryCode, seedPhase) により共有マテリアル・ドローコール増加ゼロのまま、
   *   横断歩道ストライプ 1 本・破線 1 本・センターライン区間・止まれ文字ごとに異なる摩耗・退色を与える。
   * - 不透明白線/黄線の重度剥離箇所は砕石粒スケールで `discard` し、下地の本物のアスファルト（PR5 macro/detail・雨天水たまり）を露出させる。
   *   Why not 不透明メッシュを暗いグレーに塗るか: 逆光や雨天反射時に路面より暗い黒筋シルエットになるため。
   * - 点字ブロックは JIS T 9251 準拠の点状（5×5 ドーム突起）と線状（4 本平行凸リブ）をモード分岐で立体表現する。
   */
  public applyRoadMarking3DTexture(
    material: THREE.MeshStandardMaterial,
    variant: RoadMarking3DTextureVariant,
  ): void {
    const volumeTex = Procedural3DTextureGenerator.getSharedRoadMarkingProp3DTexture(32);
    const isBrailleWarning = variant === "braille";
    const isBrailleGuidance = variant === "braille-guidance";
    const isYellow = variant === "yellow-paint";
    const variantCode = isBrailleGuidance ? 3 : isBrailleWarning ? 2 : isYellow ? 1 : 0;
    const isTransparentMarking = Boolean(material.transparent);

    material.userData.uRoadPropVolumeTex = volumeTex;
    material.userData.roadMarkingVariant = variant;
    material.userData.hasJapaneseRoadWeathering = true;
    material.customProgramCacheKey = () => "road-marking-3d-unified-v5";

    material.onBeforeCompile = (shader) => {
      shader.uniforms.uRoadPropVolumeTex = { value: volumeTex };
      shader.uniforms.uMarkingVariant = { value: variantCode };
      shader.uniforms.uMarkingIsTransparent = { value: isTransparentMarking ? 1.0 : 0.0 };
      shader.uniforms.uMarkingWearQuality = SHARED_ROAD_WEATHERING_UNIFORMS.uMarkingWearQuality;
      shader.uniforms.uMarkingWearSeed = SHARED_ROAD_WEATHERING_UNIFORMS.uMarkingWearSeed;
      shader.uniforms.uRoadMarkingRainWetness =
        SHARED_ROAD_WEATHERING_UNIFORMS.uRoadMarkingRainWetness;

      shader.vertexShader = shader.vertexShader.replace(
        "#include <common>",
        `#include <common>
attribute vec4 aMarkingWear;
varying vec3 vMarkingWorldPos;
varying vec3 vMarkingLocalPos;
varying vec2 vMarkingUv;
varying vec4 vMarkingWear;`,
      );

      shader.vertexShader = shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
vMarkingLocalPos = position;
vMarkingWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
vMarkingUv = uv;
vMarkingWear = aMarkingWear;`,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <common>",
        `#include <common>
precision highp sampler3D;
uniform sampler3D uRoadPropVolumeTex;
uniform int uMarkingVariant;
uniform float uMarkingIsTransparent;
uniform float uMarkingWearQuality;
uniform float uMarkingWearSeed;
uniform float uRoadMarkingRainWetness;
varying vec3 vMarkingWorldPos;
varying vec3 vMarkingLocalPos;
varying vec2 vMarkingUv;
varying vec4 vMarkingWear;
${ROAD_MARKING_WEATHERING_GLSL_HELPERS}`,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <color_fragment>",
        `#include <color_fragment>
float markCamDist = length(cameraPosition - vMarkingWorldPos);
vec4 markVoxFine = vec4(0.5);
vec4 markVoxMacro = vec4(0.5);
float glassBeadSignal = 0.5;
float paintFilmMask = 0.5;
float beadSparkle = 0.0;
float markEffectiveWear = 0.25;
float markEffectiveFade = 0.20;
vec2 tactileBumpGrad = vec2(0.0);

// 頂点属性 aMarkingWear 未指定ジオメトリ向けのシード付きワールド空間フォールバック
vec2 markFallbackCell = floor(vMarkingWorldPos.xz * 0.16);
vec2 markFallbackRnd = markingHash2D(markFallbackCell + vec2(uMarkingWearSeed * 43.0, 7.1));
float hasAttrWear = step(0.001, vMarkingWear.x);
markEffectiveWear = mix(0.22 + markFallbackRnd.x * 0.40, vMarkingWear.x, hasAttrWear);
markEffectiveFade = mix(0.16 + markFallbackRnd.y * 0.34, vMarkingWear.y, hasAttrWear);
float markCategory = mix(0.0, vMarkingWear.z, hasAttrWear);
float markSeedPhase = mix(markFallbackRnd.x, vMarkingWear.w, hasAttrWear);

if (markCamDist < 95.0) {
  markVoxFine = texture(uRoadPropVolumeTex, vMarkingWorldPos * 14.0);
  markVoxMacro = texture(uRoadPropVolumeTex, vMarkingWorldPos * 1.35 + vec3(0.31, 0.17, 0.59));
  glassBeadSignal = mix(markVoxFine.r, markVoxMacro.r, 0.25);
  paintFilmMask = mix(markVoxMacro.g, markVoxFine.g, 0.42);
  vec3 viewDirWorld = (cameraPosition - vMarkingWorldPos) / max(markCamDist, 0.001);
  float grazingFactor = pow(clamp(1.0 - abs(viewDirWorld.y), 0.0, 1.0), 1.6);
  beadSparkle = clamp(smoothstep(0.56, 0.94, glassBeadSignal) * (0.45 + 0.65 * grazingFactor), 0.0, 1.0);
}

if (uMarkingVariant == 2 || uMarkingVariant == 3) {
  // 点字ブロック（JIS T 9251）: 2=点状（警告 5x5 ドーム）/ 3=線状（誘導 4本平行凸リブ）
  vec2 tileSpace = (uMarkingVariant == 3) ? vMarkingUv : (vMarkingWorldPos.xz / 0.30);
  vec2 tileId = floor(tileSpace);
  vec2 tile30Uv = fract(tileSpace);
  vec2 tileRnd = markingHash2D(tileId + vec2(uMarkingWearSeed * 31.0, markSeedPhase * 17.0));
  float tileGroutX = smoothstep(0.0, 0.038, tile30Uv.x) * smoothstep(1.0, 0.962, tile30Uv.x);
  float tileGroutY = smoothstep(0.0, 0.038, tile30Uv.y) * smoothstep(1.0, 0.962, tile30Uv.y);
  float tileGroutMask = tileGroutX * tileGroutY;

  float reliefProfile = 0.0;
  if (uMarkingVariant == 2) {
    // 5×5＝25 個の円形ドーム突起（30cm 角タイル内 60mm ピッチ）
    vec2 domeCell = fract(tile30Uv * 5.0) - 0.5;
    float domeDist = length(domeCell);
    reliefProfile = smoothstep(0.34, 0.14, domeDist) * tileGroutMask;
    float domeSlope = smoothstep(0.38, 0.22, domeDist) * (1.0 - smoothstep(0.18, 0.08, domeDist));
    tactileBumpGrad = -normalize(domeCell + vec2(0.0001)) * domeSlope * 0.22 * tileGroutMask;
  } else {
    // 4 本平行凸リブ（30cm 角タイル内 75mm ピッチ、前後端 18mm 余白付き）
    float ribCellX = fract(tile30Uv.x * 4.0) - 0.5;
    float endMarginY = smoothstep(0.04, 0.11, tile30Uv.y) * smoothstep(0.96, 0.89, tile30Uv.y);
    float ribProfileX = smoothstep(0.24, 0.09, abs(ribCellX));
    reliefProfile = ribProfileX * endMarginY * tileGroutMask;
    float ribSlopeX = sign(ribCellX) * smoothstep(0.28, 0.15, abs(ribCellX)) * (1.0 - smoothstep(0.12, 0.04, abs(ribCellX)));
    tactileBumpGrad = vec2(-ribSlopeX * 0.24 * endMarginY, 0.0) * tileGroutMask;
  }

  float ceramicGrit = mix(markVoxFine.r, markVoxFine.g, 0.5);
  float tileWeatherFade = clamp(markEffectiveFade * 0.75 + (tileRnd.x - 0.5) * 0.22, 0.0, 0.65);
  float tileGrime = clamp(markEffectiveWear * 0.55 + tileRnd.y * 0.24, 0.0, 0.52) * (1.0 - reliefProfile * 0.55);
  vec3 weatheredYellow = mix(diffuseColor.rgb, vec3(0.74, 0.64, 0.34), tileWeatherFade * 0.45);
  vec3 dirtTint = vec3(0.34, 0.33, 0.30);
  diffuseColor.rgb = mix(weatheredYellow, dirtTint, tileGrime * 0.36);

  float reliefLod = 1.0 - smoothstep(32.0, 72.0, markCamDist);
  float brailleShade =
    (0.90 + (ceramicGrit - 0.5) * 0.16 + reliefProfile * 0.24 * reliefLod) *
    mix(0.46, 1.0, mix(1.0, tileGroutMask, reliefLod)) *
    (0.94 + tileRnd.x * 0.12);
  diffuseColor.rgb *= clamp(brailleShade, 0.36, 1.24);
  diffuseColor.rgb *= mix(1.0, 0.82, uRoadMarkingRainWetness);
} else {
  // 白線・黄線・横断歩道・止まれ文字（溶融型トラフィックペイント JIS K 5665 + シード付き摩耗・退色・剥離）
  bool isCrosswalk = abs(markCategory - 1.0) < 0.4;
  bool isCenterLine = abs(markCategory - 2.0) < 0.4;
  bool isLaneDivider = abs(markCategory - 3.0) < 0.4;
  bool isStopText = abs(markCategory - 4.0) < 0.4;

  // 区間単位の緩やかな経年ムラ（30m 程度の施工時期差）
  float sectionWearNoise = markingValueNoise2D(vMarkingWorldPos.xz * 0.055 + vec2(markSeedPhase * 11.3, uMarkingWearSeed * 23.0));
  float localWear = clamp(markEffectiveWear * (0.72 + 0.56 * sectionWearNoise), 0.06, 0.92);
  float localFade = clamp(markEffectiveFade * (0.76 + 0.48 * sectionWearNoise), 0.04, 0.88);

  // 進行方向タイヤ通過帯に沿った異方性擦れ・剥離パターン
  vec2 streakCoord = vec2(vMarkingUv.x * 5.8 + markSeedPhase * 9.7, vMarkingUv.y * 0.85 + uMarkingWearSeed * 13.0);
  if (isCrosswalk) {
    // 横断歩道ゼブラ縞: タイヤ通過方向（vMarkingUv.y 方向）の強い縦筋擦れ＋中央付近のホイールトラック集中摩耗
    float tireBand = 0.65 + 0.45 * sin(vMarkingUv.y * 6.28318 + markSeedPhase * 6.28318);
    streakCoord = vec2(vMarkingUv.x * 4.2 + markSeedPhase * 17.3, vMarkingUv.y * 1.15);
    localWear = clamp(localWear * (0.78 + 0.42 * tireBand), 0.12, 0.95);
  } else if (isStopText) {
    // 「止まれ」文字: 左右のタイヤ通過位置（u ≈ 0.24, 0.76）を中心に縦方向の強い擦れ
    float wheelL = exp(-pow((vMarkingUv.x - 0.24) * 5.2, 2.0));
    float wheelR = exp(-pow((vMarkingUv.x - 0.76) * 5.2, 2.0));
    float wheelMask = clamp(wheelL + wheelR, 0.0, 1.0);
    streakCoord = vec2(vMarkingUv.x * 9.0 + markSeedPhase * 13.1, vMarkingUv.y * 1.8);
    localWear = clamp(localWear * (0.62 + 0.72 * wheelMask), 0.12, 0.92);
  } else if (isCenterLine || isLaneDivider) {
    // センターライン・車線境界線: 車線変更や踏み越しによる断続的かすれ・端部欠け
    streakCoord = vec2(vMarkingUv.x * 3.4 + markSeedPhase * 7.1, vMarkingWorldPos.z * 0.24 + vMarkingWorldPos.x * 0.18);
  }

  float wearPattern = paintFilmMask;
  if (uMarkingWearQuality >= 0.5 && markCamDist < 85.0) {
    float fbmStreak = markingFbm2D(streakCoord);
    float fineChip = markingValueNoise2D(vMarkingWorldPos.xz * 7.5 + vec2(markSeedPhase * 19.0, 3.3));
    wearPattern = mix(fbmStreak, fineChip, 0.36) * 0.72 + paintFilmMask * 0.28;
  }

  // エッジ（線・縞の縁）のチッピング欠け
  float edgeProx = 1.0 - smoothstep(0.0, 0.16, min(vMarkingUv.x, 1.0 - vMarkingUv.x));
  float wearScore = clamp((1.0 - wearPattern) * 0.85 + edgeProx * (isCrosswalk ? 0.22 : 0.14), 0.0, 1.0);
  float peelThreshold = clamp(1.06 - localWear * 0.62, 0.36, 0.98);
  float peelAmount = smoothstep(peelThreshold - 0.14, peelThreshold + 0.06, wearScore);

  // 透過標示（「止まれ」・速度文字）はアルファで滑らかにかすれさせ、不透明標示は近中距離で砕石粒スケール剥離を discard して本物の下地アスファルトを露出する
  if (uMarkingIsTransparent > 0.5) {
    float alphaFade = clamp(1.0 - peelAmount * (0.58 + 0.30 * localWear), 0.0, 1.0);
    diffuseColor.a *= alphaFade;
    if (diffuseColor.a < 0.04) discard;
  } else if (uMarkingWearQuality >= 0.5 && markCamDist < 72.0) {
    float peelLod = 1.0 - smoothstep(46.0, 72.0, markCamDist);
    float microChipNoise = (uMarkingWearQuality >= 1.5)
      ? markingValueNoise2D(vMarkingWorldPos.xz * 18.0 + vec2(markSeedPhase * 29.0, 5.1))
      : paintFilmMask;
    float chipCut = peelAmount * peelLod - (microChipNoise - 0.5) * 0.24;
    if (chipCut > 0.64) discard;
  }

  // 退色・排気/タイヤ汚れ（黄線は紫外線退色した淡黄土方向へ、白線はくすんだ灰白方向へ）
  vec3 fadedTarget = (uMarkingVariant == 1)
    ? vec3(0.76, 0.60, 0.32)
    : vec3(0.70, 0.72, 0.74);
  diffuseColor.rgb = mix(diffuseColor.rgb, fadedTarget, clamp(localFade * 0.52 + peelAmount * 0.34, 0.0, 0.68));
  // 剥離境界の薄い残存塗装縁を自然になじませる（過度な黒筋化を防ぐため下限 0.58 を維持）
  diffuseColor.rgb *= mix(1.0, 0.74, peelAmount * 0.62);
  diffuseColor.rgb *= mix(1.0, 0.84, uRoadMarkingRainWetness);

  // ガラスビーズ再帰反射のキラキラ感（摩耗した箇所ほどビーズ剥落で減少）
  float intactBeadFactor = clamp(1.0 - localWear * 0.58 - peelAmount * 0.45, 0.15, 1.0);
  vec3 retroTint = (uMarkingVariant == 1) ? vec3(1.0, 0.84, 0.38) : vec3(0.96, 0.98, 1.0);
  diffuseColor.rgb = clamp(diffuseColor.rgb + retroTint * beadSparkle * 0.20 * intactBeadFactor, vec3(0.0), vec3(1.10));
}`,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <metalnessmap_fragment>",
        `#include <metalnessmap_fragment>
if (markCamDist < 95.0) {
  if (uMarkingVariant == 2 || uMarkingVariant == 3) {
    float ceramicGritR = mix(markVoxFine.r, markVoxFine.g, 0.5);
    roughnessFactor = clamp(roughnessFactor + (0.5 - ceramicGritR) * 0.22 + markEffectiveWear * 0.12 - uRoadMarkingRainWetness * 0.24, 0.26, 0.92);
    metalnessFactor = clamp(metalnessFactor + beadSparkle * 0.05, 0.04, 0.22);
  } else {
    // ガラスビーズ露出箇所は低ラフネス・高反射、摩耗・退色箇所は高ラフネス化
    roughnessFactor = clamp(
      roughnessFactor - beadSparkle * 0.18 + (1.0 - paintFilmMask) * 0.16 + markEffectiveWear * 0.24 - uRoadMarkingRainWetness * 0.22,
      0.22,
      0.92
    );
    metalnessFactor = clamp(metalnessFactor + beadSparkle * 0.12 * (1.0 - markEffectiveWear * 0.6), 0.04, 0.30);
  }
}`,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <normal_fragment_maps>",
        `#include <normal_fragment_maps>
if (markCamDist < 40.0) {
  // Why not dFdx(vMarkingWorldPos) * dFdx(markingHeight) を使うか:
  // 浅い視線角（グレージング角）やリボンメッシュ境界で dFdx(worldPos) が数十mへ爆発し、
  // ビュースペースの normal と逆向きに相殺して normalize(0) -> NaN 白フラッシュを引き起こすため、
  // 有界な解析勾配＋3D ボリューム差分を viewMatrix でビュースペースへ変換して安全に摂動を加える。
  vec3 markMicroShift = vec3(
    (markVoxFine.r - 0.5) * 0.07 + tactileBumpGrad.x,
    0.0,
    (markVoxFine.g - 0.5) * 0.07 + tactileBumpGrad.y
  );
  vec3 markViewPerturb = mat3(viewMatrix) * markMicroShift;
  vec3 markCombinedN = normal + clamp(markViewPerturb, vec3(-0.22), vec3(0.22));
  normal = markCombinedN / max(length(markCombinedN), 0.001);
}`,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
if (uMarkingVariant != 2 && uMarkingVariant != 3 && markCamDist < 85.0) {
  float wearEmissiveAtten = clamp(1.0 - markEffectiveWear * 0.55 - markEffectiveFade * 0.30, 0.25, 1.0);
  vec3 beadRetroGlow = (uMarkingVariant == 1) ? vec3(0.95, 0.68, 0.16) : vec3(0.90, 0.94, 0.98);
  totalEmissiveRadiance = totalEmissiveRadiance * wearEmissiveAtten +
    clamp(beadRetroGlow * (0.10 + beadSparkle * 0.20) * wearEmissiveAtten, vec3(0.0), vec3(0.32));
}`,
      );
    };
    material.needsUpdate = true;
  }

  /**
   * 連続する長手方向区間 [-length / 2, length / 2] から excludeZRanges（横断歩道・停止線区間）を除いた有効区間列を算出する
   */
  public computeIncludedZSpans(
    length: number,
    excludeZRanges: ReadonlyArray<readonly [number, number]> = [],
  ): Array<[number, number]> {
    const halfLen = length / 2;
    const hasNoExclusions = excludeZRanges.length === 0;
    if (hasNoExclusions) {
      return [[-halfLen, halfLen]];
    }

    const sortedRanges = [...excludeZRanges]
      .map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as [number, number])
      .sort((a, b) => a[0] - b[0]);

    const spans: Array<[number, number]> = [];
    let cursor = -halfLen;

    for (const [exStart, exEnd] of sortedRanges) {
      const clampedStart = Math.max(-halfLen, Math.min(halfLen, exStart));
      const clampedEnd = Math.max(-halfLen, Math.min(halfLen, exEnd));
      const hasValidSpanBefore = clampedStart - cursor >= 0.4;
      if (hasValidSpanBefore) {
        spans.push([cursor, clampedStart]);
      }
      cursor = Math.max(cursor, clampedEnd);
    }

    const hasRemainingTail = halfLen - cursor >= 0.4;
    if (hasRemainingTail) {
      spans.push([cursor, halfLen]);
    }

    return spans;
  }

  /**
   * 破線区間 [zStart, zEnd] が除外区間（横断歩道・停止線ゾーン）と重なるか判定する
   */
  private isZRangeExcluded(
    zStart: number,
    zEnd: number,
    excludeZRanges: ReadonlyArray<readonly [number, number]>,
  ): boolean {
    for (const [exMin, exMax] of excludeZRanges) {
      const minZ = Math.min(exMin, exMax);
      const maxZ = Math.max(exMin, exMax);
      const isOverlapping = zEnd > minZ && zStart < maxZ;
      if (isOverlapping) {
        return true;
      }
    }
    return false;
  }

  /**
   * 中央線（黄色実線または白破線）
   * Why excludeZRanges で横断歩道区間を分割するか:
  /**
   * 中央線（センターライン: 指示標示 203 / 区画線 101 / 規制標示 101）
   * How:
   * - 道路交通法第17条第4項・道路標識、区画線及び道路標示に関する命令・警察庁「交通規制基準」に基づき、
   *   片側2車線以上（lanesPerDirection >= 2、道路の右側部分に2以上の車両通行帯がある道路）では
   *   法令上すでに右側部分へのはみ出し通行が禁止されているため、追越し禁止の黄色実線（規制標示 101）は用いず、
   *   必ず「白の実線（幅20cm: CenterLine_SolidWhite）」で中央線を標示する。
   * - 片側1車線（lanesPerDirection === 1）では、追越しのため右側部分にはみ出して通行することを禁止する区間（isNoPassing === true）に
   *   「黄色実線（規制標示 101: CenterLine_Solid）」を、それ以外の区間に「白破線（CenterLine_Dash）」を標示する。
   * - いずれの場合も excludeZRanges（横断歩道・停止線・中央導流帯・交差点接続部）のZ範囲を分割・除外して配置する。
   * Why 除外するか:
   * 横断歩道や停止線の上を中央線が突き抜けると日本の道路標示規則に反し、視覚的にも重なり破綻が生じるため。
   * Why not 片側2車線以上の幹線道路や中央分離帯・導流帯沿いに黄色実線を引くか:
   * 日本の交通規制基準では片側2車線以上の道路の中央線は原則として白実線（幅15〜20cm）であり、
   * 黄色実線を引くと片側1車線の追越し禁止規制標示と混同し道路交通法上の標示基準に適合しないため。
   */
  public createCenterLine(
    length: number,
    isNoPassing = true,
    excludeZRanges: ReadonlyArray<readonly [number, number]> = [],
    lanesPerDirection = 1,
    options?: { doubleWhite?: boolean },
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = "CenterLineGroup";
    group.userData.markingType = "CenterLine";
    const width = JAPANESE_ROAD_LAW_SPEC.centerLine.arterialWidthM; // 20cm幅
    const isMultiLaneRoad = lanesPerDirection >= 2;

    if (isMultiLaneRoad) {
      // 片側2車線以上（4車線・6車線等）：道路交通法第17条第4項・標識令205に基づき白実線または白複線（double_white）
      const useDoubleWhite = Boolean(options?.doubleWhite);
      group.userData.paintColor = "white";
      group.userData.lineStyle = useDoubleWhite ? "double_white" : "solid_white";
      const spans = this.computeIncludedZSpans(length, excludeZRanges);
      if (useDoubleWhite) {
        const lw = JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteLineWidthM;
        const offset = (JAPANESE_ROAD_LAW_SPEC.centerLine.doubleWhiteGapM + lw) * 0.5;
        for (const [zStart, zEnd] of spans) {
          const spanLen = zEnd - zStart;
          const midZ = (zStart + zEnd) * 0.5;
          for (const side of [-1, 1] as const) {
            const geo = new THREE.PlaneGeometry(lw, spanLen);
            geo.rotateX(-Math.PI / 2);
            attachMarkingWearAttribute(
              geo,
              packMarkingWearTuple(sampleMarkingWearAt("centerLine", side * offset, midZ, side)),
            );
            const mesh = new THREE.Mesh(geo, this.whitePaintMat);
            mesh.name = `CenterLine_DoubleWhite_${side > 0 ? "R" : "L"}`;
            mesh.userData.markingType = "CenterLine";
            mesh.userData.paintColor = "white";
            mesh.position.set(side * offset, 0.02, midZ);
            group.add(mesh);
          }
        }
      } else {
        for (const [zStart, zEnd] of spans) {
          const spanLen = zEnd - zStart;
          const midZ = (zStart + zEnd) * 0.5;
          const geo = new THREE.PlaneGeometry(width, spanLen);
          geo.rotateX(-Math.PI / 2);
          attachMarkingWearAttribute(
            geo,
            packMarkingWearTuple(sampleMarkingWearAt("centerLine", 0, midZ, 11)),
          );
          const mesh = new THREE.Mesh(geo, this.whitePaintMat);
          mesh.name = "CenterLine_SolidWhite";
          mesh.userData.markingType = "CenterLine";
          mesh.userData.paintColor = "white";
          mesh.position.set(0, 0.02, midZ);
          group.add(mesh);
        }
      }
      return group;
    }

    if (isNoPassing) {
      // 片側1車線かつ追越し禁止（規制標示 101）：黄色実線（横断歩道・停止線ゾーンは除外して分割配置）
      group.userData.paintColor = "yellow";
      group.userData.lineStyle = "solid_yellow";
      const spans = this.computeIncludedZSpans(length, excludeZRanges);
      for (const [zStart, zEnd] of spans) {
        const spanLen = zEnd - zStart;
        const midZ = (zStart + zEnd) * 0.5;
        const geo = new THREE.PlaneGeometry(width, spanLen);
        geo.rotateX(-Math.PI / 2);
        attachMarkingWearAttribute(
          geo,
          packMarkingWearTuple(sampleMarkingWearAt("centerLine", 0, midZ, 23)),
        );
        const mesh = new THREE.Mesh(geo, this.yellowPaintMat);
        mesh.name = "CenterLine_Solid";
        mesh.userData.markingType = "CenterLine";
        mesh.userData.paintColor = "yellow";
        mesh.position.set(0, 0.02, midZ);
        group.add(mesh);
      }
      return group;
    }

    // 片側1車線（追越し禁止指定なし）：白破線（長さ5m、間隔5m）
    group.userData.paintColor = "white";
    group.userData.lineStyle = "dashed_white";
    const dashLength = 5.0;
    const gapLength = 5.0;
    const cycle = dashLength + gapLength;
    let dashIdx = 0;
    for (let z = -length / 2 + dashLength / 2; z < length / 2; z += cycle) {
      dashIdx += 1;
      const isExcluded = this.isZRangeExcluded(
        z - dashLength * 0.5,
        z + dashLength * 0.5,
        excludeZRanges,
      );
      if (isExcluded) {
        continue;
      }
      const geo = new THREE.PlaneGeometry(width, dashLength);
      geo.rotateX(-Math.PI / 2);
      attachMarkingWearAttribute(
        geo,
        packMarkingWearTuple(sampleMarkingWearAt("centerLine", 0, z, dashIdx * 7)),
      );
      const mesh = new THREE.Mesh(geo, this.whitePaintMat);
      mesh.name = "CenterLine_Dash";
      mesh.userData.markingType = "CenterLine";
      mesh.userData.paintColor = "white";
      mesh.position.set(0, 0.02, z);
      group.add(mesh);
    }

    return group;
  }

  /**
   * 車両通行帯境界線（区画線 102：白破線 5m線・5m空き）および
   * 交差点・横断歩道手前の「進路変更禁止」線（規制標示 102の2：黄色実線、道路交通法第26条の2第2項・第30条）
   * How:
   * - 横断歩道・停止線の手前アプローチ区間（noLaneChangeOptions）では、進行方向側（x > 0 は -Z 側手前、x < 0 は +Z 側手前）の
   *   車線境界線を連続する黄色実線（LaneDivider_SolidYellow, userData.isNoLaneChangeYellow = true）として描画する。
   * - それ以外の通常区間では、上記黄色実線区間および横断歩道除外区間（excludeZRanges）と重ならない範囲に白破線を描画する。
   */
  public createLaneDividers(
    length: number,
    laneOffsets: number[],
    excludeZRanges: ReadonlyArray<readonly [number, number]> = [],
    noLaneChangeOptions?: {
      inboundYellowZRanges?: ReadonlyArray<readonly [number, number]>;
      oncomingYellowZRanges?: ReadonlyArray<readonly [number, number]>;
    },
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = "LaneDividersGroup";
    group.userData.markingType = "LaneDivider";
    const width = 0.15; // 15cm幅
    const dashLength = 5.0;
    const gapLength = 5.0;
    const cycle = dashLength + gapLength;

    for (const x of laneOffsets) {
      const isInboundSide = x > 0;
      const rawYellowRanges = isInboundSide
        ? (noLaneChangeOptions?.inboundYellowZRanges ?? [])
        : (noLaneChangeOptions?.oncomingYellowZRanges ?? []);

      // 横断歩道・停止線除外区間と重ならない有効な黄色実線（進路変更禁止）スパンを確定
      const validYellowRanges: Array<[number, number]> = [];
      for (const [yMin, yMax] of rawYellowRanges) {
        let segStart = Math.max(-length * 0.5, Math.min(yMin, yMax));
        const segEnd = Math.min(length * 0.5, Math.max(yMin, yMax));
        for (const [exMin, exMax] of excludeZRanges) {
          const e0 = Math.min(exMin, exMax);
          const e1 = Math.max(exMin, exMax);
          const overlapsStart = segStart >= e0 && segStart < e1;
          if (overlapsStart) {
            segStart = e1;
          }
        }
        const isNotExcluded = !this.isZRangeExcluded(segStart, segEnd, excludeZRanges);
        const hasValidYellowLen = segEnd - segStart >= 3.0 && isNotExcluded;
        if (hasValidYellowLen) {
          validYellowRanges.push([segStart, segEnd]);
          const yellowLen = segEnd - segStart;
          const midY = (segStart + segEnd) * 0.5;
          const yellowGeo = new THREE.PlaneGeometry(width, yellowLen);
          yellowGeo.rotateX(-Math.PI / 2);
          attachMarkingWearAttribute(
            yellowGeo,
            packMarkingWearTuple(sampleMarkingWearAt("centerLine", x, midY, 31)),
          );
          const yellowMesh = new THREE.Mesh(yellowGeo, this.yellowPaintMat);
          yellowMesh.name = "LaneDivider_SolidYellow";
          yellowMesh.userData.markingType = "LaneDivider";
          yellowMesh.userData.isNoLaneChangeYellow = true;
          yellowMesh.position.set(x, 0.02, midY);
          group.add(yellowMesh);
        }
      }

      const combinedDashExclusions: Array<readonly [number, number]> = [
        ...excludeZRanges,
        ...validYellowRanges.map(([z0, z1]) => [z0 - 0.6, z1 + 0.6] as readonly [number, number]),
      ];

      let dashSerial = 0;
      for (let z = -length / 2 + dashLength / 2; z < length / 2; z += cycle) {
        dashSerial += 1;
        const isExcluded = this.isZRangeExcluded(
          z - dashLength * 0.5,
          z + dashLength * 0.5,
          combinedDashExclusions,
        );
        if (isExcluded) {
          continue;
        }
        const geo = new THREE.PlaneGeometry(width, dashLength);
        geo.rotateX(-Math.PI / 2);
        attachMarkingWearAttribute(
          geo,
          packMarkingWearTuple(sampleMarkingWearAt("laneDivider", x, z, dashSerial * 13)),
        );
        const mesh = new THREE.Mesh(geo, this.whitePaintMat);
        mesh.name = "LaneDivider_Dash";
        mesh.userData.markingType = "LaneDivider";
        mesh.userData.isNoLaneChangeYellow = false;
        mesh.position.set(x, 0.02, z);
        group.add(mesh);
      }
    }

    return group;
  }

  /**
   * 車道外側線（路肩白実線：幅15cm）
   */
  public createShoulderLines(
    length: number,
    leftX: number,
    rightX: number,
    excludeZRanges: ReadonlyArray<readonly [number, number]> = [],
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = "ShoulderLinesGroup";
    group.userData.markingType = "ShoulderLine";
    const width = 0.15;
    const spans = this.computeIncludedZSpans(length, excludeZRanges);

    for (const [zStart, zEnd] of spans) {
      const spanLen = zEnd - zStart;
      const midZ = (zStart + zEnd) * 0.5;

      const leftGeo = new THREE.PlaneGeometry(width, spanLen);
      leftGeo.rotateX(-Math.PI / 2);
      attachMarkingWearAttribute(
        leftGeo,
        packMarkingWearTuple(sampleMarkingWearAt("laneDivider", leftX, midZ, 41)),
      );
      const leftMesh = new THREE.Mesh(leftGeo, this.whitePaintMat);
      leftMesh.name = "ShoulderLine_Left";
      leftMesh.userData.markingType = "ShoulderLine";
      leftMesh.position.set(leftX, 0.02, midZ);
      group.add(leftMesh);

      const rightGeo = new THREE.PlaneGeometry(width, spanLen);
      rightGeo.rotateX(-Math.PI / 2);
      attachMarkingWearAttribute(
        rightGeo,
        packMarkingWearTuple(sampleMarkingWearAt("laneDivider", rightX, midZ, 43)),
      );
      const rightMesh = new THREE.Mesh(rightGeo, this.whitePaintMat);
      rightMesh.name = "ShoulderLine_Right";
      rightMesh.userData.markingType = "ShoulderLine";
      rightMesh.position.set(rightX, 0.02, midZ);
      group.add(rightMesh);
    }

    return group;
  }

  /**
   * 横断歩道（ゼブラ標示：帯幅45cm、間隔45cm、奥行き4m）
   * Why 停止線を道路全幅ではなく進行方向の片側車線（左側通行）のみに引き、中央線・外側線から25cm離隔するか:
   * 日本の左側通行では +Z 方向へ進行する車両（x > 0 車線）は横断歩道手前（z = -3.8m, x > 0）で停止し、
   * -Z 方向へ進行する対向車（x < 0 車線）は反対側手前（z = +3.8m, x < 0）で停止するため、
   * 対向車線側まで貫通する全幅停止線を廃止し、さらに中央線（|x| <= 0.10m）や路肩外側線（|x| = roadWidth * 0.5）と接触・交差しないようにする。
   */
  public createCrosswalk(roadWidth: number, zPosition: number, lanesPerDirection = 2): THREE.Group {
    const group = new THREE.Group();
    group.name = "CrosswalkGroup";
    group.userData.markingType = "Crosswalk";
    group.position.set(0, 0.025, zPosition);

    const stripeWidth = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeWidthM; // 45cm
    const stripeGap = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeGapM; // 45cm
    const stripeLength = JAPANESE_ROAD_LAW_SPEC.crosswalk.segmentDepthM; // 奥行き4m
    const step = stripeWidth + stripeGap;

    // 外側線（|x| = roadWidth * 0.5）の内側 0.45m 以内に収まるよう対称配置
    const usableWidth = Math.max(2.7, roadWidth - 0.9);
    const count = Math.max(2, Math.floor((usableWidth + stripeGap) / step));
    const totalSpan = count * stripeWidth + (count - 1) * stripeGap;
    const startX = -totalSpan * 0.5 + stripeWidth * 0.5;

    for (let i = 0; i < count; i++) {
      const x = startX + i * step;
      const geo = new THREE.PlaneGeometry(stripeWidth, stripeLength);
      geo.rotateX(-Math.PI / 2);
      attachMarkingWearAttribute(
        geo,
        packMarkingWearTuple(sampleMarkingWearAt("crosswalk", x, zPosition, i * 19 + 5)),
      );
      const mesh = new THREE.Mesh(geo, this.whitePaintMat);
      mesh.name = "CrosswalkStripe";
      mesh.userData.markingType = "CrosswalkStripe";
      mesh.position.set(x, 0, 0);
      group.add(mesh);
    }

    // 停止線（指示標示 203: 片側2車線以上 45cm / 1車線 30cm、横断歩道外縁から手前 1.5m、左側車線のみ）
    // 中央線（|x| <= 0.10m）から 0.25m、路肩外側線（|x| = roadWidth * 0.5）から 0.25m のクリアランスを確保
    const innerMargin = 0.25;
    const outerMargin = 0.25;
    const halfCarriageway = roadWidth * 0.5;
    const halfLaneSpan = Math.max(1.8, halfCarriageway - innerMargin - outerMargin);
    const stopLineCenterX = innerMargin + halfLaneSpan * 0.5;
    const stopLineWidth = resolveStopLineWidth(lanesPerDirection);
    const stopLineOffsetZ =
      stripeLength * 0.5 +
      JAPANESE_ROAD_LAW_SPEC.stopLine.distanceBeforeCrosswalkEdgeM +
      stopLineWidth * 0.5;

    // 対向車線（-Z 進行, x < 0）の停止線：横断歩道の +Z 側手前
    const stopLineNorthGeo = new THREE.PlaneGeometry(halfLaneSpan, stopLineWidth);
    stopLineNorthGeo.rotateX(-Math.PI / 2);
    const stopLineNorth = new THREE.Mesh(stopLineNorthGeo, this.whitePaintMat);
    stopLineNorth.name = "StopLine_Oncoming";
    stopLineNorth.userData.markingType = "StopLine";
    stopLineNorth.position.set(-stopLineCenterX, 0, stopLineOffsetZ);
    group.add(stopLineNorth);

    // 自車車線（+Z 進行, x > 0）の停止線：横断歩道の -Z 側手前
    const stopLineSouthGeo = new THREE.PlaneGeometry(halfLaneSpan, stopLineWidth);
    stopLineSouthGeo.rotateX(-Math.PI / 2);
    const stopLineSouth = new THREE.Mesh(stopLineSouthGeo, this.whitePaintMat);
    stopLineSouth.name = "StopLine_Inbound";
    stopLineSouth.userData.markingType = "StopLine";
    stopLineSouth.position.set(stopLineCenterX, 0, -stopLineOffsetZ);
    group.add(stopLineSouth);

    return group;
  }

  /**
   * 指示標示（210）: 「横断歩道又は自転車横断帯あり」（路面ダイヤマーク ◇）
   * How: 横断歩道手前 30m / 50m の車線中央に、縦3.6m×横1.4mの中抜き白ひし形（◇）を4本の帯メッシュで形成する。
   * Why rotY の符号を [-angle, +angle, +angle, -angle] にするか:
   * PlaneGeometry を rotateX(-Math.PI / 2) で水平面に寝かせた後、Y軸回転 +angle を掛けると
   * ローカル +Z 端は +X 方向（z * sin(angle)）へ変位する。
   * したがって第3象限（dx < 0, dz < 0）の辺が下頂点 (0, -1.8) と左頂点 (-0.7, 0) を結ぶには
   * rotY = -angle とする必要があり、符号が逆だと中心 (0, 0) で交差する「×」印になってしまうため。
   */
  public createCrosswalkDiamondMarking(x: number, z: number): THREE.Group {
    const group = new THREE.Group();
    group.name = "CrosswalkDiamondGroup";
    group.userData.markingType = "CrosswalkDiamond";
    group.position.set(x, 0.024, z);

    // ひし形の4辺を細長い平面メッシュで構築（縦長 3.6m, 横幅 1.4m）
    const edgeLen = 1.95;
    const lineWidth = 0.22;
    const angle = Math.atan2(0.7, 1.8); // 約21.25度

    const configs = [
      { dx: -0.35, dz: -0.9, rotY: -angle },
      { dx: 0.35, dz: -0.9, rotY: angle },
      { dx: -0.35, dz: 0.9, rotY: angle },
      { dx: 0.35, dz: 0.9, rotY: -angle },
    ];

    for (const c of configs) {
      const geo = new THREE.PlaneGeometry(lineWidth, edgeLen);
      geo.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(geo, this.whitePaintMat);
      mesh.name = "CrosswalkDiamond_Edge";
      mesh.userData.markingType = "CrosswalkDiamond";
      mesh.position.set(c.dx, 0, c.dz);
      mesh.rotation.y = c.rotY;
      group.add(mesh);
    }

    return group;
  }

  /**
   * 規制標示: 「進行方向別通行区分（路面進行方向矢印）」
   * How: 車線中央に直進・左折・右折の路面白色ペイント矢印（全長5.0m）を配置する。
   */
  public createLaneArrowMarking(
    x: number,
    z: number,
    type: RoadLaneArrowType = "straight",
    rotationY = 0,
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = `LaneArrowGroup_${type}`;
    group.userData.markingType = "LaneArrow";
    group.position.set(x, 0.024, z);
    group.rotation.y = rotationY;

    // 縦ステム（シャフト）
    const stemGeo = new THREE.PlaneGeometry(0.3, 3.2);
    stemGeo.rotateX(-Math.PI / 2);
    const stem = new THREE.Mesh(stemGeo, this.whitePaintMat);
    stem.name = "LaneArrow_Stem";
    stem.userData.markingType = "LaneArrow";
    stem.position.set(0, 0, 0.6);
    group.add(stem);

    const hasStraight =
      type === "straight" ||
      type === "straight-left" ||
      type === "straight-right" ||
      type === "straight-left-right";
    if (hasStraight) {
      // 直進矢尻（3角形）
      const headShape = new THREE.Shape();
      headShape.moveTo(0, 1.8);
      headShape.lineTo(-0.55, 0.2);
      headShape.lineTo(0.55, 0.2);
      headShape.closePath();

      const headGeo = new THREE.ShapeGeometry(headShape);
      headGeo.rotateX(-Math.PI / 2);
      const head = new THREE.Mesh(headGeo, this.whitePaintMat);
      head.name = "LaneArrow_StraightHead";
      head.userData.markingType = "LaneArrow";
      head.position.set(0, 0, -1.2);
      group.add(head);
    }

    const hasLeft =
      type === "left" ||
      type === "straight-left" ||
      type === "left-right" ||
      type === "straight-left-right";
    if (hasLeft) {
      const isLeftOnlyOrSplit = !hasStraight;
      const branchZ = isLeftOnlyOrSplit ? -0.8 : 0.2;
      const shapeY = isLeftOnlyOrSplit ? 0.8 : -0.2;
      const branchGeo = new THREE.PlaneGeometry(0.9, 0.35);
      branchGeo.rotateX(-Math.PI / 2);
      const branch = new THREE.Mesh(branchGeo, this.whitePaintMat);
      branch.name = "LaneArrow_LeftBranch";
      branch.userData.markingType = "LaneArrow";
      branch.position.set(-0.5, 0, branchZ);
      group.add(branch);

      const leftHeadShape = new THREE.Shape();
      leftHeadShape.moveTo(-1.45, shapeY);
      leftHeadShape.lineTo(-0.85, shapeY + 0.55);
      leftHeadShape.lineTo(-0.85, shapeY - 0.55);
      leftHeadShape.closePath();
      const leftHeadGeo = new THREE.ShapeGeometry(leftHeadShape);
      leftHeadGeo.rotateX(-Math.PI / 2);
      const leftHead = new THREE.Mesh(leftHeadGeo, this.whitePaintMat);
      leftHead.name = "LaneArrow_LeftHead";
      leftHead.userData.markingType = "LaneArrow";
      group.add(leftHead);
    }

    const hasRight =
      type === "right" ||
      type === "straight-right" ||
      type === "left-right" ||
      type === "straight-left-right";
    if (hasRight) {
      const isRightWithoutStraight = !hasStraight;
      const branchZ = isRightWithoutStraight ? -0.8 : 0.2;
      const shapeY = isRightWithoutStraight ? 0.8 : -0.2;
      const branchGeo = new THREE.PlaneGeometry(0.95, 0.36);
      branchGeo.rotateX(-Math.PI / 2);
      const branch = new THREE.Mesh(branchGeo, this.whitePaintMat);
      branch.name = "LaneArrow_RightBranch";
      branch.userData.markingType = "LaneArrow";
      branch.position.set(0.5, 0, branchZ);
      group.add(branch);

      const rightHeadShape = new THREE.Shape();
      rightHeadShape.moveTo(1.48, shapeY);
      rightHeadShape.lineTo(0.88, shapeY + 0.55);
      rightHeadShape.lineTo(0.88, shapeY - 0.55);
      rightHeadShape.closePath();
      const rightHeadGeo = new THREE.ShapeGeometry(rightHeadShape);
      rightHeadGeo.rotateX(-Math.PI / 2);
      const rightHead = new THREE.Mesh(rightHeadGeo, this.whitePaintMat);
      rightHead.name = "LaneArrow_RightHead";
      rightHead.userData.markingType = "LaneArrow";
      group.add(rightHead);
    }

    return group;
  }

  /**
   * 規制標示（105）: 「最高速度（路面速度ペイント 30 / 40 / 50）」
   * How: 道路標識、区画線及び道路標示に関する命令（別表第5・別表第6 規制標示「最高速度」105）に準拠し、
   * 幹線道路の車線中央へ白色（#f8fafc）の縦長4倍体数字で「40」「50」等の最高速度標示を描画する。
   * Why not 黄色ペイント（#f59e0b）で描画するか:
   * 日本の標識令（別表第6）において路面規制標示「最高速度（105）」の色彩は法定で「白」と定められており、
   * 進路変更禁止や追越し禁止の黄色実線と明確に識別できるよう白色溶融ペイント（white-paint）を適用する。
   */
  public createSpeedLimitRoadMarking(
    x: number,
    z: number,
    speedLimit = 40,
    rotationY = 0,
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = `SpeedMarkingGroup_${speedLimit}`;
    group.userData.markingType = "SpeedMarking";
    group.userData.speedLimit = speedLimit;
    group.userData.paintColor = "white";
    group.position.set(x, 0.025, z);
    group.rotation.y = rotationY;

    const hasDocument = typeof document !== "undefined";
    if (hasDocument) {
      let mat = this.speedLimitMatCache.get(speedLimit);
      if (!mat) {
        const hiRes = createHiResCanvas2D(256, 512, 2);
        const canvas = hiRes?.canvas ?? document.createElement("canvas");
        if (!hiRes) {
          canvas.width = 256;
          canvas.height = 512;
        }
        const ctx = hiRes?.ctx ?? canvas.getContext("2d");
        const hasCtx = Boolean(ctx);
        if (hasCtx) {
          ctx!.clearRect(0, 0, 256, 512);
          // 運転席からの俯角で正立・等比に見えるよう縦方向に引き伸ばした法定白色ペイント数字
          ctx!.save();
          ctx!.scale(1.0, 2.2);
          ctx!.fillStyle = "#f8fafc";
          ctx!.font = `900 148px ${SHARP_JP_FONT_FAMILY}`;
          ctx!.textAlign = "center";
          ctx!.textBaseline = "middle";
          ctx!.fillText(`${speedLimit}`, 128, 116);
          ctx!.restore();
        }

        const tex = configureSharpTexture(new THREE.CanvasTexture(canvas), { anisotropy: 16 });
        mat = new THREE.MeshStandardMaterial({
          color: 0xf8fafc,
          emissive: 0xe2e8f0,
          emissiveIntensity: 0.42,
          map: tex,
          transparent: true,
          side: THREE.DoubleSide,
          roughness: 0.46,
          metalness: 0.08,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -3,
          polygonOffsetUnits: -3,
        });
        this.applyRoadMarking3DTexture(mat, "white-paint");
        this.speedLimitMatCache.set(speedLimit, mat);
      }
      const plane = new THREE.Mesh(new THREE.PlaneGeometry(1.8, 4.2), mat);
      plane.name = "SpeedMarking_Plane";
      plane.userData.markingType = "SpeedMarking";
      plane.userData.paintColor = "white";
      plane.rotation.x = -Math.PI / 2;
      group.add(plane);
    } else {
      // SSR / テスト環境フォールバック（法定白色ペイント）
      const fallback = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 3.6), this.whitePaintMat);
      fallback.name = "SpeedMarking_FallbackPlane";
      fallback.userData.markingType = "SpeedMarking";
      fallback.userData.paintColor = "white";
      fallback.rotation.x = -Math.PI / 2;
      group.add(fallback);
    }

    return group;
  }

  /**
   * 指示標示（路面文字標示）: 「止まれ」（細街路・非優先道路の一時停止線手前ペイント）
   * How: 標識令に準拠し、停止線手前（約 2.5m〜3.5m）の進行車線中央へ白色縦長文字「止まれ」を描画し、
   * 設置座標シードに基づくタイヤ通過擦れ・かすれ・退色個体差を付与する。
   */
  public createStopTextRoadMarking(x: number, z: number, rotationY = 0): THREE.Group {
    const group = new THREE.Group();
    group.name = "StopTextGroup";
    group.userData.markingType = "StopText";
    group.userData.paintColor = "white";
    group.position.set(x, 0.024, z);
    group.rotation.y = rotationY;

    const wearTuple = packMarkingWearTuple(sampleMarkingWearAt("stopText", x, z, 71));
    group.userData.wearSample = wearTuple;

    if (!this.stopTextMatCache) {
      const tex = createJapaneseStopTextTexture();
      const mat = new THREE.MeshStandardMaterial({
        name: "RoadMarking_StopText",
        color: 0xf4f6f8,
        emissive: 0xdce2e8,
        emissiveIntensity: 0.34,
        map: tex,
        transparent: true,
        side: THREE.DoubleSide,
        roughness: 0.5,
        metalness: 0.08,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -3,
      });
      this.applyRoadMarking3DTexture(mat, "white-paint");
      this.stopTextMatCache = mat;
    }

    const planeGeo = new THREE.PlaneGeometry(2.05, 2.75);
    attachMarkingWearAttribute(planeGeo, wearTuple);
    const plane = new THREE.Mesh(planeGeo, this.stopTextMatCache);
    plane.name = "StopText_Plane";
    plane.userData.markingType = "StopText";
    plane.userData.paintColor = "white";
    plane.rotation.x = -Math.PI / 2;
    group.add(plane);

    return group;
  }

  /**
   * 指示標示: 「導流帯（ゼブラゾーン）」
   * How: 交差点手前の中央帯に白外枠（左右の実線）と斜めゼブラストライプを配置する。
   */
  public createZebraZoneMarking(width: number, length: number, zPosition: number): THREE.Group {
    const group = new THREE.Group();
    group.name = "ZebraZoneGroup";
    group.userData.markingType = "ZebraZone";
    group.position.set(0, 0.023, zPosition);

    const frameWidth = JAPANESE_ROAD_LAW_SPEC.zebraZone.borderWidthM; // 15cm
    const halfSpan = Math.max(0.22, width * 0.5 - frameWidth * 0.5);
    for (const sideSign of [-1, 1]) {
      const borderGeo = new THREE.PlaneGeometry(frameWidth, length);
      borderGeo.rotateX(-Math.PI / 2);
      const borderMesh = new THREE.Mesh(borderGeo, this.whitePaintMat);
      borderMesh.name = `ZebraZone_Border_${sideSign > 0 ? "Right" : "Left"}`;
      borderMesh.userData.markingType = "ZebraZone";
      borderMesh.position.set(sideSign * halfSpan, 0, 0);
      group.add(borderMesh);
    }

    const stripeStep = JAPANESE_ROAD_LAW_SPEC.zebraZone.stripePitchM; // 1.5m
    const stripeCount = Math.max(2, Math.floor((length - 0.8) / stripeStep));
    const startZ = -((stripeCount - 1) * stripeStep) * 0.5;
    const stripeSpan = Math.max(0.32, width * 0.78);
    for (let i = 0; i < stripeCount; i++) {
      const z = startZ + i * stripeStep;
      const stripeGeo = new THREE.PlaneGeometry(
        stripeSpan,
        JAPANESE_ROAD_LAW_SPEC.zebraZone.stripeWidthM,
      );
      stripeGeo.rotateX(-Math.PI / 2);
      const stripe = new THREE.Mesh(stripeGeo, this.whitePaintMat);
      stripe.name = "ZebraZone_Stripe";
      stripe.userData.markingType = "ZebraZone";
      stripe.position.set(0, 0, z);
      stripe.rotation.y = JAPANESE_ROAD_LAW_SPEC.zebraZone.stripeAngleRad;
      group.add(stripe);
    }

    return group;
  }

  public getWhitePaintMaterial(): THREE.MeshStandardMaterial {
    return this.whitePaintMat;
  }

  public getYellowPaintMaterial(): THREE.MeshStandardMaterial {
    return this.yellowPaintMat;
  }

  public getBrailleTileMaterial(): THREE.MeshStandardMaterial {
    return this.brailleTileMat;
  }

  public getBrailleGuidanceMaterial(): THREE.MeshStandardMaterial {
    return this.brailleGuidanceMat;
  }

  /**
   * 渋谷スクランブル交差点の対角線X字型スクランブル横断歩道（斜め横断歩道）を構築する
   * How: 44m交差点フラットパッドの対角線（北東-南西、北西-南東）に沿って、
   * 3Dボリュームテクスチャ（white-paint）適用済みの白色PBRマテリアルによる斜めゼブラストライプを整然と展開する。
   */
  public createScrambleDiagonalCrosswalks(
    padSize = 44,
    stripeLength = 4.2,
    stripeWidth = 0.45,
    stepDist = 1.1,
  ): THREE.Group {
    const scrambleInterGroup = new THREE.Group();
    scrambleInterGroup.name = "ShibuyaScrambleDiagonalCrosswalks";
    scrambleInterGroup.userData.isRoadInfrastructure = true;
    scrambleInterGroup.position.set(0, 0, 0);

    const halfSpan = padSize * 0.37;
    const count = Math.floor(halfSpan / stepDist) * 2;
    const nwSeStartOffset = stripeLength * 0.5 + (stepDist - stripeWidth) + stripeWidth * 0.5;
    const nwSeLegCount = Math.floor((halfSpan - nwSeStartOffset) / stepDist) + 1;

    for (const dir of [1, -1]) {
      const isNeSw = dir > 0;
      const diagAngle = (dir * Math.PI) / 4;
      // NE_SW と NW_SE は交差中心で空間分離しているため同一標高で段差ノイズを抑止
      const stripeY = 0.026;

      const offsets: Array<{ index: number; offset: number }> = [];
      if (isNeSw) {
        for (let i = -count / 2; i <= count / 2; i++) {
          offsets.push({ index: i, offset: i * stepDist });
        }
      } else {
        // NW_SE は NE_SW の横断幅 (±stripeLength/2 = ±2.1m) から標準縞間隔 (0.65m) を空けた
        // ±2.975m から外方へ 1.1m 刻みで対称配置し、中央の歯抜けや白線塊を解消する
        for (let legIdx = nwSeLegCount - 1; legIdx >= 0; legIdx--) {
          offsets.push({
            index: -(legIdx + 3),
            offset: -(nwSeStartOffset + legIdx * stepDist),
          });
        }
        for (let legIdx = 0; legIdx < nwSeLegCount; legIdx++) {
          offsets.push({
            index: legIdx + 3,
            offset: nwSeStartOffset + legIdx * stepDist,
          });
        }
      }

      for (const entry of offsets) {
        const offset = entry.offset;
        // Why stripeLength in X and stripeWidth in Z:
        // PlaneGeometry を rotateX(-PI/2) すると X が横幅、Z が縦長になる。
        // diagAngle で回転させると Z軸方向が対角線歩行方向と一致するため、
        // 歩行方向（Z）の厚みを stripeWidth (0.45m)、横断歩道の幅員（X）を stripeLength (4.2m) に設定することで、
        // 対角線歩行路上で各ストライプが重なり合わず、進行方向と直交する美しいゼブラ帯を形成する。
        const stripeGeo = new THREE.PlaneGeometry(stripeLength, stripeWidth);
        stripeGeo.rotateX(-Math.PI / 2);
        stripeGeo.rotateY(diagAngle);
        const posX = offset * Math.cos(diagAngle);
        const posZ = offset * Math.sin(diagAngle);
        attachMarkingWearAttribute(
          stripeGeo,
          packMarkingWearTuple(sampleMarkingWearAt("crosswalk", posX, posZ, entry.index * 17)),
        );
        const stripeMesh = new THREE.Mesh(stripeGeo, this.whitePaintMat);
        stripeMesh.name = `ScrambleDiagonalStripe_${isNeSw ? "NE_SW" : "NW_SE"}_${entry.index}`;
        stripeMesh.userData.markingType = "CrosswalkStripe";
        stripeMesh.userData.stripeLength = stripeLength;
        stripeMesh.userData.stripeWidth = stripeWidth;
        stripeMesh.userData.diagonalDir = dir;
        stripeMesh.userData.stripeIndex = entry.index;
        stripeMesh.position.set(posX, stripeY, posZ);
        stripeMesh.receiveShadow = true;
        scrambleInterGroup.add(stripeMesh);
      }

      // 渋谷スクランブル交差点特有の対角線横断歩道両サイドの破線ガイドライン（白いドット破線 0.4m × 0.15m）
      const guideDotGeo = new THREE.PlaneGeometry(0.15, 0.4);
      guideDotGeo.rotateX(-Math.PI / 2);
      guideDotGeo.rotateY(diagAngle);
      const dotStepDist = 1.0;
      const dotHalfCount = Math.floor(halfSpan / dotStepDist);
      const guideDotY = 0.0265;
      const latOffsetMeters = stripeLength * 0.5 + 0.18;

      for (const sideSign of [-1, 1]) {
        for (let j = -dotHalfCount; j <= dotHalfCount; j++) {
          const longDist = j * dotStepDist;
          if (Math.abs(longDist) < 2.95) {
            continue;
          }
          const posX =
            longDist * Math.cos(diagAngle) - sideSign * latOffsetMeters * Math.sin(diagAngle);
          const posZ =
            longDist * Math.sin(diagAngle) + sideSign * latOffsetMeters * Math.cos(diagAngle);
          const dotMesh = new THREE.Mesh(guideDotGeo, this.whitePaintMat);
          dotMesh.name = `ScrambleGuideDot_${isNeSw ? "NE_SW" : "NW_SE"}_${sideSign > 0 ? "R" : "L"}_${j}`;
          dotMesh.userData.markingType = "GuideLineDot";
          dotMesh.position.set(posX, guideDotY, posZ);
          dotMesh.receiveShadow = true;
          scrambleInterGroup.add(dotMesh);
        }
      }
    }

    // 4辺外周横断歩道（スクランブル交差点の東西南北アプローチ外周に配置・X字対角線と重ならない外周位置）
    // 渋谷スクランブル仕様: 白縞（幅 0.45m、間隔 0.45m、長さ 4.5m）、Y座標 0.024 で Z-fighting を防止
    const perimDist = padSize * 0.41;
    const perimSpan = padSize * 0.52;
    const perimStripeLen = 4.5;
    const perimStripeWidth = 0.45;
    const perimStep = 0.9;
    const perimHalfCount = Math.floor((perimSpan * 0.5) / perimStep);
    const perimeterEdges: Array<{ name: string; axis: "x" | "z"; fixedCoord: number }> = [
      { name: "North", axis: "z", fixedCoord: perimDist },
      { name: "South", axis: "z", fixedCoord: -perimDist },
      { name: "East", axis: "x", fixedCoord: perimDist },
      { name: "West", axis: "x", fixedCoord: -perimDist },
    ];
    for (const edge of perimeterEdges) {
      const isXAxis = edge.axis === "x";
      const rotY = isXAxis ? Math.PI / 2 : 0;
      for (let i = -perimHalfCount; i <= perimHalfCount; i++) {
        const alongOffset = i * perimStep;
        const stripeGeo = new THREE.PlaneGeometry(perimStripeWidth, perimStripeLen);
        stripeGeo.rotateX(-Math.PI / 2);
        stripeGeo.rotateY(rotY);
        const stripeX = isXAxis ? edge.fixedCoord : alongOffset;
        const stripeZ = isXAxis ? alongOffset : edge.fixedCoord;
        attachMarkingWearAttribute(
          stripeGeo,
          packMarkingWearTuple(sampleMarkingWearAt("crosswalk", stripeX, stripeZ, i * 23)),
        );
        const stripeMesh = new THREE.Mesh(stripeGeo, this.whitePaintMat);
        stripeMesh.name = `ScramblePerimStripe_${edge.name}_${i}`;
        stripeMesh.userData.markingType = "CrosswalkStripe";
        stripeMesh.position.set(stripeX, 0.024, stripeZ);
        stripeMesh.receiveShadow = true;
        scrambleInterGroup.add(stripeMesh);
      }

      // 各進入方向（東・西・北・南）の外周横断歩道の外側 2.5m に太く鮮明な停止線（幅 0.45m）を配置
      const stopLineSign = edge.fixedCoord >= 0 ? 1 : -1;
      const stopLineCoord = edge.fixedCoord + stopLineSign * 2.5;
      const stopLineGeo = isXAxis
        ? new THREE.PlaneGeometry(0.45, perimSpan)
        : new THREE.PlaneGeometry(perimSpan, 0.45);
      stopLineGeo.rotateX(-Math.PI / 2);
      const stopLineMesh = new THREE.Mesh(stopLineGeo, this.whitePaintMat);
      stopLineMesh.name = `ScrambleStopLine_${edge.name}`;
      stopLineMesh.userData.markingType = "StopLine";
      stopLineMesh.position.set(isXAxis ? stopLineCoord : 0, 0.024, isXAxis ? 0 : stopLineCoord);
      stopLineMesh.receiveShadow = true;
      scrambleInterGroup.add(stopLineMesh);
    }

    return scrambleInterGroup;
  }

  /**
   * 指示標示（111 / 206）: 「交差点内の進行方向別通行区分・右折直進誘導破線（ドットライン＆横断歩道標示）」
   * How: 交差点パッドの4方向接続口に横断歩道（ゼブラストライプ＋進行方向片側停止線）を配置し、
   * 横断歩道同士が交差点四隅で絶対に重ならないよう対向方向の横断歩道内縁より内側へスパンを制限する。
   * また交差点内のガイドドットは主幹方向のみに引き、縦横の破線が格子状（#）に交差・重複するのを防ぐ。
   */
  public createIntersectionMarkings(
    widthX: number,
    depthZ: number,
    options: {
      lanesX?: number; // 南北道路（X方向幅）の片側車線数
      lanesZ?: number; // 東西道路（Z方向奥行）の片側車線数
      hasCrosswalks?: boolean;
      hasCenterDiamond?: boolean;
      crosswalkN?: boolean;
      crosswalkS?: boolean;
      crosswalkE?: boolean;
      crosswalkW?: boolean;
      hasGuideDots?: boolean;
    } = {},
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = "IntersectionMarkings";
    group.position.y = 0.022;

    const lanesX = options.lanesX ?? (widthX >= 28 ? 3 : widthX >= 20 ? 2 : 1);
    const lanesZ = options.lanesZ ?? (depthZ >= 28 ? 3 : depthZ >= 20 ? 2 : 1);
    const hasCrosswalks = options.hasCrosswalks ?? true;
    const hasGuideDots = options.hasGuideDots ?? true;
    const hasCenterDiamond = options.hasCenterDiamond ?? (lanesX >= 2 && lanesZ >= 2);

    const halfW = widthX * 0.5;
    const halfD = depthZ * 0.5;
    const cwDepth = JAPANESE_ROAD_LAW_SPEC.crosswalk.intersectionDepthM; // 横断歩道奥行き 3.5m
    const stripeW = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeWidthM; // 45cm
    const stripeGap = JAPANESE_ROAD_LAW_SPEC.crosswalk.stripeGapM; // 45cm
    const step = stripeW + stripeGap;
    const nsStopWidth = resolveStopLineWidth(lanesX);
    const ewStopWidth = resolveStopLineWidth(lanesZ);
    const stopGapFromCrosswalk = JAPANESE_ROAD_LAW_SPEC.stopLine.distanceBeforeCrosswalkEdgeM; // 1.5m

    const laneWidthX = lanesX >= 2 ? 3.5 : 3.25;
    const laneWidthZ = lanesZ >= 2 ? 3.5 : 3.25;
    const carriagewayWidthX = lanesX * 2 * laneWidthX;
    const carriagewayWidthZ = lanesZ * 2 * laneWidthZ;

    // 横断歩道中心の交差点端からの配置位置（外側に法定 1.5m 離隔＋停止線全幅がパッド内に収まるよう配置）
    const zEdgeOffset = Math.max(
      3.2,
      halfD - cwDepth * 0.5 - stopGapFromCrosswalk - nsStopWidth - 0.15,
    );
    const xEdgeOffset = Math.max(
      3.2,
      halfW - cwDepth * 0.5 - stopGapFromCrosswalk - ewStopWidth - 0.15,
    );

    // 東西横断歩道の内側縁（|x| = xEdgeOffset - cwDepth * 0.5）および南北車道幅の両方から 0.65m 以上のクリアランスを確保
    const maxSafeNsHalfSpan = Math.min(
      carriagewayWidthX * 0.5 - 0.45,
      xEdgeOffset - cwDepth * 0.5 - 0.65,
    );
    const maxSafeEwHalfSpan = Math.min(
      carriagewayWidthZ * 0.5 - 0.45,
      zEdgeOffset - cwDepth * 0.5 - 0.65,
    );

    if (hasCrosswalks) {
      // 1. 南北端（+Z / -Z 側）の横断歩道（X方向にストライプが並ぶ）＋ 左側通行進入車線の停止線（指示標示 203）
      const nsSpan = Math.max(2.7, maxSafeNsHalfSpan * 2);
      const nsCount = Math.max(2, Math.floor((nsSpan + stripeGap) / step));
      const nsTotalSpan = nsCount * stripeW + (nsCount - 1) * stripeGap;
      const nsStartX = -nsTotalSpan * 0.5 + stripeW * 0.5;
      const nsHalfStopSpan = Math.max(
        1.5,
        Math.min(carriagewayWidthX * 0.5, maxSafeNsHalfSpan) - 0.5,
      );
      const nsStopCenterX = 0.25 + nsHalfStopSpan * 0.5;

      for (const zSign of [-1, 1]) {
        const isSouthEnabled = zSign < 0 && (options.crosswalkS ?? true);
        const isNorthEnabled = zSign > 0 && (options.crosswalkN ?? true);
        const shouldDrawNS = isSouthEnabled || isNorthEnabled;
        if (!shouldDrawNS) {
          continue;
        }
        const cwZ = zSign * zEdgeOffset;
        for (let i = 0; i < nsCount; i++) {
          const sx = nsStartX + i * step;
          const geo = new THREE.PlaneGeometry(stripeW, cwDepth);
          geo.rotateX(-Math.PI / 2);
          attachMarkingWearAttribute(
            geo,
            packMarkingWearTuple(sampleMarkingWearAt("crosswalk", sx, cwZ, i * 29 + zSign * 3)),
          );
          const mesh = new THREE.Mesh(geo, this.whitePaintMat);
          mesh.name = `IntersectionCrosswalk_NS_${zSign > 0 ? "North" : "South"}`;
          mesh.userData.markingType = "IntersectionCrosswalkNS";
          mesh.position.set(sx, 0, cwZ);
          group.add(mesh);
        }

        // 左側通行の交差点停止線（指示標示 203：2車線以上 45cm / 1車線 30cm、横断歩道外縁から手前 1.5m）
        // 南側横断歩道（zSign < 0）には +Z 進行（x > 0）、北側横断歩道（zSign > 0）には -Z 進行（x < 0）の進入車線手前に配置
        const stopLineZ =
          zSign * (zEdgeOffset + cwDepth * 0.5 + stopGapFromCrosswalk + nsStopWidth * 0.5);
        const isStopWithinPadZ = Math.abs(stopLineZ) + nsStopWidth * 0.5 <= halfD + 0.05;
        if (isStopWithinPadZ) {
          const stopGeo = new THREE.PlaneGeometry(nsHalfStopSpan, nsStopWidth);
          stopGeo.rotateX(-Math.PI / 2);
          const stopMesh = new THREE.Mesh(stopGeo, this.whitePaintMat);
          stopMesh.name = `IntersectionStopLine_NS_${zSign > 0 ? "NorthOncoming" : "SouthInbound"}`;
          stopMesh.userData.markingType = "IntersectionStopLine";
          stopMesh.position.set(zSign < 0 ? nsStopCenterX : -nsStopCenterX, 0, stopLineZ);
          group.add(stopMesh);
        }
      }

      // 2. 東西端（+X / -X 側）の横断歩道（Z方向にストライプが並ぶ）＋ 左側通行進入車線の停止線（指示標示 203）
      const ewSpan = Math.max(2.7, maxSafeEwHalfSpan * 2);
      const ewCount = Math.max(2, Math.floor((ewSpan + stripeGap) / step));
      const ewTotalSpan = ewCount * stripeW + (ewCount - 1) * stripeGap;
      const ewStartZ = -ewTotalSpan * 0.5 + stripeW * 0.5;
      const ewHalfStopSpan = Math.max(
        1.5,
        Math.min(carriagewayWidthZ * 0.5, maxSafeEwHalfSpan) - 0.5,
      );
      const ewStopCenterZ = 0.25 + ewHalfStopSpan * 0.5;

      for (const xSign of [-1, 1]) {
        const isWestEnabled = xSign < 0 && (options.crosswalkW ?? true);
        const isEastEnabled = xSign > 0 && (options.crosswalkE ?? true);
        const shouldDrawEW = isWestEnabled || isEastEnabled;
        if (!shouldDrawEW) {
          continue;
        }
        const cwX = xSign * xEdgeOffset;
        for (let i = 0; i < ewCount; i++) {
          const sz = ewStartZ + i * step;
          const geo = new THREE.PlaneGeometry(cwDepth, stripeW);
          geo.rotateX(-Math.PI / 2);
          attachMarkingWearAttribute(
            geo,
            packMarkingWearTuple(sampleMarkingWearAt("crosswalk", cwX, sz, i * 31 + xSign * 5)),
          );
          const mesh = new THREE.Mesh(geo, this.whitePaintMat);
          mesh.name = `IntersectionCrosswalk_EW_${xSign > 0 ? "East" : "West"}`;
          mesh.userData.markingType = "IntersectionCrosswalkEW";
          mesh.position.set(cwX, 0, sz);
          group.add(mesh);
        }

        // 左側通行の東西進入停止線：西側横断歩道（xSign < 0, +X 進行）は左側（z < 0）、東側横断歩道（xSign > 0, -X 進行）は左側（z > 0）
        const stopLineX =
          xSign * (xEdgeOffset + cwDepth * 0.5 + stopGapFromCrosswalk + ewStopWidth * 0.5);
        const isStopWithinPadX = Math.abs(stopLineX) + ewStopWidth * 0.5 <= halfW + 0.05;
        if (isStopWithinPadX) {
          const stopGeo = new THREE.PlaneGeometry(ewStopWidth, ewHalfStopSpan);
          stopGeo.rotateX(-Math.PI / 2);
          const stopMesh = new THREE.Mesh(stopGeo, this.whitePaintMat);
          stopMesh.name = `IntersectionStopLine_EW_${xSign > 0 ? "EastWestbound" : "WestEastbound"}`;
          stopMesh.userData.markingType = "IntersectionStopLine";
          stopMesh.position.set(stopLineX, 0, xSign < 0 ? -ewStopCenterZ : ewStopCenterZ);
          group.add(stopMesh);
        }
      }
    }

    // 3. 交差点内の直進車線誘導ドット破線（Keystone / ガイドライン：長さ 0.9m, 幅 0.15m, 間隔 2.8m）
    // Why 南北・東西の両方にドット破線を格子状（#）に引かず主幹道路方向のみに限定するか:
    // 交差点内で縦横両方向の破線を同時に引くと、車線境界線が交差点内で十字に交差して視覚的ノイズ・標示重複を生むため。
    // また横断歩道内縁から 1.4m 以上内側、かつ中央ダイヤマーク（|z|, |x| <= 1.6m）を除外した区間のみに配置する。
    const safeInnerHalfZ = Math.max(0, zEdgeOffset - cwDepth * 0.5 - 1.4);
    const safeInnerHalfX = Math.max(0, xEdgeOffset - cwDepth * 0.5 - 1.4);
    const dotLen = 0.9;
    const dotStep = 2.8;
    const centerDiamondClearance = hasCenterDiamond ? 1.6 : 0.4;

    const isPrimaryNS = lanesX >= lanesZ;
    if (hasGuideDots && isPrimaryNS && lanesX >= 2 && safeInnerHalfZ >= 2.2) {
      const xOffsets = [-laneWidthX, laneWidthX];
      for (const lx of xOffsets) {
        const isWithinEwClearance = Math.abs(lx) <= safeInnerHalfX;
        if (!isWithinEwClearance) {
          continue;
        }
        for (
          let z = -safeInnerHalfZ + dotLen * 0.5;
          z <= safeInnerHalfZ - dotLen * 0.5;
          z += dotStep
        ) {
          const isNearCenter = Math.abs(z) < centerDiamondClearance;
          if (isNearCenter) {
            continue;
          }
          const dotGeo = new THREE.PlaneGeometry(0.15, dotLen);
          dotGeo.rotateX(-Math.PI / 2);
          const dotMesh = new THREE.Mesh(dotGeo, this.whitePaintMat);
          dotMesh.name = "IntersectionGuideDot_NS";
          dotMesh.userData.markingType = "IntersectionGuideDot";
          dotMesh.position.set(lx, -0.001, z);
          group.add(dotMesh);
        }
      }
    } else if (hasGuideDots && !isPrimaryNS && lanesZ >= 2 && safeInnerHalfX >= 2.2) {
      const zOffsets = [-laneWidthZ, laneWidthZ];
      for (const lz of zOffsets) {
        const isWithinNsClearance = Math.abs(lz) <= safeInnerHalfZ;
        if (!isWithinNsClearance) {
          continue;
        }
        for (
          let x = -safeInnerHalfX + dotLen * 0.5;
          x <= safeInnerHalfX - dotLen * 0.5;
          x += dotStep
        ) {
          const isNearCenter = Math.abs(x) < centerDiamondClearance;
          if (isNearCenter) {
            continue;
          }
          const dotGeo = new THREE.PlaneGeometry(dotLen, 0.15);
          dotGeo.rotateX(-Math.PI / 2);
          const dotMesh = new THREE.Mesh(dotGeo, this.whitePaintMat);
          dotMesh.name = "IntersectionGuideDot_EW";
          dotMesh.userData.markingType = "IntersectionGuideDot";
          dotMesh.position.set(x, -0.001, lz);
          group.add(dotMesh);
        }
      }
    }

    // 4. 幹線交差点の中央右折ガイドマーク（日本の主要交差点にある中心ひし形 ◇）
    // Why diamondAngles を [-Math.PI / 4, Math.PI / 4, Math.PI / 4, -Math.PI / 4] にするか:
    // PlaneGeometry を rotateX(-Math.PI / 2) した後に Y軸回転を掛ける際、
    // 符号が逆だと 4 本の辺が外周のひし形（◇）ではなく中心で交差する「×」になってしまうため。
    if (hasCenterDiamond) {
      const dSize = 1.35;
      const dThick = 0.2;
      const diamondAngles = [-Math.PI / 4, Math.PI / 4, Math.PI / 4, -Math.PI / 4];
      const diamondPos = [
        { x: -0.45, z: -0.45 },
        { x: 0.45, z: -0.45 },
        { x: -0.45, z: 0.45 },
        { x: 0.45, z: 0.45 },
      ];
      for (let i = 0; i < 4; i++) {
        const barGeo = new THREE.PlaneGeometry(dThick, dSize);
        barGeo.rotateX(-Math.PI / 2);
        const bar = new THREE.Mesh(barGeo, this.whitePaintMat);
        bar.name = "IntersectionCenterDiamond_Edge";
        bar.userData.markingType = "IntersectionCenterDiamond";
        bar.position.set(diamondPos[i].x, 0.001, diamondPos[i].z);
        bar.rotation.y = diamondAngles[i];
        group.add(bar);
      }
    }

    return group;
  }

  /**
   * ルールエンジンが出力した RoadRulePlan から、直線道路の全路面標示
   * （中央線・車線境界線・進路変更禁止黄実線・車道外側線・横断歩道・停止線・導流帯・矢印・ダイヤ・速度・止まれ）
   * を一括自動描画する。
   */
  public renderRoadMarkingPlan(
    plan: RoadRulePlan,
    options: {
      shoulderOffsets?: readonly [number, number];
      skipCenterLine?: boolean;
    } = {},
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = `RuleDrivenRoadMarkings_${plan.roadId}`;
    group.userData.roadRulePlan = plan;

    // 1. 中央線（白実線・白複線・白破線・黄実線・黄複線を自動描画）
    const shouldDrawCenter =
      !options.skipCenterLine &&
      plan.medianWidthM <= 0 &&
      plan.centerLine.style !== "none" &&
      plan.centerLine.style !== "raised_median";
    if (shouldDrawCenter) {
      const isDoubleWhite = plan.centerLine.style === "double_white";
      const isYellow =
        plan.centerLine.style === "yellow_solid" || plan.centerLine.style === "double_yellow";
      const centerLine = this.createCenterLine(
        plan.lengthM,
        isYellow,
        plan.centerLineExcludeRanges,
        plan.lanesPerDirection,
        { doubleWhite: isDoubleWhite },
      );
      group.add(centerLine);
    }

    // 2. 車両通行帯境界線（白破線 + 進路変更禁止黄色実線 102の2）
    const shouldDrawDividers =
      plan.laneDivider.style !== "none" && plan.laneDividerOffsetsM.length > 0;
    if (shouldDrawDividers) {
      const dividers = this.createLaneDividers(
        plan.lengthM,
        plan.laneDividerOffsetsM,
        plan.crosswalkExcludeRanges,
        {
          inboundYellowZRanges: plan.noLaneChange.inboundRanges,
          oncomingYellowZRanges: plan.noLaneChange.oncomingRanges,
        },
      );
      group.add(dividers);
    }

    // 3. 車道外側線（区画線 201）
    const shouldDrawShoulders = plan.shoulderLine.style !== "none";
    if (shouldDrawShoulders) {
      const [leftOff, rightOff] = options.shoulderOffsets ?? plan.shoulderLine.offsetsM;
      const shoulderLines = this.createShoulderLines(
        plan.lengthM,
        leftOff,
        rightOff,
        plan.crosswalkExcludeRanges,
      );
      group.add(shoulderLines);
    }

    // 4. 横断歩道（201）＋停止線（203）
    for (const cw of plan.crosswalks) {
      group.add(this.createCrosswalk(cw.spanWidthM, cw.positionM, plan.lanesPerDirection));
    }

    // 5. 導流帯（ゼブラゾーン: 208の2）
    for (const zebra of plan.zebraZones) {
      group.add(this.createZebraZoneMarking(zebra.widthM, zebra.lengthM, zebra.centerPosM));
    }

    // 6. 路面「止まれ」標示
    for (const st of plan.stopTexts) {
      group.add(this.createStopTextRoadMarking(st.centerX, st.positionM, st.rotationY));
    }

    // 7. 進行方向別通行区分矢印（110）
    for (const arr of plan.laneArrows) {
      group.add(
        this.createLaneArrowMarking(arr.centerX, arr.positionM, arr.arrowType, arr.rotationY),
      );
    }

    // 8. 横断歩道予告ダイヤマーク（210: ◇、無信号横断歩道のみ）
    for (const diamond of plan.crosswalkDiamonds) {
      group.add(this.createCrosswalkDiamondMarking(diamond.centerX, diamond.positionM));
    }

    // 9. 路面最高速度標示
    for (const speed of plan.speedMarkings) {
      group.add(
        this.createSpeedLimitRoadMarking(
          speed.centerX,
          speed.positionM,
          speed.speedLimitKmh,
          speed.rotationY,
        ),
      );
    }

    return group;
  }

  /**
   * ルールエンジンが出力した IntersectionRulePlan から交差点標示を一括描画する。
   */
  public renderIntersectionMarkingPlan(plan: IntersectionRulePlan): THREE.Group {
    const group = this.createIntersectionMarkings(plan.widthXM, plan.depthZM, {
      lanesX: plan.lanesX,
      lanesZ: plan.lanesZ,
      hasCrosswalks: plan.hasCrosswalks,
      hasCenterDiamond: plan.hasCenterDiamond,
      hasGuideDots: plan.hasGuideDots,
      crosswalkN: plan.arms.north.enabled,
      crosswalkS: plan.arms.south.enabled,
      crosswalkE: plan.arms.east.enabled,
      crosswalkW: plan.arms.west.enabled,
    });
    group.userData.intersectionRulePlan = plan;
    return group;
  }
}
