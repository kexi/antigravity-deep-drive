import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { WorldChunkId } from "../../city/openWorldStreaming";
import { logger } from "../../core/logger";
import { configureSharpTexture, createHiResCanvas2D } from "../../textures/canvasTextureUtils";
import type { GraphicsQuality } from "../../types";
import type { SidewalkDistrictPresetId, SidewalkSegmentRecord } from "../sidewalks/sidewalkSchema";
import {
  createSeededRandom,
  DEFAULT_UTILITY_POLE_AREA_POLICIES,
  evaluateCatenaryPoint,
  hashStringToSeed,
  resolveUtilityPoleAreaPolicy,
  UtilityPoleNetworkSummarySchema,
  UtilityPolePlacementSchema,
  UtilityPoleWireSpanSchema,
  type UtilityPoleAreaId,
  type UtilityPoleAreaPolicy,
  type UtilityPoleAreaPolicyOverrides,
  type UtilityPoleNetworkSummary,
  type UtilityPolePlacement,
  type UtilityPoleWireSpan,
  type UtilityPoleWireTier,
} from "./utilityPoleSchema";

/**
 * 日本のコンクリート電柱用プロシージャル共有テクスチャ（コンクリート表面・雨水汚れ・黄黒反射警戒帯・街区表示板）。
 *
 * Why 1枚の CanvasTexture へ警戒帯・管理札を焼き込むか:
 * 反射帯や管理札を別メッシュ・別マテリアルへ分離するとチャンクごとに 2〜3 ドローコール増えるため、
 * 円柱 UV（v=0 が地際、v=1 が柱頂）へ高精細描画して主柱 1 InstancedMesh のまま日本電柱の記号性を再現する。
 */
function createConcreteUtilityPoleTexture(): THREE.CanvasTexture | null {
  const hiRes = createHiResCanvas2D(256, 1024, 1);
  if (!hiRes) {
    return null;
  }
  const { canvas, ctx } = hiRes;
  const rng = createSeededRandom(9012026);

  // 1. ベース: プレキャスト遠心コンクリート（下部は雨跳ねでやや暗く、上部は日焼けで明るめ）
  const baseGrad = ctx.createLinearGradient(0, 0, 0, 1024);
  baseGrad.addColorStop(0.0, "#c8ccd0");
  baseGrad.addColorStop(0.25, "#bfc4c9");
  baseGrad.addColorStop(0.75, "#aeb4ba");
  baseGrad.addColorStop(0.9, "#8e949b");
  baseGrad.addColorStop(1.0, "#6d7379");
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, 256, 1024);

  // 2. コンクリート骨材・型枠縦シーム・雨水垂れウェザリング
  for (let i = 0; i < 1800; i += 1) {
    const gx = Math.floor(rng() * 256);
    const gy = Math.floor(rng() * 1024);
    const gw = 1 + Math.floor(rng() * 3);
    const gh = 1 + Math.floor(rng() * 5);
    const bright = rng() > 0.5;
    ctx.fillStyle = bright ? "rgba(245, 248, 250, 0.08)" : "rgba(42, 47, 54, 0.09)";
    ctx.fillRect(gx, gy, gw, gh);
  }
  for (let i = 0; i < 24; i += 1) {
    const sx = Math.floor(rng() * 256);
    const sy = Math.floor(rng() * 480);
    const sh = 120 + Math.floor(rng() * 360);
    ctx.fillStyle = "rgba(55, 62, 70, 0.08)";
    ctx.fillRect(sx, sy, 2, sh);
  }
  // 腕金・バンド下のわずかな錆だれ痕（Canvas y=0 が柱頂 v=1）
  for (const bandY of [68, 178, 290]) {
    const rustGrad = ctx.createLinearGradient(0, bandY, 0, bandY + 46);
    rustGrad.addColorStop(0, "rgba(118, 76, 48, 0.24)");
    rustGrad.addColorStop(1, "rgba(118, 76, 48, 0.0)");
    ctx.fillStyle = rustGrad;
    ctx.fillRect(0, bandY, 256, 46);
  }

  // 3. 黄黒の斜め反射警戒巻きカバー（地上 0.65m..1.85m 相当 → Canvas y = 850..960）
  const wrapTop = 850;
  const wrapHeight = 110;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, wrapTop, 256, wrapHeight);
  ctx.clip();
  ctx.fillStyle = "#eab308";
  ctx.fillRect(0, wrapTop, 256, wrapHeight);
  ctx.fillStyle = "#181c22";
  for (let x = -128; x < 384; x += 40) {
    ctx.beginPath();
    ctx.moveTo(x, wrapTop + wrapHeight);
    ctx.lineTo(x + 20, wrapTop + wrapHeight);
    ctx.lineTo(x + 68, wrapTop);
    ctx.lineTo(x + 48, wrapTop);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
  // 上下留めバンド
  ctx.fillStyle = "#3f4650";
  ctx.fillRect(0, wrapTop - 4, 256, 5);
  ctx.fillRect(0, wrapTop + wrapHeight, 256, 5);

  // 4. 青い街区表示板・電力番号札（地上 2.4m..3.1m 相当 → Canvas y = 735..805）
  ctx.fillStyle = "#1d4ed8";
  ctx.fillRect(102, 742, 52, 62);
  ctx.strokeStyle = "#e2e8f0";
  ctx.lineWidth = 2;
  ctx.strokeRect(104, 744, 48, 58);
  ctx.fillStyle = "#f8fafc";
  ctx.fillRect(122, 752, 12, 10);
  ctx.fillRect(122, 768, 12, 10);
  ctx.fillRect(122, 784, 12, 10);

  // 電力・通信管理バンド（細い白札）
  ctx.fillStyle = "#e2e8f0";
  ctx.fillRect(18, 760, 26, 36);
  ctx.fillStyle = "#dc2626";
  ctx.fillRect(20, 762, 22, 8);
  ctx.fillStyle = "#1f2937";
  ctx.fillRect(22, 775, 18, 4);
  ctx.fillRect(22, 784, 18, 4);

  const tex = configureSharpTexture(new THREE.CanvasTexture(canvas), {
    tier: "building",
  });
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

interface ColoredPartSpec {
  readonly geometry: THREE.BufferGeometry;
  readonly colorHex: number;
  readonly position?: readonly [number, number, number];
  readonly rotation?: readonly [number, number, number];
}

/**
 * 複数パーツを頂点カラー付き単一 BufferGeometry へ統合する。
 * UV 属性を除去して非インデックス化することで属性不一致による mergeGeometries 失敗を防ぐ。
 */
function mergeColoredParts(parts: ReadonlyArray<ColoredPartSpec>): THREE.BufferGeometry {
  const prepared: THREE.BufferGeometry[] = [];
  const tempColor = new THREE.Color();
  const matrix = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const scale = new THREE.Vector3(1, 1, 1);

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const base = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry.clone();
    if (base.getAttribute("uv")) {
      base.deleteAttribute("uv");
    }
    if (!base.getAttribute("normal")) {
      base.computeVertexNormals();
    }
    if (part.position || part.rotation) {
      pos.set(part.position?.[0] ?? 0, part.position?.[1] ?? 0, part.position?.[2] ?? 0);
      euler.set(part.rotation?.[0] ?? 0, part.rotation?.[1] ?? 0, part.rotation?.[2] ?? 0);
      quat.setFromEuler(euler);
      matrix.compose(pos, quat, scale);
      base.applyMatrix4(matrix);
    }

    const count = base.getAttribute("position").count;
    const colors = new Float32Array(count * 3);
    tempColor.setHex(part.colorHex);
    for (let v = 0; v < count; v += 1) {
      colors[v * 3] = tempColor.r;
      colors[v * 3 + 1] = tempColor.g;
      colors[v * 3 + 2] = tempColor.b;
    }
    base.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    prepared.push(base);
    part.geometry.dispose();
  }

  const merged = mergeGeometries(prepared, false);
  for (let i = 0; i < prepared.length; i += 1) {
    prepared[i].dispose();
  }
  if (!merged) {
    return new THREE.BoxGeometry(0.1, 0.1, 0.1);
  }
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  return merged;
}

/**
 * 2点間を結ぶ斜めブレース用シリンダ（ローカル空間）を生成する。
 */
function createStrutGeometry(
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  radius: number,
): THREE.BufferGeometry {
  const a = new THREE.Vector3(from[0], from[1], from[2]);
  const b = new THREE.Vector3(to[0], to[1], to[2]);
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = Math.max(0.02, dir.length());
  const mid = new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);
  const geo = new THREE.CylinderGeometry(radius, radius, len, 6, 1);
  const quat = new THREE.Quaternion().setFromUnitVectors(
    new THREE.Vector3(0, 1, 0),
    dir.normalize(),
  );
  const mat = new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(1, 1, 1));
  geo.applyMatrix4(mat);
  return geo;
}

/**
 * 柱頂（ローカル y = 0）基準の腕金・V字ブレース・碍子・通信線支持腕金・足場ボルト統合ジオメトリ。
 */
function createPoleHardwareGeometry(): THREE.BufferGeometry {
  const steelHex = 0x8a94a0;
  const darkSteelHex = 0x5c6672;
  const porcelainHex = 0xf0f4f8;
  const parts: ColoredPartSpec[] = [];

  // 頂部キャップ
  parts.push({
    geometry: new THREE.CylinderGeometry(0.095, 0.108, 0.08, 10),
    colorHex: darkSteelHex,
    position: [0, 0.02, 0],
  });

  // 1段目: 高圧 6.6kV 腕金（幅 1.70m, y = -0.62, z = +0.13）＋バンド＋V字斜めブレース＋白磁器ピン碍子 3連
  parts.push({
    geometry: new THREE.BoxGeometry(1.7, 0.075, 0.075),
    colorHex: steelHex,
    position: [0, -0.62, 0.13],
  });
  parts.push({
    geometry: new THREE.CylinderGeometry(0.125, 0.125, 0.11, 10),
    colorHex: darkSteelHex,
    position: [0, -0.62, 0],
  });
  parts.push({
    geometry: createStrutGeometry([-0.58, -0.65, 0.13], [0, -1.16, 0.09], 0.016),
    colorHex: steelHex,
  });
  parts.push({
    geometry: createStrutGeometry([0.58, -0.65, 0.13], [0, -1.16, 0.09], 0.016),
    colorHex: steelHex,
  });
  for (const insX of [-0.74, 0, 0.74]) {
    parts.push({
      geometry: new THREE.CylinderGeometry(0.032, 0.044, 0.16, 8),
      colorHex: porcelainHex,
      position: [insX, -0.51, 0.13],
    });
    parts.push({
      geometry: new THREE.CylinderGeometry(0.064, 0.068, 0.032, 8),
      colorHex: porcelainHex,
      position: [insX, -0.53, 0.13],
    });
  }

  // 2段目: 低圧 100/200V 配電腕金（幅 1.26m, y = -1.78, z = +0.13）＋バンド＋V字ブレース＋磁器碍子 2連
  parts.push({
    geometry: new THREE.BoxGeometry(1.26, 0.065, 0.065),
    colorHex: steelHex,
    position: [0, -1.78, 0.13],
  });
  parts.push({
    geometry: new THREE.CylinderGeometry(0.132, 0.132, 0.1, 10),
    colorHex: darkSteelHex,
    position: [0, -1.78, 0],
  });
  parts.push({
    geometry: createStrutGeometry([-0.44, -1.81, 0.13], [0, -2.22, 0.09], 0.015),
    colorHex: steelHex,
  });
  parts.push({
    geometry: createStrutGeometry([0.44, -1.81, 0.13], [0, -2.22, 0.09], 0.015),
    colorHex: steelHex,
  });
  for (const insX of [-0.52, 0.52]) {
    parts.push({
      geometry: new THREE.CylinderGeometry(0.028, 0.038, 0.14, 8),
      colorHex: porcelainHex,
      position: [insX, -1.68, 0.13],
    });
    parts.push({
      geometry: new THREE.CylinderGeometry(0.055, 0.058, 0.028, 8),
      colorHex: porcelainHex,
      position: [insX, -1.7, 0.13],
    });
  }

  // 3段目: 通信線・光ケーブル支持腕金（y = -3.02 / -3.38）
  parts.push({
    geometry: new THREE.BoxGeometry(0.76, 0.052, 0.052),
    colorHex: darkSteelHex,
    position: [0, -3.02, 0.12],
  });
  parts.push({
    geometry: new THREE.CylinderGeometry(0.14, 0.14, 0.09, 10),
    colorHex: darkSteelHex,
    position: [0, -3.02, 0],
  });
  parts.push({
    geometry: new THREE.BoxGeometry(0.68, 0.044, 0.044),
    colorHex: darkSteelHex,
    position: [0, -3.38, 0.12],
  });
  parts.push({
    geometry: new THREE.CylinderGeometry(0.144, 0.144, 0.08, 10),
    colorHex: darkSteelHex,
    position: [0, -3.38, 0],
  });

  // 足場ステップボルト（交互配置 10段）
  for (let i = 0; i < 10; i += 1) {
    const sign = i % 2 === 0 ? 1 : -1;
    parts.push({
      geometry: new THREE.BoxGeometry(0.16, 0.022, 0.022),
      colorHex: darkSteelHex,
      position: [sign * 0.18, -2.35 - i * 0.48, 0],
    });
  }

  return mergeColoredParts(parts);
}

/**
 * 柱上変圧器（トランスバケツ: 鋼製ドラム・天蓋・放熱フィン・取付金具・高圧ブッシング碍子・リード線）統合ジオメトリ。
 */
function createPoleTransformerGeometry(): THREE.BufferGeometry {
  const tankHex = 0xa2adb8;
  const lidHex = 0x7e8995;
  const bracketHex = 0x5c6672;
  const porcelainHex = 0xf0f4f8;
  const leadHex = 0x1a1f27;
  const parts: ColoredPartSpec[] = [];

  // 変圧器本体ドラム
  parts.push({
    geometry: new THREE.CylinderGeometry(0.235, 0.225, 0.86, 12),
    colorHex: tankHex,
    position: [0, 0, -0.44],
  });
  // 天蓋フランジ
  parts.push({
    geometry: new THREE.CylinderGeometry(0.265, 0.255, 0.06, 12),
    colorHex: lidHex,
    position: [0, 0.45, -0.44],
  });
  // 放熱フィン 4枚
  for (const angle of [-0.75, -0.25, 0.25, 0.75]) {
    const fx = Math.sin(angle) * 0.25;
    const fz = -0.44 - Math.cos(angle) * 0.25;
    parts.push({
      geometry: new THREE.BoxGeometry(0.032, 0.64, 0.062),
      colorHex: lidHex,
      position: [fx, -0.02, fz],
      rotation: [0, -angle, 0],
    });
  }
  // 柱取付ハンガー＆バンド
  for (const by of [0.22, -0.22]) {
    parts.push({
      geometry: new THREE.BoxGeometry(0.11, 0.075, 0.28),
      colorHex: bracketHex,
      position: [0, by, -0.2],
    });
    parts.push({
      geometry: new THREE.CylinderGeometry(0.145, 0.145, 0.07, 10),
      colorHex: bracketHex,
      position: [0, by, 0],
    });
  }
  // 高圧ブッシング碍子 2本＋上部リード線
  for (const bx of [-0.09, 0.09]) {
    parts.push({
      geometry: new THREE.CylinderGeometry(0.024, 0.032, 0.18, 8),
      colorHex: porcelainHex,
      position: [bx, 0.56, -0.44],
    });
    parts.push({
      geometry: createStrutGeometry([bx, 0.64, -0.44], [bx * 2.6, 1.15, -0.1], 0.011),
      colorHex: leadHex,
    });
  }

  return mergeColoredParts(parts);
}

/**
 * 通信線クロージャ（光ケーブル接続箱）統合ジオメトリ（High 品質ディテール用）。
 */
function createTelecomClosureBoxGeometry(): THREE.BufferGeometry {
  const boxHex = 0x222832;
  const bracketHex = 0x5c6672;
  return mergeColoredParts([
    {
      geometry: new THREE.BoxGeometry(0.18, 0.15, 0.56),
      colorHex: boxHex,
      position: [0, 0, 0.14],
    },
    {
      geometry: new THREE.BoxGeometry(0.06, 0.18, 0.08),
      colorHex: bracketHex,
      position: [0, 0.12, 0.14],
    },
  ]);
}

interface WireAnchorSpec {
  readonly kind: "hv" | "lv" | "telecom";
  readonly tier: UtilityPoleWireTier;
  readonly localX: number;
  readonly topOffsetY: number;
  readonly localZ: number;
  readonly radiusMeters: number;
  readonly sagRatio: number;
}

const HV_ANCHOR_SPECS: ReadonlyArray<WireAnchorSpec> = [
  {
    kind: "hv",
    tier: "primary",
    localX: -0.74,
    topOffsetY: -0.44,
    localZ: 0.13,
    radiusMeters: 0.017,
    sagRatio: 0.022,
  },
  {
    kind: "hv",
    tier: "primary",
    localX: 0.74,
    topOffsetY: -0.44,
    localZ: 0.13,
    radiusMeters: 0.017,
    sagRatio: 0.022,
  },
  {
    kind: "hv",
    tier: "secondary",
    localX: 0.0,
    topOffsetY: -0.44,
    localZ: 0.13,
    radiusMeters: 0.016,
    sagRatio: 0.021,
  },
];

const LV_ANCHOR_SPECS: ReadonlyArray<WireAnchorSpec> = [
  {
    kind: "lv",
    tier: "detail",
    localX: -0.52,
    topOffsetY: -1.61,
    localZ: 0.13,
    radiusMeters: 0.015,
    sagRatio: 0.026,
  },
  {
    kind: "lv",
    tier: "detail",
    localX: 0.52,
    topOffsetY: -1.61,
    localZ: 0.13,
    radiusMeters: 0.015,
    sagRatio: 0.026,
  },
];

const TELECOM_ANCHOR_SPECS: ReadonlyArray<WireAnchorSpec> = [
  {
    kind: "telecom",
    tier: "primary",
    localX: 0.0,
    topOffsetY: -3.04,
    localZ: 0.12,
    radiusMeters: 0.027,
    sagRatio: 0.032,
  },
  {
    kind: "telecom",
    tier: "secondary",
    localX: -0.3,
    topOffsetY: -3.38,
    localZ: 0.12,
    radiusMeters: 0.022,
    sagRatio: 0.036,
  },
  {
    kind: "telecom",
    tier: "detail",
    localX: 0.3,
    topOffsetY: -3.44,
    localZ: 0.12,
    radiusMeters: 0.02,
    sagRatio: 0.039,
  },
];

interface WireTubeAccumulator {
  positions: number[];
  normals: number[];
  indices: number[];
  vertexCount: number;
}

function createWireTubeAccumulator(): WireTubeAccumulator {
  return { positions: [], normals: [], indices: [], vertexCount: 0 };
}

const RADIAL_COS = [1.0, Math.cos((2 * Math.PI) / 3), Math.cos((4 * Math.PI) / 3)] as const;
const RADIAL_SIN = [0.0, Math.sin((2 * Math.PI) / 3), Math.sin((4 * Math.PI) / 3)] as const;

/**
 * 1 条のカテナリー架空電線を 3 角柱（3-sided smooth-normal tube）としてバッチバッファへ追記する。
 *
 * Why Line2 ではなく 3 角柱バッチメッシュを採用するか:
 * - 本アプリの `SceneDepthMsaaPass`（MSAA 4x + DepthTexture）および `DepthFogPass`・`MirrorRenderer` で
 *   標準 `MeshStandardMaterial` として自動深度・フォグ・鏡面反射・リサイズ非依存で描画でき、
 *   viewport `resolution` uniform 同期漏れや 1px WebGL 線幅上限によるチラつきを構造的に排除できるため。
 * - 配電線（細）と通信線束（太）の物理的な太さ差をワールド空間実寸で表現できるため。
 */
function appendCatenaryTubeToAccumulator(
  acc: WireTubeAccumulator,
  p0: { readonly x: number; readonly y: number; readonly z: number },
  p1: { readonly x: number; readonly y: number; readonly z: number },
  sagMeters: number,
  radiusMeters: number,
  segments = 8,
): void {
  const ringPts: Array<{ x: number; y: number; z: number }> = [];
  for (let s = 0; s <= segments; s += 1) {
    ringPts.push(evaluateCatenaryPoint(p0, p1, s / segments, sagMeters));
  }

  const baseVertex = acc.vertexCount;
  for (let s = 0; s <= segments; s += 1) {
    const curr = ringPts[s];
    const prev = ringPts[Math.max(0, s - 1)];
    const next = ringPts[Math.min(segments, s + 1)];

    let tx = next.x - prev.x;
    let ty = next.y - prev.y;
    let tz = next.z - prev.z;
    const tLen = Math.hypot(tx, ty, tz) || 1;
    tx /= tLen;
    ty /= tLen;
    tz /= tLen;

    // 基準上ベクトル (0, 1, 0) との外積で横方向法線 N を構築
    let nx = -tz;
    let ny = 0;
    let nz = tx;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen < 1e-4) {
      nx = 1;
      ny = 0;
      nz = 0;
    } else {
      nx /= nLen;
      nz /= nLen;
    }

    // 従法線 B = T × N
    const bx = ty * nz - tz * ny;
    const by = tz * nx - tx * nz;
    const bz = tx * ny - ty * nx;

    for (let r = 0; r < 3; r += 1) {
      const c = RADIAL_COS[r];
      const sn = RADIAL_SIN[r];
      const rnx = c * nx + sn * bx;
      const rny = c * ny + sn * by;
      const rnz = c * nz + sn * bz;
      acc.positions.push(
        curr.x + rnx * radiusMeters,
        curr.y + rny * radiusMeters,
        curr.z + rnz * radiusMeters,
      );
      acc.normals.push(rnx, rny, rnz);
    }
  }

  for (let s = 0; s < segments; s += 1) {
    const r0 = baseVertex + s * 3;
    const r1 = r0 + 3;
    for (let side = 0; side < 3; side += 1) {
      const nextSide = (side + 1) % 3;
      const a = r0 + side;
      const b = r0 + nextSide;
      const c = r1 + nextSide;
      const d = r1 + side;
      acc.indices.push(a, b, c, a, c, d);
    }
  }

  acc.vertexCount += (segments + 1) * 3;
}

function finalizeWireAccumulatorGeometry(acc: WireTubeAccumulator): THREE.BufferGeometry | null {
  if (acc.vertexCount === 0 || acc.indices.length === 0) {
    return null;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(acc.positions, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(acc.normals, 3));
  geo.setIndex(acc.indices);
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

function poleAnchorToWorld(
  pole: UtilityPolePlacement,
  localX: number,
  topOffsetY: number,
  localZ: number,
): { x: number; y: number; z: number } {
  const cosY = Math.cos(pole.yaw);
  const sinY = Math.sin(pole.yaw);
  return {
    x: pole.x + localX * cosY + localZ * sinY,
    y: pole.y + pole.heightMeters + topOffsetY,
    z: pole.z - localX * sinY + localZ * cosY,
  };
}

/**
 * 歩道ネットワーク外の広域道路コリドー（任意）から電柱を配置する際の入力仕様。
 */
export interface UtilityPoleCorridorInput {
  readonly id: string;
  readonly roadName: string;
  readonly points: ReadonlyArray<{ readonly x: number; readonly z: number }>;
  readonly lateralOffsetMeters: number;
  readonly curbHeightMeters?: number;
  readonly side?: "left" | "right";
  readonly sidewalkPresetId?: SidewalkDistrictPresetId;
}

export interface BuildUtilityPoleNetworkParams {
  readonly sidewalkSegments: ReadonlyArray<SidewalkSegmentRecord>;
  readonly extraCorridors?: ReadonlyArray<UtilityPoleCorridorInput>;
  readonly sampleGroundY: (x: number, z: number) => number;
  readonly isPointOnSidewalk?: (x: number, z: number) => boolean;
  readonly isBlockedPosition?: (x: number, z: number) => boolean;
  readonly occupiedPoints?: ReadonlyArray<{ readonly x: number; readonly z: number }>;
  readonly seed?: number;
  readonly areaPolicyOverrides?: UtilityPoleAreaPolicyOverrides;
  readonly quality?: GraphicsQuality;
}

interface InternalSpineSample {
  readonly x: number;
  readonly z: number;
  readonly tx: number;
  readonly tz: number;
  readonly widthMeters: number;
  readonly arcLen: number;
}

function buildArcSampledSpine(
  samples: ReadonlyArray<{
    readonly x: number;
    readonly z: number;
    readonly tx: number;
    readonly tz: number;
    readonly widthMeters: number;
  }>,
): InternalSpineSample[] {
  if (samples.length < 2) {
    return [];
  }
  const out: InternalSpineSample[] = [];
  let accum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    if (i > 0) {
      const prev = samples[i - 1];
      accum += Math.hypot(s.x - prev.x, s.z - prev.z);
    }
    const tLen = Math.hypot(s.tx, s.tz) || 1;
    out.push({
      x: s.x,
      z: s.z,
      tx: s.tx / tLen,
      tz: s.tz / tLen,
      widthMeters: s.widthMeters,
      arcLen: accum,
    });
  }
  return out;
}

function sampleSpineAtArc(
  spine: ReadonlyArray<InternalSpineSample>,
  targetArc: number,
): InternalSpineSample {
  if (targetArc <= 0) {
    return spine[0];
  }
  const last = spine[spine.length - 1];
  if (targetArc >= last.arcLen) {
    return last;
  }
  for (let i = 0; i < spine.length - 1; i += 1) {
    const a = spine[i];
    const b = spine[i + 1];
    if (targetArc <= b.arcLen) {
      const span = b.arcLen - a.arcLen;
      const r = span > 1e-4 ? (targetArc - a.arcLen) / span : 0;
      const rawTx = a.tx + (b.tx - a.tx) * r;
      const rawTz = a.tz + (b.tz - a.tz) * r;
      const tLen = Math.hypot(rawTx, rawTz) || 1;
      return {
        x: a.x + (b.x - a.x) * r,
        z: a.z + (b.z - a.z) * r,
        tx: rawTx / tLen,
        tz: rawTz / tLen,
        widthMeters: a.widthMeters + (b.widthMeters - a.widthMeters) * r,
        arcLen: targetArc,
      };
    }
  }
  return last;
}

interface ChunkRenderBucket {
  readonly chunkId: WorldChunkId;
  readonly group: THREE.Group;
  readonly shaftMesh: THREE.InstancedMesh;
  readonly hardwareMesh: THREE.InstancedMesh;
  readonly transformerMesh: THREE.InstancedMesh | null;
  readonly telecomBoxMesh: THREE.InstancedMesh | null;
  readonly primaryWireMesh: THREE.Mesh | null;
  readonly secondaryWireMesh: THREE.Mesh | null;
  readonly detailWireMesh: THREE.Mesh | null;
  readonly ownedWireGeometries: THREE.BufferGeometry[];
}

/**
 * 日本の街並み J1「電柱＋カテナリー電線」統合プロシージャルシステム（`UtilityPoleNetworkSystem`）。
 *
 * How:
 * - 既存の `SidewalkNetwork`（SSOT 歩道スパイン）およびエリア判定（`resolveUtilityPoleAreaPolicy`）に乗り、
 *   渋谷商業・坂道街路は高密度、青山コリドーは標準遷移、丸の内・東京駅・皇居・銀座は既定で無電柱化（地中化: 0本、
 *   `areaPolicyOverrides` で切替可能）としてシード付き乱数で間隔・高さ・変圧器搭載に自然な揺らぎを持たせて配置する。
 * - チャンク（`WorldChunkId`）ごとに `InstancedMesh`（主柱・腕金/碍子・柱上変圧器・通信箱）と
 *   3 階層カテナリー電線バッチメッシュ（Primary / Secondary / Detail）へ集約し、
 *   空間チャンク Evict・距離 LOD・品質プリセット（High / Medium / Low）と干渉ゼロで連動する。
 */
export class UtilityPoleNetworkSystem {
  public readonly poleTexture: THREE.CanvasTexture | null;
  public readonly concretePoleMat: THREE.MeshStandardMaterial;
  public readonly hardwareMat: THREE.MeshStandardMaterial;
  public readonly transformerMat: THREE.MeshStandardMaterial;
  public readonly telecomBoxMat: THREE.MeshStandardMaterial;
  public readonly wireMat: THREE.MeshStandardMaterial;

  private readonly shaftGeo: THREE.CylinderGeometry;
  private readonly hardwareGeo: THREE.BufferGeometry;
  private readonly transformerGeo: THREE.BufferGeometry;
  private readonly telecomBoxGeo: THREE.BufferGeometry;

  private readonly placements: UtilityPolePlacement[] = [];
  private readonly spans: UtilityPoleWireSpan[] = [];
  private readonly chunkBuckets = new Map<WorldChunkId, ChunkRenderBucket>();
  private readonly activePolicyOverrides: UtilityPoleAreaPolicyOverrides = {};
  private seed = 20261226;
  private quality: GraphicsQuality = "high";

  constructor() {
    this.poleTexture = createConcreteUtilityPoleTexture();
    this.concretePoleMat = new THREE.MeshStandardMaterial({
      name: "JapaneseUtilityPoleConcreteMat",
      color: this.poleTexture ? 0xffffff : 0xb6bac0,
      ...(this.poleTexture ? { map: this.poleTexture } : {}),
      roughness: 0.86,
      metalness: 0.04,
    });
    this.hardwareMat = new THREE.MeshStandardMaterial({
      name: "JapaneseUtilityPoleHardwareMat",
      vertexColors: true,
      roughness: 0.46,
      metalness: 0.42,
    });
    this.transformerMat = new THREE.MeshStandardMaterial({
      name: "JapaneseUtilityPoleTransformerMat",
      vertexColors: true,
      roughness: 0.44,
      metalness: 0.45,
    });
    this.telecomBoxMat = new THREE.MeshStandardMaterial({
      name: "JapaneseUtilityPoleTelecomBoxMat",
      vertexColors: true,
      roughness: 0.52,
      metalness: 0.2,
    });
    this.wireMat = new THREE.MeshStandardMaterial({
      name: "JapaneseOverheadCatenaryWireMat",
      color: 0x161a20,
      roughness: 0.72,
      metalness: 0.16,
    });

    // 単位高さ [0, 1] のテーパーコンクリート柱ジオメトリ（インスタンスごとに高さ・太さをスケーリング）
    this.shaftGeo = new THREE.CylinderGeometry(0.105, 0.175, 1.0, 10, 1, false);
    this.shaftGeo.translate(0, 0.5, 0);
    this.hardwareGeo = createPoleHardwareGeometry();
    this.transformerGeo = createPoleTransformerGeometry();
    this.telecomBoxGeo = createTelecomClosureBoxGeometry();
  }

  /**
   * 歩道ネットワーク（および任意の外周コリドー）から電柱配置とカテナリー架空電線網を一括構築する。
   */
  public buildFromSidewalks(params: BuildUtilityPoleNetworkParams): ReadonlyArray<THREE.Group> {
    this.clearBuiltData();
    this.seed = params.seed ?? 20261226;
    this.quality = params.quality ?? this.quality;
    Object.keys(this.activePolicyOverrides).forEach((k) => {
      delete this.activePolicyOverrides[k as UtilityPoleAreaId];
    });
    if (params.areaPolicyOverrides) {
      Object.assign(this.activePolicyOverrides, params.areaPolicyOverrides);
    }

    const occupied: Array<{ x: number; z: number }> = params.occupiedPoints
      ? params.occupiedPoints.map((p) => ({ x: p.x, z: p.z }))
      : [];
    const placedPositions: Array<{ x: number; z: number }> = [];
    const polesBySegment = new Map<string, UtilityPolePlacement[]>();
    const polePolicyMap = new Map<string, UtilityPoleAreaPolicy>();
    let poleSeq = 0;

    // 片側のみポリシーの道路で、左歩道が存在するか先に記録しておく
    const roadsWithLeftSidewalk = new Set<string>();
    for (let i = 0; i < params.sidewalkSegments.length; i += 1) {
      const seg = params.sidewalkSegments[i];
      const isLinear = seg.kind === "straight" || seg.kind === "curved";
      if (isLinear && seg.side === "left" && seg.lengthMeters >= 16) {
        roadsWithLeftSidewalk.add(seg.roadId);
      }
    }

    const isClearOfOccupied = (px: number, pz: number, minGapM: number): boolean => {
      const minSq = minGapM * minGapM;
      for (let i = 0; i < occupied.length; i += 1) {
        const dx = px - occupied[i].x;
        const dz = pz - occupied[i].z;
        if (dx * dx + dz * dz < minSq) {
          return false;
        }
      }
      return true;
    };

    const isClearOfPlacedPoles = (px: number, pz: number, minPoleGapM: number): boolean => {
      const minSq = minPoleGapM * minPoleGapM;
      for (let i = 0; i < placedPositions.length; i += 1) {
        const dx = px - placedPositions[i].x;
        const dz = pz - placedPositions[i].z;
        if (dx * dx + dz * dz < minSq) {
          return false;
        }
      }
      return true;
    };

    const placePolesAlongSpine = (spec: {
      segmentId: string;
      roadId: string;
      roadName: string;
      side: "left" | "right";
      curbHeightMeters: number;
      sidewalkPresetId?: SidewalkDistrictPresetId;
      spine: ReadonlyArray<InternalSpineSample>;
      requireSidewalkCheck: boolean;
      lateralOffsets: ReadonlyArray<number>;
    }): void => {
      const totalLen = spec.spine[spec.spine.length - 1]?.arcLen ?? 0;
      const isTooShort = totalLen < 16.0;
      if (isTooShort) {
        return;
      }

      const midSample = sampleSpineAtArc(spec.spine, totalLen * 0.5);
      const midArea = resolveUtilityPoleAreaPolicy(
        midSample.x,
        midSample.z,
        {
          roadId: spec.roadId,
          roadName: spec.roadName,
          sidewalkPresetId: spec.sidewalkPresetId,
        },
        this.activePolicyOverrides,
      );

      if (!midArea.policy.enabled) {
        return;
      }
      const skipBecauseSingleSide =
        !midArea.policy.bothSides &&
        spec.side === "right" &&
        roadsWithLeftSidewalk.has(spec.roadId);
      if (skipBecauseSingleSide) {
        return;
      }

      const rng = createSeededRandom(
        hashStringToSeed(`${spec.roadId}:${spec.segmentId}:${spec.side}`, this.seed),
      );
      const sideSign = spec.side === "left" ? 1 : -1;
      const endMargin = Math.min(7.0, totalLen * 0.18);
      const startJitter = rng() * Math.min(midArea.policy.baseSpacingMeters * 0.32, 7.5);
      let cursorArc = endMargin + startJitter;
      const segmentPoles: UtilityPolePlacement[] = [];

      while (cursorArc <= totalLen - endMargin) {
        const baseSample = sampleSpineAtArc(spec.spine, cursorArc);
        const pointArea = resolveUtilityPoleAreaPolicy(
          baseSample.x,
          baseSample.z,
          {
            roadId: spec.roadId,
            roadName: spec.roadName,
            sidewalkPresetId: spec.sidewalkPresetId,
          },
          this.activePolicyOverrides,
        );
        const policy = pointArea.policy;
        const stepJitter = 1.0 + (rng() * 2.0 - 1.0) * policy.spacingJitterRatio;
        const nextStep = Math.max(12.0, policy.baseSpacingMeters * stepJitter);

        if (!policy.enabled) {
          cursorArc += nextStep;
          continue;
        }

        // 既存プロップと干渉した場合のみ、接線方向 ±3.0m と歩道横断方向へ僅かに退避して安全配置を試みる
        let chosen: { x: number; z: number; tx: number; tz: number } | null = null;
        const minPoleGap = Math.max(12.5, policy.baseSpacingMeters * 0.56);

        for (const alongShift of [0, 3.0, -3.0]) {
          if (chosen) {
            break;
          }
          const shiftedArc = cursorArc + alongShift;
          if (shiftedArc < 4.0 || shiftedArc > totalLen - 4.0) {
            continue;
          }
          const s = sampleSpineAtArc(spec.spine, shiftedArc);
          const outX = sideSign * s.tz;
          const outZ = -sideSign * s.tx;

          for (const latOff of spec.lateralOffsets) {
            const px = s.x + outX * latOff;
            const pz = s.z + outZ * latOff;

            const failsSidewalk =
              spec.requireSidewalkCheck &&
              params.isPointOnSidewalk &&
              !params.isPointOnSidewalk(px, pz);
            if (failsSidewalk) {
              continue;
            }
            const isBlocked = params.isBlockedPosition ? params.isBlockedPosition(px, pz) : false;
            if (isBlocked) {
              continue;
            }
            if (!isClearOfOccupied(px, pz, 2.9)) {
              continue;
            }
            if (!isClearOfPlacedPoles(px, pz, minPoleGap)) {
              continue;
            }
            chosen = { x: px, z: pz, tx: s.tx, tz: s.tz };
            break;
          }
        }

        if (chosen) {
          poleSeq += 1;
          const surfaceY = params.sampleGroundY(chosen.x, chosen.z) + spec.curbHeightMeters;
          const rawHeight =
            policy.baseHeightMeters + (rng() * 2.0 - 1.0) * policy.heightJitterMeters;
          const heightMeters = Number(THREE.MathUtils.clamp(rawHeight, 9.5, 13.2).toFixed(3));
          const hasTransformer = rng() < policy.transformerProbability;
          const transformerCount = !hasTransformer
            ? 0
            : rng() < policy.dualTransformerProbability
              ? 2
              : 1;
          const hasTelecomBox = rng() < policy.telecomBoxProbability;
          const radiusScale = Number(
            (transformerCount > 0 ? 1.02 + rng() * 0.08 : 0.93 + rng() * 0.1).toFixed(3),
          );
          const yawJitter = (rng() * 2.0 - 1.0) * 0.024;
          const yaw = Math.atan2(chosen.tx, chosen.tz) + yawJitter;
          const transformerOffsetY = Number((-2.48 + (rng() * 2.0 - 1.0) * 0.18).toFixed(3));
          const shadeFactor = Number((0.88 + rng() * 0.17).toFixed(3));

          const placement = UtilityPolePlacementSchema.parse({
            id: `utility_pole_${poleSeq}`,
            roadId: spec.roadId,
            roadName: spec.roadName,
            segmentId: spec.segmentId,
            side: spec.side,
            areaId: pointArea.areaId,
            driveArea: pointArea.driveArea,
            chunkId: pointArea.chunkId,
            x: Number(chosen.x.toFixed(3)),
            y: Number(surfaceY.toFixed(3)),
            z: Number(chosen.z.toFixed(3)),
            yaw: Number(yaw.toFixed(5)),
            heightMeters,
            radiusScale,
            transformerCount,
            transformerOffsetY,
            hasTelecomBox,
            shadeFactor,
          });

          this.placements.push(placement);
          segmentPoles.push(placement);
          polePolicyMap.set(placement.id, policy);
          placedPositions.push({ x: placement.x, z: placement.z });
          occupied.push({ x: placement.x, z: placement.z });
        }

        cursorArc += nextStep;
      }

      if (segmentPoles.length > 0) {
        polesBySegment.set(spec.segmentId, segmentPoles);
      }
    };

    // 1. コア SidewalkNetwork（直線・曲線歩道）に沿って配置
    for (let i = 0; i < params.sidewalkSegments.length; i += 1) {
      const seg = params.sidewalkSegments[i];
      const isLinearWalk = seg.kind === "straight" || seg.kind === "curved";
      const linearSide: "left" | "right" | null =
        seg.side === "left" || seg.side === "right" ? seg.side : null;
      if (!isLinearWalk || !linearSide || seg.widthMeters < 1.6 || seg.walkableSpine.length < 2) {
        continue;
      }
      const spine = buildArcSampledSpine(seg.walkableSpine);
      const curbShift = -Math.min(0.55, Math.max(0.15, seg.widthMeters * 0.18));
      const outerShift = Math.min(0.45, Math.max(0.12, seg.widthMeters * 0.16));
      placePolesAlongSpine({
        segmentId: seg.id,
        roadId: seg.roadId,
        roadName: seg.roadName,
        side: linearSide,
        curbHeightMeters: seg.curbHeightMeters,
        sidewalkPresetId: seg.presetId,
        spine,
        requireSidewalkCheck: true,
        lateralOffsets: [curbShift, 0.0, outerShift],
      });
    }

    // 2. 任意の外周コリドー（大東京外周の非無電柱化エリア等）に沿って配置
    if (params.extraCorridors && params.extraCorridors.length > 0) {
      for (let c = 0; c < params.extraCorridors.length; c += 1) {
        const cor = params.extraCorridors[c];
        if (cor.points.length < 2) {
          continue;
        }
        const side: "left" | "right" = cor.side ?? "left";
        const sideSign = side === "left" ? 1 : -1;
        const rawSamples: Array<{
          x: number;
          z: number;
          tx: number;
          tz: number;
          widthMeters: number;
        }> = [];
        for (let p = 0; p < cor.points.length; p += 1) {
          const curr = cor.points[p];
          const prev = cor.points[Math.max(0, p - 1)];
          const next = cor.points[Math.min(cor.points.length - 1, p + 1)];
          const dx = next.x - prev.x;
          const dz = next.z - prev.z;
          const dLen = Math.hypot(dx, dz) || 1;
          const tx = dx / dLen;
          const tz = dz / dLen;
          const outX = sideSign * tz;
          const outZ = -sideSign * tx;
          rawSamples.push({
            x: curr.x + outX * cor.lateralOffsetMeters,
            z: curr.z + outZ * cor.lateralOffsetMeters,
            tx,
            tz,
            widthMeters: 2.5,
          });
        }
        const spine = buildArcSampledSpine(rawSamples);
        placePolesAlongSpine({
          segmentId: `corridor_${cor.id}_${side}`,
          roadId: cor.id,
          roadName: cor.roadName,
          side,
          curbHeightMeters: cor.curbHeightMeters ?? 0.15,
          sidewalkPresetId: cor.sidewalkPresetId,
          spine,
          requireSidewalkCheck: false,
          lateralOffsets: [0.0],
        });
      }
    }

    // 3. 隣接電柱間のスパン結線（同セグメント連続 + 同一道路・同側の近接セグメント跨ぎ）
    const spanPairs: Array<{ from: UtilityPolePlacement; to: UtilityPolePlacement }> = [];
    const seenPairs = new Set<string>();
    const addSpanPair = (a: UtilityPolePlacement, b: UtilityPolePlacement): boolean => {
      if (a.id === b.id) {
        return false;
      }
      const key = a.id < b.id ? `${a.id}__${b.id}` : `${b.id}__${a.id}`;
      if (seenPairs.has(key)) {
        return false;
      }
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const dist = Math.hypot(dx, dz);
      const isInvalidDist = dist < 8.0 || dist > 52.0;
      if (isInvalidDist) {
        return false;
      }
      const dirX = dx / dist;
      const dirZ = dz / dist;
      const fwdAX = Math.sin(a.yaw);
      const fwdAZ = Math.cos(a.yaw);
      const fwdBX = Math.sin(b.yaw);
      const fwdBZ = Math.cos(b.yaw);
      const alignA = Math.abs(dirX * fwdAX + dirZ * fwdAZ);
      const alignB = Math.abs(dirX * fwdBX + dirZ * fwdBZ);
      const isSharpAngle = alignA < 0.45 || alignB < 0.45;
      if (isSharpAngle) {
        return false;
      }
      seenPairs.add(key);
      spanPairs.push({ from: a, to: b });
      return true;
    };

    for (const segPoles of polesBySegment.values()) {
      for (let i = 0; i < segPoles.length - 1; i += 1) {
        addSpanPair(segPoles[i], segPoles[i + 1]);
      }
    }

    // 同一 roadId + side の端点同士（交差点/進入路の小分断 <= 44m）を連続結線
    const segEntriesByRoadSide = new Map<string, UtilityPolePlacement[][]>();
    for (const segPoles of polesBySegment.values()) {
      if (segPoles.length === 0) {
        continue;
      }
      const sample = segPoles[0];
      const rsKey = `${sample.roadId}:${sample.side}`;
      let list = segEntriesByRoadSide.get(rsKey);
      if (!list) {
        list = [];
        segEntriesByRoadSide.set(rsKey, list);
      }
      list.push(segPoles);
    }

    for (const segLists of segEntriesByRoadSide.values()) {
      if (segLists.length < 2) {
        continue;
      }
      for (let i = 0; i < segLists.length; i += 1) {
        const tail = segLists[i][segLists[i].length - 1];
        const tailFwdX = Math.sin(tail.yaw);
        const tailFwdZ = Math.cos(tail.yaw);
        let bestHead: UtilityPolePlacement | null = null;
        let bestDist = 44.0;

        for (let j = 0; j < segLists.length; j += 1) {
          if (i === j) {
            continue;
          }
          const head = segLists[j][0];
          const dx = head.x - tail.x;
          const dz = head.z - tail.z;
          const dist = Math.hypot(dx, dz);
          if (dist < 10.0 || dist >= bestDist) {
            continue;
          }
          const forwardDot = (dx / dist) * tailFwdX + (dz / dist) * tailFwdZ;
          if (forwardDot < 0.72) {
            continue;
          }
          const midX = (tail.x + head.x) * 0.5;
          const midZ = (tail.z + head.z) * 0.5;
          const isMidBlocked = params.isBlockedPosition
            ? params.isBlockedPosition(midX, midZ)
            : false;
          // 車道横断の短い支線連絡（小交差点）は許容しつつ、大きな交差/ガード下中心は回避
          const isLongBlockedBridge = isMidBlocked && dist > 30.0;
          if (isLongBlockedBridge) {
            continue;
          }
          bestDist = dist;
          bestHead = head;
        }

        if (bestHead) {
          addSpanPair(tail, bestHead);
        }
      }
    }

    // 4. チャンク別に InstancedMesh と 3階層カテナリー電線バッチメッシュを焼成
    const polesByChunk = new Map<WorldChunkId, UtilityPolePlacement[]>();
    for (let i = 0; i < this.placements.length; i += 1) {
      const p = this.placements[i];
      const cid = p.chunkId as WorldChunkId;
      let list = polesByChunk.get(cid);
      if (!list) {
        list = [];
        polesByChunk.set(cid, list);
      }
      list.push(p);
    }

    const wireAccumByChunk = new Map<
      WorldChunkId,
      Record<UtilityPoleWireTier, WireTubeAccumulator>
    >();
    const getChunkWireAccum = (
      cid: WorldChunkId,
    ): Record<UtilityPoleWireTier, WireTubeAccumulator> => {
      let entry = wireAccumByChunk.get(cid);
      if (!entry) {
        entry = {
          primary: createWireTubeAccumulator(),
          secondary: createWireTubeAccumulator(),
          detail: createWireTubeAccumulator(),
        };
        wireAccumByChunk.set(cid, entry);
      }
      return entry;
    };

    let spanSeq = 0;
    for (let i = 0; i < spanPairs.length; i += 1) {
      const { from, to } = spanPairs[i];
      const policyA = polePolicyMap.get(from.id) ?? DEFAULT_UTILITY_POLE_AREA_POLICIES[from.areaId];
      const policyB = polePolicyMap.get(to.id) ?? DEFAULT_UTILITY_POLE_AREA_POLICIES[to.areaId];
      const hvCount = Math.min(policyA.hvWireCount, policyB.hvWireCount);
      const lvCount = Math.min(policyA.lvWireCount, policyB.lvWireCount);
      const telecomCount = Math.min(policyA.telecomWireCount, policyB.telecomWireCount);
      const totalWires = hvCount + lvCount + telecomCount;
      if (totalWires === 0) {
        continue;
      }

      const spanLen = Math.hypot(to.x - from.x, to.z - from.z);
      // 隣接電柱の横軸（腕金方向）が逆向きなら接続先 localX を反転して電線の交差ねじれを防ぐ
      const rightAX = Math.cos(from.yaw);
      const rightAZ = -Math.sin(from.yaw);
      const rightBX = Math.cos(to.yaw);
      const rightBZ = -Math.sin(to.yaw);
      const isCrossarmFlipped = rightAX * rightBX + rightAZ * rightBZ < 0;
      const toXSign = isCrossarmFlipped ? -1 : 1;

      const selectedSpecs: WireAnchorSpec[] = [
        ...HV_ANCHOR_SPECS.slice(0, hvCount),
        ...LV_ANCHOR_SPECS.slice(0, lvCount),
        ...TELECOM_ANCHOR_SPECS.slice(0, telecomCount),
      ];

      const chunkAcc = getChunkWireAccum(from.chunkId as WorldChunkId);
      let minSpanClearance = Number.POSITIVE_INFINITY;

      for (let w = 0; w < selectedSpecs.length; w += 1) {
        const spec = selectedSpecs[w];
        const aPt = poleAnchorToWorld(from, spec.localX, spec.topOffsetY, spec.localZ);
        const bPt = poleAnchorToWorld(to, spec.localX * toXSign, spec.topOffsetY, spec.localZ);
        const rawSag = THREE.MathUtils.clamp(spanLen * spec.sagRatio, 0.24, 1.35);

        // 電気設備技術基準（道路上 5.0m 以上の地上高）を起伏斜面でも厳守するようたるみ量をクランプ
        let maxSafeSag = rawSag;
        for (const tSample of [0.25, 0.5, 0.75]) {
          const sx = aPt.x + (bPt.x - aPt.x) * tSample;
          const sz = aPt.z + (bPt.z - aPt.z) * tSample;
          const chordY = aPt.y + (bPt.y - aPt.y) * tSample;
          const groundY = params.sampleGroundY(sx, sz);
          const allowedDrop = chordY - (groundY + 5.05);
          if (allowedDrop < maxSafeSag) {
            maxSafeSag = allowedDrop;
          }
        }
        const effectiveSag = Math.max(0.16, Math.min(rawSag, maxSafeSag));

        const midPt = evaluateCatenaryPoint(aPt, bPt, 0.5, effectiveSag);
        const midGround = params.sampleGroundY(midPt.x, midPt.z);
        const clearance = midPt.y - midGround;
        if (clearance < minSpanClearance) {
          minSpanClearance = clearance;
        }

        appendCatenaryTubeToAccumulator(
          chunkAcc[spec.tier],
          aPt,
          bPt,
          effectiveSag,
          spec.radiusMeters,
          8,
        );
      }

      spanSeq += 1;
      this.spans.push(
        UtilityPoleWireSpanSchema.parse({
          id: `utility_wire_span_${spanSeq}`,
          fromPoleId: from.id,
          toPoleId: to.id,
          chunkId: from.chunkId,
          areaId: from.areaId,
          spanLengthMeters: Number(spanLen.toFixed(2)),
          hvWireCount: hvCount,
          lvWireCount: lvCount,
          telecomWireCount: telecomCount,
          totalWireCount: totalWires,
          minGroundClearanceMeters: Number(
            (Number.isFinite(minSpanClearance) ? minSpanClearance : 5.5).toFixed(2),
          ),
        }),
      );
    }

    const dummy = new THREE.Object3D();
    const shadeColor = new THREE.Color();
    const createdGroups: THREE.Group[] = [];

    for (const [chunkId, chunkPoles] of polesByChunk.entries()) {
      const chunkGroup = new THREE.Group();
      chunkGroup.name = `UtilityPoleChunk_${chunkId}`;
      chunkGroup.userData.outerChunkId = chunkId;
      chunkGroup.userData.isUtilityPoleChunk = true;
      chunkGroup.userData.disableTransitionScaleY = true;
      chunkGroup.userData.maxLodDrawDistance = 360;

      // A. コンクリート主柱 InstancedMesh（地表下 -0.35m 根入れで斜面浮きゼロ）
      const shaftMesh = new THREE.InstancedMesh(
        this.shaftGeo,
        this.concretePoleMat,
        chunkPoles.length,
      );
      shaftMesh.name = `UtilityPoleShafts_${chunkId}`;
      shaftMesh.castShadow = true;
      shaftMesh.receiveShadow = true;

      // B. 腕金・V字ブレース・碍子・足場ボルト InstancedMesh
      const hardwareMesh = new THREE.InstancedMesh(
        this.hardwareGeo,
        this.hardwareMat,
        chunkPoles.length,
      );
      hardwareMesh.name = `UtilityPoleHardware_${chunkId}`;
      hardwareMesh.castShadow = false;
      hardwareMesh.receiveShadow = true;

      const transformerMatrices: THREE.Matrix4[] = [];
      const telecomBoxMatrices: THREE.Matrix4[] = [];

      for (let i = 0; i < chunkPoles.length; i += 1) {
        const pole = chunkPoles[i];
        const embedM = 0.35;

        // 主柱
        dummy.position.set(pole.x, pole.y - embedM, pole.z);
        dummy.rotation.set(0, pole.yaw, 0);
        dummy.scale.set(pole.radiusScale, pole.heightMeters + embedM, pole.radiusScale);
        dummy.updateMatrix();
        shaftMesh.setMatrixAt(i, dummy.matrix);
        shadeColor.setRGB(pole.shadeFactor, pole.shadeFactor * 0.995, pole.shadeFactor * 0.985);
        shaftMesh.setColorAt(i, shadeColor);

        // 上部腕金・碍子（柱高スケール非依存で常に実寸維持）
        dummy.position.set(pole.x, pole.y + pole.heightMeters, pole.z);
        dummy.rotation.set(0, pole.yaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        hardwareMesh.setMatrixAt(i, dummy.matrix);

        // 柱上変圧器（バケツ: 0, 1, またはツイン 2 基）
        if (pole.transformerCount >= 1) {
          dummy.position.set(pole.x, pole.y + pole.heightMeters + pole.transformerOffsetY, pole.z);
          dummy.rotation.set(0, pole.yaw, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          transformerMatrices.push(dummy.matrix.clone());
        }
        if (pole.transformerCount >= 2) {
          dummy.position.set(
            pole.x,
            pole.y + pole.heightMeters + pole.transformerOffsetY - 0.08,
            pole.z,
          );
          dummy.rotation.set(0, pole.yaw + Math.PI, 0);
          dummy.scale.set(0.95, 0.95, 0.95);
          dummy.updateMatrix();
          transformerMatrices.push(dummy.matrix.clone());
        }

        // 通信クロージャ箱
        if (pole.hasTelecomBox) {
          dummy.position.set(pole.x, pole.y + pole.heightMeters - 3.3, pole.z);
          dummy.rotation.set(0, pole.yaw, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          telecomBoxMatrices.push(dummy.matrix.clone());
        }
      }

      shaftMesh.instanceMatrix.needsUpdate = true;
      if (shaftMesh.instanceColor) {
        shaftMesh.instanceColor.needsUpdate = true;
      }
      shaftMesh.computeBoundingBox();
      shaftMesh.computeBoundingSphere();

      hardwareMesh.instanceMatrix.needsUpdate = true;
      hardwareMesh.computeBoundingBox();
      hardwareMesh.computeBoundingSphere();

      chunkGroup.add(shaftMesh, hardwareMesh);

      let transformerMesh: THREE.InstancedMesh | null = null;
      if (transformerMatrices.length > 0) {
        transformerMesh = new THREE.InstancedMesh(
          this.transformerGeo,
          this.transformerMat,
          transformerMatrices.length,
        );
        transformerMesh.name = `UtilityPoleTransformers_${chunkId}`;
        transformerMesh.castShadow = false;
        transformerMesh.receiveShadow = true;
        transformerMesh.userData.lodDetailTier = "medium";
        for (let t = 0; t < transformerMatrices.length; t += 1) {
          transformerMesh.setMatrixAt(t, transformerMatrices[t]);
        }
        transformerMesh.instanceMatrix.needsUpdate = true;
        transformerMesh.computeBoundingBox();
        transformerMesh.computeBoundingSphere();
        chunkGroup.add(transformerMesh);
      }

      let telecomBoxMesh: THREE.InstancedMesh | null = null;
      if (telecomBoxMatrices.length > 0) {
        telecomBoxMesh = new THREE.InstancedMesh(
          this.telecomBoxGeo,
          this.telecomBoxMat,
          telecomBoxMatrices.length,
        );
        telecomBoxMesh.name = `UtilityPoleTelecomBoxes_${chunkId}`;
        telecomBoxMesh.castShadow = false;
        telecomBoxMesh.receiveShadow = false;
        telecomBoxMesh.userData.lodDetailTier = "high";
        for (let b = 0; b < telecomBoxMatrices.length; b += 1) {
          telecomBoxMesh.setMatrixAt(b, telecomBoxMatrices[b]);
        }
        telecomBoxMesh.instanceMatrix.needsUpdate = true;
        telecomBoxMesh.computeBoundingBox();
        telecomBoxMesh.computeBoundingSphere();
        chunkGroup.add(telecomBoxMesh);
      }

      const ownedWireGeometries: THREE.BufferGeometry[] = [];
      const chunkAcc = wireAccumByChunk.get(chunkId);
      const buildWireMesh = (
        tier: UtilityPoleWireTier,
        lodDetailTier?: "high" | "medium",
      ): THREE.Mesh | null => {
        if (!chunkAcc) {
          return null;
        }
        const geo = finalizeWireAccumulatorGeometry(chunkAcc[tier]);
        if (!geo) {
          return null;
        }
        ownedWireGeometries.push(geo);
        const mesh = new THREE.Mesh(geo, this.wireMat);
        mesh.name = `OverheadCatenaryWires_${tier}_${chunkId}`;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        if (lodDetailTier) {
          mesh.userData.lodDetailTier = lodDetailTier;
        }
        chunkGroup.add(mesh);
        return mesh;
      };

      const primaryWireMesh = buildWireMesh("primary");
      const secondaryWireMesh = buildWireMesh("secondary", "medium");
      const detailWireMesh = buildWireMesh("detail", "high");

      this.chunkBuckets.set(chunkId, {
        chunkId,
        group: chunkGroup,
        shaftMesh,
        hardwareMesh,
        transformerMesh,
        telecomBoxMesh,
        primaryWireMesh,
        secondaryWireMesh,
        detailWireMesh,
        ownedWireGeometries,
      });
      createdGroups.push(chunkGroup);
    }

    this.setGraphicsQuality(this.quality);

    const summary = this.getSummary();
    logger.info(
      "roads",
      "utility_pole_network.built",
      "日本の電柱・カテナリー架空電線ネットワークを構築",
      {
        totalPoles: summary.totalPoles,
        totalTransformers: summary.totalTransformers,
        totalWireSpans: summary.totalWireSpans,
        totalWireStrands: summary.totalWireStrands,
        activeChunkCount: summary.activeChunkCount,
        totalDrawCalls: summary.totalDrawCalls,
        areaPoleBreakdown: summary.areaPoleBreakdown,
      },
    );

    return createdGroups;
  }

  /**
   * 品質プリセット（High / Medium / Low）に応じて電線条数・変圧器・通信箱・シャドウを段階制御する。
   * `userData.hiddenByGraphicsQuality` を同期設定し、距離 LOD (`applySubtreeLodTier`) との競合を防ぐ。
   */
  public setGraphicsQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    const isHigh = quality === "high";
    const isLow = quality === "low";
    const showTransformers = !isLow;
    const showSecondaryWires = !isLow;
    const showDetailWires = isHigh;
    const showTelecomBoxes = isHigh;
    const castPoleShadows = !isLow;

    const applyQualityVisibility = (obj: THREE.Object3D | null, visible: boolean): void => {
      if (!obj) {
        return;
      }
      obj.userData.hiddenByGraphicsQuality = !visible;
      obj.visible = visible;
    };

    for (const bucket of this.chunkBuckets.values()) {
      bucket.shaftMesh.userData.initialCastShadow = castPoleShadows;
      bucket.shaftMesh.castShadow = castPoleShadows;
      applyQualityVisibility(bucket.transformerMesh, showTransformers);
      applyQualityVisibility(bucket.telecomBoxMesh, showTelecomBoxes);
      applyQualityVisibility(bucket.primaryWireMesh, true);
      applyQualityVisibility(bucket.secondaryWireMesh, showSecondaryWires);
      applyQualityVisibility(bucket.detailWireMesh, showDetailWires);
      // 距離 LOD キャッシュをクリアして次回カリング更新で即座に再評価させる
      bucket.group.userData.appliedLodTier = undefined;
    }
  }

  public getChunkGroups(): ReadonlyArray<THREE.Group> {
    return Array.from(this.chunkBuckets.values(), (b) => b.group);
  }

  public getAllPlacements(): ReadonlyArray<UtilityPolePlacement> {
    return this.placements;
  }

  public getAllWireSpans(): ReadonlyArray<UtilityPoleWireSpan> {
    return this.spans;
  }

  public getSummary(): UtilityPoleNetworkSummary {
    const areaPoleBreakdown: Record<string, number> = {};
    const chunkPoleBreakdown: Record<string, number> = {};
    let totalTransformers = 0;
    let totalTelecomBoxes = 0;

    for (let i = 0; i < this.placements.length; i += 1) {
      const p = this.placements[i];
      areaPoleBreakdown[p.areaId] = (areaPoleBreakdown[p.areaId] ?? 0) + 1;
      chunkPoleBreakdown[p.chunkId] = (chunkPoleBreakdown[p.chunkId] ?? 0) + 1;
      totalTransformers += p.transformerCount;
      if (p.hasTelecomBox) {
        totalTelecomBoxes += 1;
      }
    }

    let totalWireStrands = 0;
    for (let i = 0; i < this.spans.length; i += 1) {
      totalWireStrands += this.spans[i].totalWireCount;
    }

    let totalDrawCalls = 0;
    let visibleDrawCalls = 0;
    for (const bucket of this.chunkBuckets.values()) {
      const meshes: Array<THREE.Object3D | null> = [
        bucket.shaftMesh,
        bucket.hardwareMesh,
        bucket.transformerMesh,
        bucket.telecomBoxMesh,
        bucket.primaryWireMesh,
        bucket.secondaryWireMesh,
        bucket.detailWireMesh,
      ];
      for (let m = 0; m < meshes.length; m += 1) {
        const node = meshes[m];
        if (!node) {
          continue;
        }
        totalDrawCalls += 1;
        if (bucket.group.visible && node.visible && !node.userData.hiddenByGraphicsQuality) {
          visibleDrawCalls += 1;
        }
      }
    }

    const undergroundAreas = (
      Object.keys(DEFAULT_UTILITY_POLE_AREA_POLICIES) as UtilityPoleAreaId[]
    ).filter((areaId) => {
      const base = DEFAULT_UTILITY_POLE_AREA_POLICIES[areaId];
      const override = this.activePolicyOverrides[areaId];
      const enabled = override?.enabled ?? base.enabled;
      return !enabled;
    });

    return UtilityPoleNetworkSummarySchema.parse({
      version: "1.0.0",
      seed: this.seed,
      totalPoles: this.placements.length,
      totalTransformers,
      totalTelecomBoxes,
      totalWireSpans: this.spans.length,
      totalWireStrands,
      activeChunkCount: this.chunkBuckets.size,
      totalDrawCalls,
      visibleDrawCalls,
      areaPoleBreakdown,
      chunkPoleBreakdown,
      undergroundAreas,
      quality: this.quality,
    });
  }

  private clearBuiltData(): void {
    for (const bucket of this.chunkBuckets.values()) {
      bucket.shaftMesh.dispose();
      bucket.hardwareMesh.dispose();
      bucket.transformerMesh?.dispose();
      bucket.telecomBoxMesh?.dispose();
      for (let i = 0; i < bucket.ownedWireGeometries.length; i += 1) {
        bucket.ownedWireGeometries[i].dispose();
      }
      bucket.group.clear();
    }
    this.chunkBuckets.clear();
    this.placements.length = 0;
    this.spans.length = 0;
  }

  public dispose(): void {
    this.clearBuiltData();
    this.shaftGeo.dispose();
    this.hardwareGeo.dispose();
    this.transformerGeo.dispose();
    this.telecomBoxGeo.dispose();
    this.poleTexture?.dispose();
    this.concretePoleMat.dispose();
    this.hardwareMat.dispose();
    this.transformerMat.dispose();
    this.telecomBoxMat.dispose();
    this.wireMat.dispose();
  }
}
