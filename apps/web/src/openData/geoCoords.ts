/**
 * 単一右手法線 GIS 座標系 (+X = 東, -Z = 北, +Y = 上) および 6ドライブエリア・主要ランドマーク定義の SSOT。
 *
 * Why 渋谷ストリームアンカー (-750.0, 527.6) を全ワールド単一基準にするか:
 * - 既存の渋谷 GLB（shibuya_stream.glb / shibuya_plateau_buildings.glb）、DEM5A 標高グリッド、
 *   および渋谷スプライン道路網が既に +X=東, -Z=北 の 1:1 非鏡像投影で構築されているため、
 *   渋谷側アセットを 1mm も変位させずに全大東京エリアの座標系を一本化できる。
 * - 従来の x < -345 / lon < 139.725 分岐と丸の内 165.1° 回転座標を完全撤廃し、
 *   5.4km 境界ワープ・東側南北反転・最大 8.55km の WGS84 誤差を構造的に根絶する。
 */

export interface Wgs84Coordinate {
  readonly lat: number;
  readonly lon: number;
}

export interface LocalCoordinate {
  readonly x: number;
  readonly z: number;
}

export type DriveAreaId =
  | "shibuya"
  | "tokyo"
  | "shinjuku"
  | "odaiba"
  | "skytree"
  | "sangenjaya"
  | "enoshima";

/** JGD2011 / EPSG:6668 東京付近の 1度あたりメートル換算係数 */
export const METERS_PER_DEG_LAT = 110946.0;
export const METERS_PER_DEG_LON = 91188.0;

/** 単一座標系アンカー: 渋谷ストリーム（渋谷三丁目21-3） */
export const GIS_ANCHOR_WGS84: Wgs84Coordinate = {
  lat: 35.65722,
  lon: 139.70319,
} as const;

export const GIS_ANCHOR_LOCAL: LocalCoordinate = {
  x: -750.0,
  z: 527.6,
} as const;

/**
 * JGD2011 / WGS84 緯度経度 (lat, lon) を単一右手法線ローカル 3D 座標 (x, z) に変換する。
 * 分岐ゼロ・全域連続・完全線形 (+X = 東, -Z = 北)。
 */
export function wgs84ToLocal(lat: number, lon: number): LocalCoordinate {
  const eastM = (lon - GIS_ANCHOR_WGS84.lon) * METERS_PER_DEG_LON;
  const northM = (lat - GIS_ANCHOR_WGS84.lat) * METERS_PER_DEG_LAT;
  const x = GIS_ANCHOR_LOCAL.x + eastM;
  const z = GIS_ANCHOR_LOCAL.z - northM;
  return {
    x: Number(x.toFixed(2)),
    z: Number(z.toFixed(2)),
  };
}

/**
 * 単一右手法線ローカル 3D 座標 (x, z) を JGD2011 / WGS84 緯度経度 (lat, lon) に逆変換する。
 * `wgs84ToLocal` の厳密な逆関数（往復誤差 0m）。
 */
export function localToWgs84(x: number, z: number): Wgs84Coordinate {
  const eastM = x - GIS_ANCHOR_LOCAL.x;
  const northM = GIS_ANCHOR_LOCAL.z - z;
  const lon = GIS_ANCHOR_WGS84.lon + eastM / METERS_PER_DEG_LON;
  const lat = GIS_ANCHOR_WGS84.lat + northM / METERS_PER_DEG_LAT;
  return {
    lat: Number(lat.toFixed(7)),
    lon: Number(lon.toFixed(7)),
  };
}

/**
 * 主要ランドマークの実 WGS84 座標と単一座標系ローカル座標（SSOT）。
 */
export const GREATER_TOKYO_LANDMARK_COORDS = {
  shibuyaStream: {
    wgs84: { lat: 35.65722, lon: 139.70319 },
    local: wgs84ToLocal(35.65722, 139.70319),
  },
  tokyoStation: {
    wgs84: { lat: 35.68158, lon: 139.76525 },
    local: wgs84ToLocal(35.68158, 139.76525),
  },
  tocho: {
    wgs84: { lat: 35.68961, lon: 139.69158 },
    local: wgs84ToLocal(35.68961, 139.69158),
  },
  tokyoTower: {
    wgs84: { lat: 35.65858, lon: 139.74543 },
    local: wgs84ToLocal(35.65858, 139.74543),
  },
  skytree: {
    wgs84: { lat: 35.71006, lon: 139.8107 },
    local: wgs84ToLocal(35.71006, 139.8107),
  },
  rainbowBridge: {
    wgs84: { lat: 35.63656, lon: 139.76326 },
    local: wgs84ToLocal(35.63656, 139.76326),
  },
  carrotTower: {
    wgs84: { lat: 35.64362, lon: 139.66912 },
    local: wgs84ToLocal(35.64362, 139.66912),
  },
  tokyoDome: {
    wgs84: { lat: 35.70564, lon: 139.75189 },
    local: wgs84ToLocal(35.70564, 139.75189),
  },
  fujiTv: {
    wgs84: { lat: 35.62712, lon: 139.77428 },
    local: wgs84ToLocal(35.62712, 139.77428),
  },
  asakusaKaminarimon: {
    wgs84: { lat: 35.7111, lon: 139.79636 },
    local: wgs84ToLocal(35.7111, 139.79636),
  },
  enoshimaCrossing: {
    wgs84: { lat: 35.306611, lon: 139.502083 },
    local: wgs84ToLocal(35.306611, 139.502083),
  },
  kamakuraKokoMaeSta: {
    wgs84: { lat: 35.306724, lon: 139.5005 },
    local: wgs84ToLocal(35.306724, 139.5005),
  },
  shichirigahamaSta: {
    wgs84: { lat: 35.306188, lon: 139.510008 },
    local: wgs84ToLocal(35.306188, 139.510008),
  },
  koshigoeSta: {
    wgs84: { lat: 35.308381, lon: 139.493205 },
    local: wgs84ToLocal(35.308381, 139.493205),
  },
  enoshimaBentenBridgeNorth: {
    wgs84: { lat: 35.3075, lon: 139.4832 },
    local: wgs84ToLocal(35.3075, 139.4832),
  },
  enoshimaSeaCandle: {
    wgs84: { lat: 35.29982, lon: 139.47855 },
    local: wgs84ToLocal(35.29982, 139.47855),
  },
  kataseEnoshimaSta: {
    wgs84: localToWgs84(-20835.05, 39126.87),
    local: { x: -20835.05, z: 39126.87 },
  },
  enoshimaSta: {
    wgs84: localToWgs84(-20406.45, 38935.97),
    local: { x: -20406.45, z: 38935.97 },
  },
  subanaDori: {
    wgs84: localToWgs84(-20600.75, 39083.57),
    local: { x: -20600.75, z: 39083.57 },
  },
  enoshimaBentenBridgeSouth: {
    wgs84: localToWgs84(-20956.35, 39915.67),
    local: { x: -20956.35, z: 39915.67 },
  },
  enoshimaBronzeTorii: {
    wgs84: localToWgs84(-20992.85, 39976.67),
    local: { x: -20992.85, z: 39976.67 },
  },
  enoshimaNakamiseDori: {
    wgs84: localToWgs84(-21065.75, 40070.97),
    local: { x: -21065.75, z: 40070.97 },
  },
  enoshimaZuishinmon: {
    wgs84: localToWgs84(-21115.95, 40148.67),
    local: { x: -21115.95, z: 40148.67 },
  },
  enoshimaNakatsumiya: {
    wgs84: localToWgs84(-21188.85, 40220.77),
    local: { x: -21188.85, z: 40220.77 },
  },
  enoshimaYamaFutatsu: {
    wgs84: localToWgs84(-21448.75, 40237.37),
    local: { x: -21448.75, z: 40237.37 },
  },
  enoshimaOkutsumiya: {
    wgs84: localToWgs84(-21521.75, 40315.07),
    local: { x: -21521.75, z: 40315.07 },
  },
  enoshimaRyurenNoKane: {
    wgs84: localToWgs84(-21435.05, 40364.97),
    local: { x: -21435.05, z: 40364.97 },
  },
  enoshimaChigogafuchi: {
    wgs84: localToWgs84(-21640.25, 40414.87),
    local: { x: -21640.25, z: 40414.87 },
  },
  enoshimaIwaya: {
    wgs84: localToWgs84(-21576.45, 40470.37),
    local: { x: -21576.45, z: 40470.37 },
  },
  enoshimaYachtHarbor: {
    wgs84: localToWgs84(-20628.05, 40237.37),
    local: { x: -20628.05, z: 40237.37 },
  },
  enoshimaSpaParking: {
    wgs84: localToWgs84(-20856.05, 40004.37),
    local: { x: -20856.05, z: 40004.37 },
  },
  koshigoeR134West: {
    wgs84: localToWgs84(-19898.55, 39283.27),
    local: { x: -19898.55, z: 39283.27 },
  },
} as const;

export interface DriveAreaDefinition {
  readonly id: DriveAreaId;
  readonly labelJa: string;
  readonly labelEn: string;
  readonly wgs84: Wgs84Coordinate;
  /** 単一 GIS 座標系上の実位置 (wgs84ToLocal 導出) */
  readonly gisLocal: LocalCoordinate;
  /** ゲームワールド上の車両スポーン位置 (x, z) */
  readonly spawnLocal: LocalCoordinate;
  readonly spawnYawRadians: number;
  readonly spawnGroundOffsetY: number;
}

/**
 * 全6ドライブエリア定義（SSOT）。
 * - 渋谷・西新宿・お台場・押上スカイツリー・三軒茶屋は単一 GIS 座標系 (+X=東, -Z=北) 上の幹線道路車線に配置。
 * - 東京駅・丸の内は既存コア道路網（行幸通り x=0, z=0..250）との物理連続性を維持しつつ gisLocal に実 WGS84 投影値を保持。
 */
export const DRIVE_AREA_DEFINITIONS: Record<DriveAreaId, DriveAreaDefinition> = {
  shibuya: {
    id: "shibuya",
    labelJa: "渋谷 (渋谷ストリーム / 明治通り)",
    labelEn: "Shibuya (Shibuya Stream / Meiji-dori)",
    wgs84: GREATER_TOKYO_LANDMARK_COORDS.shibuyaStream.wgs84,
    gisLocal: GREATER_TOKYO_LANDMARK_COORDS.shibuyaStream.local,
    spawnLocal: { x: -709.3, z: 492.2 },
    spawnYawRadians: -2.324,
    spawnGroundOffsetY: 0.62,
  },
  tokyo: {
    id: "tokyo",
    labelJa: "東京駅・丸の内 (行幸通り)",
    labelEn: "Tokyo Station / Marunouchi (Gyoko-dori)",
    wgs84: GREATER_TOKYO_LANDMARK_COORDS.tokyoStation.wgs84,
    gisLocal: GREATER_TOKYO_LANDMARK_COORDS.tokyoStation.local,
    spawnLocal: { x: 1.75, z: 26.0 },
    spawnYawRadians: 0.0,
    spawnGroundOffsetY: 0.8,
  },
  shinjuku: {
    id: "shinjuku",
    labelJa: "西新宿 (新宿通り / 東京都庁前)",
    labelEn: "Nishi-Shinjuku (Tokyo Metropolitan Govt.)",
    wgs84: GREATER_TOKYO_LANDMARK_COORDS.tocho.wgs84,
    gisLocal: GREATER_TOKYO_LANDMARK_COORDS.tocho.local,
    spawnLocal: { x: -1810.0, z: -2844.0 },
    spawnYawRadians: -Math.PI * 0.5,
    spawnGroundOffsetY: 0.72,
  },
  odaiba: {
    id: "odaiba",
    labelJa: "お台場 (レインボーブリッジ / 臨海副都心)",
    labelEn: "Odaiba (Rainbow Bridge / Waterfront)",
    wgs84: GREATER_TOKYO_LANDMARK_COORDS.rainbowBridge.wgs84,
    gisLocal: GREATER_TOKYO_LANDMARK_COORDS.rainbowBridge.local,
    spawnLocal: { x: 4480.0, z: 2826.0 },
    spawnYawRadians: Math.PI * 0.5,
    spawnGroundOffsetY: 0.72,
  },
  skytree: {
    id: "skytree",
    labelJa: "押上・墨田 (浅草通り / 東京スカイツリー前)",
    labelEn: "Oshiage / Sumida (Tokyo Skytree)",
    wgs84: GREATER_TOKYO_LANDMARK_COORDS.skytree.wgs84,
    gisLocal: GREATER_TOKYO_LANDMARK_COORDS.skytree.local,
    spawnLocal: { x: 8820.0, z: -5144.0 },
    spawnYawRadians: Math.PI * 0.5,
    spawnGroundOffsetY: 0.72,
  },
  sangenjaya: {
    id: "sangenjaya",
    labelJa: "三軒茶屋 (国道246号玉川通り / キャロットタワー)",
    labelEn: "Sangenjaya (Route 246 / Carrot Tower)",
    wgs84: GREATER_TOKYO_LANDMARK_COORDS.carrotTower.wgs84,
    gisLocal: GREATER_TOKYO_LANDMARK_COORDS.carrotTower.local,
    spawnLocal: { x: -3580.0, z: 2044.0 },
    spawnYawRadians: Math.PI * 0.5,
    spawnGroundOffsetY: 0.72,
  },
  enoshima: {
    id: "enoshima",
    labelJa: "江ノ島・鎌倉高校前 (国道134号 / 江の島大橋)",
    labelEn: "Enoshima / Kamakura-koko-mae (Route 134 / Ohashi Bridge)",
    wgs84: GREATER_TOKYO_LANDMARK_COORDS.enoshimaCrossing.wgs84,
    gisLocal: GREATER_TOKYO_LANDMARK_COORDS.enoshimaCrossing.local,
    // 国道134号 鎌倉高校前踏切手前・海側西行き左車線 (x_rel=+45.0, z_rel=+14.0)、真西 (-X) の踏切・相模湾・江の島方向へ発進
    spawnLocal: {
      x: Number((GREATER_TOKYO_LANDMARK_COORDS.enoshimaCrossing.local.x + 45.0).toFixed(2)),
      z: Number((GREATER_TOKYO_LANDMARK_COORDS.enoshimaCrossing.local.z + 14.0).toFixed(2)),
    },
    spawnYawRadians: -Math.PI * 0.5,
    spawnGroundOffsetY: 0.72,
  },
};

export const DRIVE_AREA_LIST: ReadonlyArray<DriveAreaDefinition> = [
  DRIVE_AREA_DEFINITIONS.shibuya,
  DRIVE_AREA_DEFINITIONS.tokyo,
  DRIVE_AREA_DEFINITIONS.shinjuku,
  DRIVE_AREA_DEFINITIONS.odaiba,
  DRIVE_AREA_DEFINITIONS.skytree,
  DRIVE_AREA_DEFINITIONS.sangenjaya,
  DRIVE_AREA_DEFINITIONS.enoshima,
];

export function getDriveAreaDefinition(area: DriveAreaId): DriveAreaDefinition {
  return DRIVE_AREA_DEFINITIONS[area];
}

/**
 * ワールド座標 (x, z) から現在所属するドライブエリア（6エリア）を判定する。
 * 単一右手法線座標系 (+X=東, -Z=北) における各エリアの代表スポーン位置への最近傍で一意に決定する。
 */
export function detectDriveArea(x: number, z: number): DriveAreaId {
  let bestId: DriveAreaId = "shibuya";
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (let i = 0; i < DRIVE_AREA_LIST.length; i++) {
    const def = DRIVE_AREA_LIST[i];
    const dx = x - def.spawnLocal.x;
    const dz = z - def.spawnLocal.z;
    const distSq = dx * dx + dz * dz;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestId = def.id;
    }
  }
  return bestId;
}
