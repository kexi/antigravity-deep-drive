import * as THREE from "three";
import { getGraphicsQualityPreset, type GraphicsQualityPreset } from "../core/graphicsQuality";
import {
  localizeRoadSurfaceLabel,
  localizeTimeOfDaySummaryLabel,
  localizeWeatherSummaryLabel,
  type SupportedLocale,
} from "../core/i18n";
import { AtmosphericSky } from "../shaders/skyShader";
import type {
  GraphicsQuality,
  RoadSurfaceCondition,
  TimeOfDay,
  WeatherCondition,
  WeatherType,
} from "../types";
import type { WeatherPreset } from "../assets/schema";

export interface TimeOfDayMetadata {
  id: TimeOfDay;
  label: string;
  clockText: string;
  baseHour: number;
  baseMinute: number;
}

export const TIME_OF_DAY_CONFIG: Record<TimeOfDay, TimeOfDayMetadata> = {
  morning: { id: "morning", label: "朝", clockText: "06:30", baseHour: 6, baseMinute: 30 },
  day: { id: "day", label: "昼", clockText: "12:00", baseHour: 12, baseMinute: 0 },
  sunset: { id: "sunset", label: "夕暮れ", clockText: "17:30", baseHour: 17, baseMinute: 30 },
  night: { id: "night", label: "夜間", clockText: "21:00", baseHour: 21, baseMinute: 0 },
};

export const WEATHER_CONDITION_LABELS: Record<WeatherCondition, string> = {
  clear: "晴天",
  cloudy: "曇天",
  rain: "雨天",
};

export const ROAD_SURFACE_LABELS: Record<RoadSurfaceCondition, string> = {
  dry: "乾燥",
  wet: "雨上がり・湿潤",
  puddle: "水たまり",
};

/**
 * 時間帯 (`TimeOfDay`) × 天候 (`WeatherCondition`) ごとの ACESFilmic 露出テーブル（都市部基準）。
 * - Why not 全環境で固定値（旧 1.1）を使い続けないか:
 *   昼晴天（sun 2.9 / ambient 1.2 / IBL 1.08）と夜間・雨天（sun 0.45×0.32）ではシーン輝度差が大きく、
 *   単一露出では昼の白線・青看板が白飛びするか夜の路面視認性が不足するため、
 *   天候減光（clear→cloudy→rain）をカメラ露出で部分補償しつつ時間帯の雰囲気差を残す。
 */
export const TIME_WEATHER_EXPOSURE_TABLE: Record<TimeOfDay, Record<WeatherCondition, number>> = {
  morning: { clear: 1.04, cloudy: 1.1, rain: 1.16 },
  day: { clear: 0.95, cloudy: 1.04, rain: 1.12 },
  sunset: { clear: 1.02, cloudy: 1.08, rain: 1.14 },
  night: { clear: 1.18, cloudy: 1.22, rain: 1.26 },
};

/**
 * 湘南・江の島（沿岸プリセット）向けの ACESFilmic 露出テーブル。
 * 海面バウンス光（seaBounceLight）および空フィル光（skyFillLight）の加算と広い海面反射を考慮し、
 * 都市部よりわずかに露出を抑えて空・海面のハイライトロールオフを保つ。
 */
export const COASTAL_TIME_WEATHER_EXPOSURE_TABLE: Record<
  TimeOfDay,
  Record<WeatherCondition, number>
> = {
  morning: { clear: 0.98, cloudy: 1.04, rain: 1.1 },
  day: { clear: 0.9, cloudy: 0.98, rain: 1.06 },
  sunset: { clear: 0.96, cloudy: 1.02, rain: 1.08 },
  night: { clear: 1.08, cloudy: 1.12, rain: 1.16 },
};

/** 環境切替時の露出補間速度 [1/s]（約 0.75 秒で 90% 到達する自然な明順応・暗順応） */
export const EXPOSURE_TRANSITION_SPEED = 3.0;

/**
 * 時間帯 × 天候 × 沿岸フラグから目標 `toneMappingExposure` を引く。
 */
export function getExposureForEnvironment(
  timeOfDay: TimeOfDay,
  weather: WeatherCondition,
  isCoastal = false,
): number {
  const table = isCoastal ? COASTAL_TIME_WEATHER_EXPOSURE_TABLE : TIME_WEATHER_EXPOSURE_TABLE;
  const timeRow = table[timeOfDay] ?? table.day;
  return timeRow[weather] ?? timeRow.clear;
}

interface TimeLightingProfile {
  sunPosition: [number, number, number];
  moonPosition: [number, number, number];
  moonColor: number;
  moonIntensity: number;
  zenithColor: number;
  horizonColor: number;
  fogColor: number;
  baseFogDensity: number;
  sunColor: number;
  sunIntensity: number;
  ambientSkyColor: number;
  ambientGroundColor: number;
  ambientIntensity: number;
  cloudColor: number;
  cloudShadowColor: number;
  baseCloudCoverage: number;
  baseCloudDensity: number;
  starsIntensity: number;
  lensflareEnabled: boolean;
  lensflareIntensity: number;
  lensflareColor: number;
}

const TIME_LIGHTING_PROFILES: Record<TimeOfDay, TimeLightingProfile> = {
  morning: {
    sunPosition: [-7, 46, 180],
    moonPosition: [6, 62, 180],
    moonColor: 0xe2e8f0,
    moonIntensity: 0.35,
    zenithColor: 0x1d4ed8,
    horizonColor: 0xfda4af,
    fogColor: 0xfecdd3,
    baseFogDensity: 0.0022,
    sunColor: 0xfde68a,
    sunIntensity: 2.4,
    ambientSkyColor: 0xbfdbfe,
    ambientGroundColor: 0x1e293b,
    ambientIntensity: 0.95,
    cloudColor: 0xffe4e6,
    cloudShadowColor: 0x475569,
    baseCloudCoverage: 0.46,
    baseCloudDensity: 0.36,
    starsIntensity: 0.02,
    lensflareEnabled: true,
    lensflareIntensity: 0.32,
    lensflareColor: 0xfef08a,
  },
  day: {
    sunPosition: [25, 210, 55],
    moonPosition: [14, 48, -180],
    moonColor: 0xe2e8f0,
    moonIntensity: 0.0,
    zenithColor: 0x0284c7,
    horizonColor: 0xbae6fd,
    fogColor: 0xbae6fd,
    baseFogDensity: 0.0015,
    sunColor: 0xfffaed,
    sunIntensity: 2.9,
    ambientSkyColor: 0x93c5fd,
    ambientGroundColor: 0x526071,
    ambientIntensity: 1.2,
    cloudColor: 0xffffff,
    cloudShadowColor: 0x94a3b8,
    baseCloudCoverage: 0.44,
    baseCloudDensity: 0.38,
    starsIntensity: 0.0,
    lensflareEnabled: true,
    lensflareIntensity: 0.14,
    lensflareColor: 0xfffaed,
  },
  sunset: {
    sunPosition: [4, 40, 180],
    moonPosition: [-6, 62, 180],
    moonColor: 0xf1f5f9,
    moonIntensity: 0.68,
    zenithColor: 0x4c1d95,
    horizonColor: 0xf97316,
    fogColor: 0xfb923c,
    baseFogDensity: 0.0025,
    sunColor: 0xff9944,
    sunIntensity: 3.2,
    ambientSkyColor: 0xfdba74,
    ambientGroundColor: 0x451a03,
    ambientIntensity: 0.92,
    cloudColor: 0xfdba74,
    cloudShadowColor: 0x4c1d95,
    baseCloudCoverage: 0.54,
    baseCloudDensity: 0.45,
    starsIntensity: 0.05,
    lensflareEnabled: true,
    lensflareIntensity: 0.18,
    lensflareColor: 0xffbb66,
  },
  night: {
    sunPosition: [3, 48, 180],
    moonPosition: [3, 48, 180],
    moonColor: 0xe2e8f0,
    moonIntensity: 1.0,
    zenithColor: 0x020617,
    horizonColor: 0x0f172a,
    fogColor: 0x0f172a,
    baseFogDensity: 0.0038,
    sunColor: 0x93c5fd,
    sunIntensity: 0.45,
    ambientSkyColor: 0x1e293b,
    ambientGroundColor: 0x020617,
    ambientIntensity: 0.4,
    cloudColor: 0x334155,
    cloudShadowColor: 0x090d16,
    baseCloudCoverage: 0.34,
    baseCloudDensity: 0.26,
    starsIntensity: 0.95,
    lensflareEnabled: false,
    lensflareIntensity: 0.0,
    lensflareColor: 0x38bdf8,
  },
};

/**
 * 湘南・相模湾（鎌倉高校前〜江の島）向けの沿岸ライティングプロファイル。
 * - 夕暮れ (sunset): WSW 方位角 248°・仰角 8.5° の低角太陽で相模湾グリッターと長影・逆光を演出。
 * - 2.27km 先の江の島が濃霧に消えないよう、baseFogDensity を低めに調整する。
 */
const COASTAL_TIME_LIGHTING_PROFILES: Record<TimeOfDay, TimeLightingProfile> = {
  morning: {
    sunPosition: [199.53, 45.74, 80.61], // ESE 112°, el 12°
    moonPosition: [-150, 72, 120],
    moonColor: 0xe2e8f0,
    moonIntensity: 0.22,
    zenithColor: 0x1e40af,
    horizonColor: 0xfde2c6,
    fogColor: 0xf6d5b8,
    baseFogDensity: 0.00034,
    sunColor: 0xffe4b5,
    sunIntensity: 3.1,
    ambientSkyColor: 0xbad7f7,
    ambientGroundColor: 0x4b5c6e,
    ambientIntensity: 0.92,
    cloudColor: 0xfff0df,
    cloudShadowColor: 0x526582,
    baseCloudCoverage: 0.38,
    baseCloudDensity: 0.32,
    starsIntensity: 0.01,
    lensflareEnabled: true,
    lensflareIntensity: 0.22,
    lensflareColor: 0xffe8b6,
  },
  day: {
    sunPosition: [-46.33, 173.36, 127.28], // SSW 200°, el 52°
    moonPosition: [110, 48, -160],
    moonColor: 0xe2e8f0,
    moonIntensity: 0.0,
    zenithColor: 0x0369a1,
    horizonColor: 0xbae6fd,
    fogColor: 0xbfdff5,
    baseFogDensity: 0.00026,
    sunColor: 0xfff8ea,
    sunIntensity: 3.2,
    ambientSkyColor: 0x9bd0fc,
    ambientGroundColor: 0x4c6273,
    ambientIntensity: 1.05,
    cloudColor: 0xffffff,
    cloudShadowColor: 0x89a1bd,
    baseCloudCoverage: 0.36,
    baseCloudDensity: 0.34,
    starsIntensity: 0.0,
    lensflareEnabled: true,
    lensflareIntensity: 0.14,
    lensflareColor: 0xfff7e6,
  },
  sunset: {
    // WSW 248°, elevation 8.5° (radius 220m): +X=East, -Z=North => x=sin(248°)*cos(8.5°)*220, z=-cos(248°)*cos(8.5°)*220
    sunPosition: [-201.74, 32.52, 81.51],
    moonPosition: [140, 68, -110],
    moonColor: 0xe2e8f0,
    moonIntensity: 0.28,
    // 実写 Street View (01, 06) 基準: 紫・ネオン黄を抑え、落ち着いた薄暮ブルー〜アプリコット黄金地平線へ較正
    zenithColor: 0x3b5d8c,
    horizonColor: 0xdca072,
    fogColor: 0xcfb29c,
    baseFogDensity: 0.0003,
    sunColor: 0xffc98b,
    sunIntensity: 2.95,
    ambientSkyColor: 0x8ea2ba,
    ambientGroundColor: 0x363331,
    ambientIntensity: 0.78,
    cloudColor: 0xecd3be,
    cloudShadowColor: 0x5e6e8a,
    baseCloudCoverage: 0.34,
    baseCloudDensity: 0.3,
    starsIntensity: 0.03,
    lensflareEnabled: true,
    lensflareIntensity: 0.08,
    lensflareColor: 0xffcf96,
  },
  night: {
    sunPosition: [-176.65, 82.41, 101.99], // WSW 240°, el 22° (月光方向)
    moonPosition: [-176.65, 82.41, 101.99],
    moonColor: 0xdbeafe,
    moonIntensity: 1.05,
    zenithColor: 0x050c24,
    horizonColor: 0x1a2d52,
    fogColor: 0x172848,
    baseFogDensity: 0.00046,
    sunColor: 0xb0d0ff,
    sunIntensity: 0.78,
    ambientSkyColor: 0x3b598a,
    ambientGroundColor: 0x142038,
    ambientIntensity: 0.72,
    cloudColor: 0x455c82,
    cloudShadowColor: 0x0d172c,
    baseCloudCoverage: 0.3,
    baseCloudDensity: 0.24,
    starsIntensity: 0.96,
    lensflareEnabled: false,
    lensflareIntensity: 0.0,
    lensflareColor: 0x60a5fa,
  },
};

const COASTAL_BOUNCE_PROFILES: Record<
  TimeOfDay,
  { seaColor: number; seaIntensity: number; skyColor: number; skyIntensity: number }
> = {
  morning: {
    seaColor: 0xffd2a0,
    seaIntensity: 0.48,
    skyColor: 0x93baf0,
    skyIntensity: 0.46,
  },
  day: {
    seaColor: 0x7ac3f0,
    seaIntensity: 0.42,
    skyColor: 0x93c5fd,
    skyIntensity: 0.38,
  },
  sunset: {
    seaColor: 0xe5a26b,
    seaIntensity: 0.48,
    skyColor: 0x7fa0c8,
    skyIntensity: 0.52,
  },
  night: {
    seaColor: 0x4f7bbd,
    seaIntensity: 0.46,
    skyColor: 0x5f85c4,
    skyIntensity: 0.62,
  },
};

/**
 * 都市部（東京駅・丸の内・渋谷）向けの PMREM IBL 強度テーブル (`scene.environmentIntensity`)。
 * - 昼晴天を PBR 基準値 1.00 とし、曇天・雨天では実空シェーダー自体の減光に加えて緩やかに抑える。
 * - 夜間は 0.15〜0.22 へ大幅に落とし、街灯・窓明かり・ヘッドライトが主役になる暗さを保ちつつ
 *   車体塗装や金属パーツの完全黒潰れを防ぐ。
 */
export const TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE: Record<
  TimeOfDay,
  Record<WeatherCondition, number>
> = {
  morning: { clear: 0.85, cloudy: 0.72, rain: 0.62 },
  day: { clear: 1.0, cloudy: 0.85, rain: 0.72 },
  sunset: { clear: 0.78, cloudy: 0.66, rain: 0.56 },
  night: { clear: 0.22, cloudy: 0.18, rain: 0.15 },
};

/**
 * 湘南・江の島（沿岸プリセット）向けの PMREM IBL 強度テーブル (`scene.environmentIntensity`)。
 * ビル遮蔽の少ない開放的な天空光と相模湾の海面照り返しを踏まえ、都市部よりわずかに高めに設定する。
 */
export const COASTAL_TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE: Record<
  TimeOfDay,
  Record<WeatherCondition, number>
> = {
  morning: { clear: 0.92, cloudy: 0.78, rain: 0.66 },
  day: { clear: 1.05, cloudy: 0.88, rain: 0.74 },
  sunset: { clear: 0.86, cloudy: 0.72, rain: 0.6 },
  night: { clear: 0.34, cloudy: 0.28, rain: 0.24 },
};

/**
 * 時間帯 × 天候 × 沿岸フラグから `scene.environmentIntensity` の目標値を取得する（SSOT）。
 */
export function getEnvironmentIntensityForEnvironment(
  timeOfDay: TimeOfDay,
  weather: WeatherCondition,
  isCoastal = false,
): number {
  const table = isCoastal
    ? COASTAL_TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE
    : TIME_WEATHER_ENVIRONMENT_INTENSITY_TABLE;
  const timeRow = table[timeOfDay] ?? table.day;
  return timeRow[weather] ?? timeRow.clear;
}

/**
 * 時間帯 (`TimeOfDay`) × 天候 (`WeatherCondition`) ごとの指数 height fog + 簡易 aerial perspective プロファイル。
 *
 * 【物理設計根拠】
 * - 晴天 (clear): 朝は低層放射霧（heightFalloff 大きめ = 0.044）、昼は抜けの良い都市境界層（density 0.0012,
 *   heightFalloff 0.028）、夕は低角太陽の暖色前方散乱（inscatteringIntensity 0.96, mieG 0.72）。
 * - 曇天 (cloudy) / 雨天 (rain): 雲底〜地表まで水蒸気・降水柱が立ち込めるため、density を大幅に引き上げて視程を落とすと同時に
 *   heightFalloff を低く（0.020〜0.014）して高層ビル中〜上層まで自然に霞ませる。
 *   （旧実装では雨天時に heightFalloff=0.075 と高く設定していたため、地上だけ濃くビル上層が不自然にクッキリ浮いていた）
 * - WebGL2 制約のため本格的な Hillaire 方式 3D Aerial Perspective LUT は入れず、
 *   「skyShader 地平線・天頂色連動 height fog + 距離デサチュレーション」の軽量近似を採用する。
 */
export interface HeightFogEnvironmentProfile {
  /** 地上基準の指数フォグ密度 [1/m] */
  density: number;
  /** 高度減衰率 [1/m]（小さいほど高層まで厚く霞み、大きいほど低層霧に留まる） */
  heightFalloff: number;
  /** フォグ開始距離 [m]（車内・近景路面を完全に保護） */
  startDistance: number;
  /** 太陽光 Henyey-Greenstein ミー前方散乱強度 */
  inscatteringIntensity: number;
  /** Henyey-Greenstein 非対称度 g */
  mieG: number;
  /** 遠景の空気遠近デサチュレーション最大強度（0〜0.65） */
  aerialDesaturation: number;
  /** 空気遠近デサチュレーションの特性距離 [m] */
  aerialDesatDistance: number;
  /** 視線仰角に応じて skyShader 天頂色へブレンドする係数（0〜1） */
  skyZenithBlend: number;
  /** 沿岸低層海霧ブースト（都市部 0.0） */
  coastalMistBoost: number;
  /** 沿岸海霧の高度減衰率 [1/m] */
  mistHeightFalloff: number;
}

export const TIME_WEATHER_HEIGHT_FOG_TABLE: Readonly<
  Record<TimeOfDay, Record<WeatherCondition, HeightFogEnvironmentProfile>>
> = {
  morning: {
    clear: {
      density: 0.0017,
      heightFalloff: 0.044,
      startDistance: 12.0,
      inscatteringIntensity: 0.68,
      mieG: 0.68,
      aerialDesaturation: 0.36,
      aerialDesatDistance: 360.0,
      skyZenithBlend: 0.45,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.14,
    },
    cloudy: {
      density: 0.0028,
      heightFalloff: 0.022,
      startDistance: 9.0,
      inscatteringIntensity: 0.22,
      mieG: 0.58,
      aerialDesaturation: 0.48,
      aerialDesatDistance: 280.0,
      skyZenithBlend: 0.38,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.14,
    },
    rain: {
      density: 0.0052,
      heightFalloff: 0.014,
      startDistance: 6.0,
      inscatteringIntensity: 0.08,
      mieG: 0.52,
      aerialDesaturation: 0.56,
      aerialDesatDistance: 210.0,
      skyZenithBlend: 0.3,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.14,
    },
  },
  day: {
    clear: {
      density: 0.0012,
      heightFalloff: 0.028,
      startDistance: 14.0,
      inscatteringIntensity: 0.48,
      mieG: 0.64,
      aerialDesaturation: 0.38,
      aerialDesatDistance: 420.0,
      skyZenithBlend: 0.42,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.14,
    },
    cloudy: {
      density: 0.0024,
      heightFalloff: 0.02,
      startDistance: 10.0,
      inscatteringIntensity: 0.18,
      mieG: 0.56,
      aerialDesaturation: 0.5,
      aerialDesatDistance: 300.0,
      skyZenithBlend: 0.36,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.14,
    },
    rain: {
      density: 0.0048,
      heightFalloff: 0.014,
      startDistance: 6.0,
      inscatteringIntensity: 0.08,
      mieG: 0.52,
      aerialDesaturation: 0.58,
      aerialDesatDistance: 220.0,
      skyZenithBlend: 0.28,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.14,
    },
  },
  sunset: {
    clear: {
      density: 0.0021,
      heightFalloff: 0.036,
      startDistance: 12.0,
      inscatteringIntensity: 0.96,
      mieG: 0.72,
      aerialDesaturation: 0.34,
      aerialDesatDistance: 340.0,
      skyZenithBlend: 0.48,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.12,
    },
    cloudy: {
      density: 0.0032,
      heightFalloff: 0.02,
      startDistance: 9.0,
      inscatteringIntensity: 0.32,
      mieG: 0.62,
      aerialDesaturation: 0.46,
      aerialDesatDistance: 260.0,
      skyZenithBlend: 0.38,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.12,
    },
    rain: {
      density: 0.0056,
      heightFalloff: 0.014,
      startDistance: 6.0,
      inscatteringIntensity: 0.1,
      mieG: 0.54,
      aerialDesaturation: 0.55,
      aerialDesatDistance: 200.0,
      skyZenithBlend: 0.28,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.12,
    },
  },
  night: {
    clear: {
      density: 0.0027,
      heightFalloff: 0.038,
      startDistance: 12.0,
      inscatteringIntensity: 0.08,
      mieG: 0.58,
      aerialDesaturation: 0.3,
      aerialDesatDistance: 340.0,
      skyZenithBlend: 0.35,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.14,
    },
    cloudy: {
      density: 0.0038,
      heightFalloff: 0.022,
      startDistance: 9.0,
      inscatteringIntensity: 0.04,
      mieG: 0.52,
      aerialDesaturation: 0.42,
      aerialDesatDistance: 260.0,
      skyZenithBlend: 0.28,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.14,
    },
    rain: {
      density: 0.006,
      heightFalloff: 0.015,
      startDistance: 6.0,
      inscatteringIntensity: 0.02,
      mieG: 0.5,
      aerialDesaturation: 0.5,
      aerialDesatDistance: 190.0,
      skyZenithBlend: 0.22,
      coastalMistBoost: 0.0,
      mistHeightFalloff: 0.14,
    },
  },
};

/**
 * 湘南・江の島（沿岸プリセット）向けの height fog テーブル。
 * 2.27km 先の江の島シルエットが晴天・夕景で消失しないよう密度を抑えつつ、
 * 曇天・雨天では海霧ブーストと密度を引き上げて相模湾の視程低下を再現する。
 */
export const COASTAL_TIME_WEATHER_HEIGHT_FOG_TABLE: Readonly<
  Record<TimeOfDay, Record<WeatherCondition, HeightFogEnvironmentProfile>>
> = {
  morning: {
    clear: {
      density: 0.00034,
      heightFalloff: 0.026,
      startDistance: 16.0,
      inscatteringIntensity: 0.58,
      mieG: 0.68,
      aerialDesaturation: 0.32,
      aerialDesatDistance: 850.0,
      skyZenithBlend: 0.42,
      coastalMistBoost: 0.38,
      mistHeightFalloff: 0.14,
    },
    cloudy: {
      density: 0.00054,
      heightFalloff: 0.02,
      startDistance: 12.0,
      inscatteringIntensity: 0.2,
      mieG: 0.58,
      aerialDesaturation: 0.45,
      aerialDesatDistance: 650.0,
      skyZenithBlend: 0.35,
      coastalMistBoost: 0.65,
      mistHeightFalloff: 0.12,
    },
    rain: {
      density: 0.00095,
      heightFalloff: 0.015,
      startDistance: 8.0,
      inscatteringIntensity: 0.08,
      mieG: 0.52,
      aerialDesaturation: 0.54,
      aerialDesatDistance: 460.0,
      skyZenithBlend: 0.28,
      coastalMistBoost: 0.85,
      mistHeightFalloff: 0.1,
    },
  },
  day: {
    clear: {
      density: 0.00026,
      heightFalloff: 0.024,
      startDistance: 18.0,
      inscatteringIntensity: 0.5,
      mieG: 0.65,
      aerialDesaturation: 0.34,
      aerialDesatDistance: 950.0,
      skyZenithBlend: 0.4,
      coastalMistBoost: 0.32,
      mistHeightFalloff: 0.14,
    },
    cloudy: {
      density: 0.00046,
      heightFalloff: 0.019,
      startDistance: 12.0,
      inscatteringIntensity: 0.18,
      mieG: 0.56,
      aerialDesaturation: 0.46,
      aerialDesatDistance: 680.0,
      skyZenithBlend: 0.34,
      coastalMistBoost: 0.65,
      mistHeightFalloff: 0.12,
    },
    rain: {
      density: 0.00088,
      heightFalloff: 0.015,
      startDistance: 8.0,
      inscatteringIntensity: 0.08,
      mieG: 0.52,
      aerialDesaturation: 0.56,
      aerialDesatDistance: 460.0,
      skyZenithBlend: 0.26,
      coastalMistBoost: 0.85,
      mistHeightFalloff: 0.1,
    },
  },
  sunset: {
    clear: {
      density: 0.0003,
      heightFalloff: 0.024,
      startDistance: 16.0,
      inscatteringIntensity: 1.12,
      mieG: 0.76,
      aerialDesaturation: 0.3,
      aerialDesatDistance: 820.0,
      skyZenithBlend: 0.46,
      coastalMistBoost: 0.55,
      mistHeightFalloff: 0.12,
    },
    cloudy: {
      density: 0.00052,
      heightFalloff: 0.019,
      startDistance: 12.0,
      inscatteringIntensity: 0.36,
      mieG: 0.64,
      aerialDesaturation: 0.44,
      aerialDesatDistance: 620.0,
      skyZenithBlend: 0.36,
      coastalMistBoost: 0.68,
      mistHeightFalloff: 0.11,
    },
    rain: {
      density: 0.00094,
      heightFalloff: 0.015,
      startDistance: 8.0,
      inscatteringIntensity: 0.12,
      mieG: 0.54,
      aerialDesaturation: 0.54,
      aerialDesatDistance: 440.0,
      skyZenithBlend: 0.28,
      coastalMistBoost: 0.85,
      mistHeightFalloff: 0.1,
    },
  },
  night: {
    clear: {
      density: 0.00046,
      heightFalloff: 0.028,
      startDistance: 14.0,
      inscatteringIntensity: 0.08,
      mieG: 0.58,
      aerialDesaturation: 0.28,
      aerialDesatDistance: 720.0,
      skyZenithBlend: 0.32,
      coastalMistBoost: 0.25,
      mistHeightFalloff: 0.14,
    },
    cloudy: {
      density: 0.00072,
      heightFalloff: 0.021,
      startDistance: 10.0,
      inscatteringIntensity: 0.04,
      mieG: 0.52,
      aerialDesaturation: 0.4,
      aerialDesatDistance: 540.0,
      skyZenithBlend: 0.26,
      coastalMistBoost: 0.55,
      mistHeightFalloff: 0.12,
    },
    rain: {
      density: 0.00118,
      heightFalloff: 0.016,
      startDistance: 8.0,
      inscatteringIntensity: 0.02,
      mieG: 0.5,
      aerialDesaturation: 0.48,
      aerialDesatDistance: 400.0,
      skyZenithBlend: 0.22,
      coastalMistBoost: 0.82,
      mistHeightFalloff: 0.1,
    },
  },
};

/**
 * 時間帯 × 天候 × 沿岸フラグから height fog パラメータプロファイルを取得する（SSOT）。
 */
export function getHeightFogProfileForEnvironment(
  timeOfDay: TimeOfDay,
  weather: WeatherCondition,
  isCoastal = false,
): HeightFogEnvironmentProfile {
  const table = isCoastal ? COASTAL_TIME_WEATHER_HEIGHT_FOG_TABLE : TIME_WEATHER_HEIGHT_FOG_TABLE;
  const timeRow = table[timeOfDay] ?? table.day;
  return timeRow[weather] ?? timeRow.clear;
}

/**
 * 動的時間帯（Time of Day）× 天候（Weather Condition）・大気ライティング・レンズフレアシステム
 * - 時間帯 (TimeOfDay): 朝 (06:30) / 昼 (12:00) / 夕暮れ (17:30) / 夜間 (21:00)
 * - 天候 (WeatherCondition): 晴天 (clear) / 曇天 (cloudy) / 雨天 (rain)
 * - 時間帯と天候は直交して組み合わせ可能（例：夕暮れ×晴天、夕暮れ×雨天、昼×曇天、夜間×雨天など）
 */
export class WeatherSystem {
  public currentTimeOfDay: TimeOfDay = "day";
  public currentWeatherCondition: WeatherCondition = "clear";
  public currentRoadSurface: RoadSurfaceCondition = "dry";
  public currentWeather: WeatherType = "clear";
  public currentGraphicsQuality: GraphicsQuality = "high";
  public isCoastalPreset = false;
  public activeRainCount = 8500;
  public activeSplashCount = 2600;
  public rainIntensity = 0.0;
  public wetness = 0.0;
  public currentExposure = TIME_WEATHER_EXPOSURE_TABLE.day.clear;
  public targetExposure = TIME_WEATHER_EXPOSURE_TABLE.day.clear;
  public fogColorHex = 0xbae6fd;
  public fogDensity = 0.0015;
  public lensflareConfig = {
    enabled: true,
    intensity: 1.0,
    color: 0xfffaed,
  };
  public sky: AtmosphericSky;

  private scene: THREE.Scene;
  public dirLight: THREE.DirectionalLight;
  public seaBounceLight: THREE.DirectionalLight;
  public skyFillLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private externalSunShadowActive = false;
  private readonly seaBounceOffset = new THREE.Vector3(-85, -8, 48);
  private readonly skyFillOffset = new THREE.Vector3(18, 95, -55);
  public rainMesh: THREE.InstancedMesh;
  public rainSplashMesh: THREE.InstancedMesh;
  public rainMaterial: THREE.ShaderMaterial;
  public rainSplashMaterial: THREE.ShaderMaterial;
  private rainCount = 8500;
  private splashCount = 2600;
  private elapsedSimSeconds = 0;
  private baseSunPosition = new THREE.Vector3(55, 72, -175);
  private baseMoonPosition = new THREE.Vector3(-42, 62, -165);
  private lastTargetCarPos = new THREE.Vector3(0, 0, 0);
  private lastCarYaw = 0;
  private readonly scratchSunDir = new THREE.Vector3();
  private readonly scratchMoonDir = new THREE.Vector3();
  private readonly scratchSunWorldPos = new THREE.Vector3();
  private readonly scratchMoonWorldPos = new THREE.Vector3();
  private readonly scratchColorA = new THREE.Color();
  private readonly scratchColorB = new THREE.Color();
  private readonly fallbackHorizonColor = new THREE.Color(0xfdba74);
  private readonly fallbackZenithColor = new THREE.Color(0x4c1d95);

  constructor(scene: THREE.Scene) {
    this.scene = scene;

    // 1. 半球環境光
    this.hemiLight = new THREE.HemisphereLight(0xbfdbfe, 0x526071, 1.15);
    this.scene.add(this.hemiLight);

    // 2. 太陽・月光（DirectionalLight）
    this.dirLight = new THREE.DirectionalLight(0xfffaed, 2.8);
    this.dirLight.position.set(100, 150, 100);
    this.dirLight.castShadow = true;
    this.dirLight.shadow.mapSize.width = 2048;
    this.dirLight.shadow.mapSize.height = 2048;
    this.dirLight.shadow.camera.near = 10;
    this.dirLight.shadow.camera.far = 600;
    // Why シャドウ範囲を 160m 四方（-80..80）へ引き締めるか:
    // 480m 四方では 1 texel = 23.4cm と粗すぎて車両・街路樹・標識の影が消滅し車が浮いて見えていたため、
    // 車両追従シャドウの密度を 9 倍に高めて接地感と立体感を確立する。
    this.dirLight.shadow.camera.left = -80;
    this.dirLight.shadow.camera.right = 80;
    this.dirLight.shadow.camera.top = 80;
    this.dirLight.shadow.camera.bottom = -80;
    this.dirLight.shadow.bias = -0.00035;
    this.dirLight.shadow.normalBias = 0.035;
    this.dirLight.shadow.radius = 2.4;
    this.scene.add(this.dirLight);
    this.scene.add(this.dirLight.target);

    // 2b. 沿岸 HDR GI バウンス補助光（シャドウなし。非沿岸エリアでは intensity=0 / visible=false）
    // - seaBounceLight: 相模湾（WSW・海面側下方）の強烈な照り返しを江ノ電床下・擁壁・遮断機へ返す暖色バウンス
    // - skyFillLight: 天頂・北側の薄暮青空バウンスで逆光シャドウ側の黒潰れを防ぎ立体感を保つ
    this.seaBounceLight = new THREE.DirectionalLight(0xff9a44, 0.0);
    this.seaBounceLight.castShadow = false;
    this.seaBounceLight.visible = false;
    this.seaBounceLight.position.copy(this.seaBounceOffset);
    this.scene.add(this.seaBounceLight);
    this.scene.add(this.seaBounceLight.target);

    this.skyFillLight = new THREE.DirectionalLight(0x6488d4, 0.0);
    this.skyFillLight.castShadow = false;
    this.skyFillLight.visible = false;
    this.skyFillLight.position.copy(this.skyFillOffset);
    this.scene.add(this.skyFillLight);
    this.scene.add(this.skyFillLight.target);

    // 3. 物理ベース GPU 雨ストリーク＆着水クラウンスプラッシュシステム
    const { rainMesh, rainMaterial, splashMesh, splashMaterial } = this.createRainSystem();
    this.rainMesh = rainMesh;
    this.rainMaterial = rainMaterial;
    this.rainSplashMesh = splashMesh;
    this.rainSplashMaterial = splashMaterial;
    this.scene.add(this.rainMesh);
    this.scene.add(this.rainSplashMesh);

    // 4. 大気散乱・動的雲スカイドーム
    this.sky = new AtmosphericSky();
    this.scene.add(this.sky.mesh);

    // 初期環境（昼 × 晴天）の適用と初期露出スナップ
    this.setEnvironment("day", "clear");
    this.snapExposureToTarget();
  }

  /**
   * 物理ベース GPU 雨ストリーク（ベロシティストレッチ・ビルボード）＆路面クラウンスプラッシュシステムを構築
   * - Why not: 単色 (`#93c5fd`) の太い CylinderGeometry を CPU ループで更新すると「青いプラスチックの棒」にしか見えず、
   *   コックピット車内にまで雨が貫通して安っぽくなるため。
   * - How:
   *   1. 8,500個のカメラ向きベロシティストレッチ・リボンを GPU 頂点シェーダーでトロイダルラップさせ、
   *      車内キャビン除外マスク・先端ティアドロップハイライト・後端フェード・大気光散乱をフラグメントシェーダーで描画。
   *   2. 2,600個の路面着水マイクロクラウンスプラッシュ（水飛沫リング＆跳ね返りミスト）を路面に配置し、
   *      雨粒がアスファルトを叩く動的インパクトを表現。
   */
  private createRainSystem(): {
    rainMesh: THREE.InstancedMesh;
    rainMaterial: THREE.ShaderMaterial;
    splashMesh: THREE.InstancedMesh;
    splashMaterial: THREE.ShaderMaterial;
  } {
    // --- A. 空中落下雨ストリーク（GPU Velocity-Stretched Billboard） ---
    const streakGeo = new THREE.PlaneGeometry(1.0, 1.0);
    const aSeed = new Float32Array(this.rainCount * 4);
    for (let i = 0; i < this.rainCount; i++) {
      aSeed[i * 4 + 0] = Math.random();
      aSeed[i * 4 + 1] = Math.random();
      aSeed[i * 4 + 2] = Math.random();
      aSeed[i * 4 + 3] = Math.random();
    }
    streakGeo.setAttribute("aSeed", new THREE.InstancedBufferAttribute(aSeed, 4));

    const rainMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0.0 },
        uRainIntensity: { value: 1.0 },
        uCarPos: { value: new THREE.Vector3(3.5, 0.8, 26.0) },
        uCarVel: { value: new THREE.Vector3(0.0, 0.0, 0.0) },
        uCarYaw: { value: 0.0 },
        uWindVel: { value: new THREE.Vector3(-1.6, 0.0, -2.4) },
        uSkyColor: { value: new THREE.Color(0x94a3b8) },
        uSunColor: { value: new THREE.Color(0xe2e8f0) },
        uFogColor: { value: new THREE.Color(0x475569) },
        uNightFactor: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSeed;
        uniform float uTime;
        uniform float uRainIntensity;
        uniform vec3 uCarPos;
        uniform vec3 uCarVel;
        uniform float uCarYaw;
        uniform vec3 uWindVel;

        varying vec2 vUv;
        varying float vDist;
        varying float vDropSeed;
        varying float vCabinClip;
        varying float vHeightFade;

        void main() {
          vUv = uv;
          vDropSeed = aSeed.w;

          // 車両周囲 92m × 34m × 92m の3Dボリューム内で連続トロイダルラップ
          vec3 boxSize = vec3(92.0, 34.0, 92.0);
          float fallSpeed = mix(24.0, 38.0, aSeed.w);

          vec3 relVel = vec3(
            uWindVel.x - uCarVel.x * 0.42,
            -fallSpeed,
            uWindVel.z - uCarVel.z * 0.42
          );

          vec3 baseOffset = (aSeed.xyz - 0.5) * boxSize;
          vec3 animatedPos = baseOffset + relVel * uTime;
          vec3 wrappedOffset = mod(animatedPos - uCarPos + boxSize * 0.5, boxSize) - boxSize * 0.5;

          vec3 dropCenter = uCarPos + wrappedOffset;
          // 渋谷等の斜面 DEM5A 地形でも自車基準高度に追従させる（地上〜上空 34m）
          float rainBaseY = uCarPos.y - 1.2;
          dropCenter.y = rainBaseY + mod(animatedPos.y, boxSize.y);

          // 車内キャビン空間（車体ヨー角で逆回転したローカル座標系で判定し、東西走行・旋回時の雨貫通を防止）
          vec3 worldDeltaCar = dropCenter - uCarPos;
          float cosYaw = cos(-uCarYaw);
          float sinYaw = sin(-uCarYaw);
          vec3 localCar = vec3(
            worldDeltaCar.x * cosYaw - worldDeltaCar.z * sinYaw,
            worldDeltaCar.y,
            worldDeltaCar.x * sinYaw + worldDeltaCar.z * cosYaw
          );
          float inCabinBox = step(abs(localCar.x), 0.92) *
                             step(-0.1, localCar.y) * step(localCar.y, 1.52) *
                             step(-2.15, localCar.z) * step(localCar.z, 1.45);
          // カメラ極近傍（0.55m以内）の巨大化ノイズも防止
          float tooCloseToCam = 1.0 - smoothstep(0.35, 0.75, distance(dropCenter, cameraPosition));
          vCabinClip = clamp(inCabinBox + tooCloseToCam, 0.0, 1.0);
          if (vCabinClip > 0.5 || uRainIntensity <= 0.01) {
            vDist = 0.0;
            vHeightFade = 0.0;
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          vec3 toCam = cameraPosition - dropCenter;
          float dist = length(toCam);
          vDist = dist;

          vec3 viewDir = toCam / max(dist, 0.001);
          vec3 dropDir = normalize(relVel);

          // カメラ視線と落下ベクトルに直交するビルボード横軸
          vec3 rightAxis = normalize(cross(viewDir, dropDir));
          // 遠方でもラスタライザでピクセル落ちしないよう視距離比例でスクリーン最小幅を確保しつつ、繊細な雨糸 (10mm〜22mm) に設定
          float streakWidth = mix(0.011, 0.022, aSeed.x) * (1.0 + clamp(dist * 0.042, 0.0, 2.4));
          // 落下速度と走行速度に応じた自然なシャッタースピード残像長 (0.85m〜1.85m)
          float speedStretch = clamp(length(uCarVel) * 0.038, 0.0, 0.85);
          float streakLength = (mix(0.85, 1.72, aSeed.w) + speedStretch) * mix(0.45, 1.0, uRainIntensity);

          // uv.y = 0.0 が下端（雨粒の先端ヘッド）、uv.y = 1.0 が上端（残像テール）
          vec3 worldPos = dropCenter
            + rightAxis * ((uv.x - 0.5) * streakWidth)
            - dropDir * ((uv.y - 0.5) * streakLength);

          vHeightFade = smoothstep(rainBaseY + 0.02, rainBaseY + 0.45, dropCenter.y) *
                        smoothstep(rainBaseY + 34.0, rainBaseY + 27.0, dropCenter.y);

          gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uRainIntensity;
        uniform vec3 uSkyColor;
        uniform vec3 uSunColor;
        uniform vec3 uFogColor;
        uniform float uNightFactor;

        varying vec2 vUv;
        varying float vDist;
        varying float vDropSeed;
        varying float vCabinClip;
        varying float vHeightFade;

        void main() {
          if (vCabinClip > 0.5 || uRainIntensity <= 0.01) {
            discard;
          }

          // 横断面ガウシアン減衰（中心軸が鋭く輝き、両端が滑らかに透過してプラスチック棒感を排除）
          float radial = abs(vUv.x - 0.5) * 2.0;
          float coreProfile = exp(-radial * radial * 4.8);

          // 縦断面（下端 vUv.y ≈ 0.12 に雨滴先端の明るいメニスカス凝縮核、上端 vUv.y → 1.0 へ長いモーションブラー減衰）
          float headDelta = (vUv.y - 0.12) * 3.8;
          float headTip = smoothstep(0.0, 0.10, vUv.y) * exp(-(headDelta * headDelta));
          float tailWake = smoothstep(0.0, 0.06, vUv.y) * pow(1.0 - vUv.y, 1.45);
          float longitudinal = tailWake * 0.78 + headTip * 0.95;

          // 距離減衰（近景〜中景の繊細な雨幕と遠景フォグへの溶け込み）
          float distFade = (1.0 - smoothstep(16.0, 56.0, vDist)) * smoothstep(0.55, 1.6, vDist);

          // 環境光・太陽散乱・夜間ヘッドライト／街灯反射をブレンドした半透明銀白色の水滴色
          vec3 envTint = mix(uSkyColor, uFogColor, 0.35);
          vec3 silverSpec = mix(vec3(0.88, 0.94, 1.0), uSunColor, 0.38);
          vec3 nightHeadlightGlint = vec3(0.82, 0.92, 1.0) * uNightFactor * 0.52;
          vec3 dropColor = mix(envTint, silverSpec, 0.65 + headTip * 0.35) + nightHeadlightGlint;

          // 粒ごとの微細な輝度ばらつき（手前の主雨糸と奥の雨霧の奥行きレイヤー）
          float seedAlpha = mix(0.16, 0.46, pow(vDropSeed, 1.2));
          float alpha = coreProfile * longitudinal * distFade * vHeightFade * seedAlpha * uRainIntensity;

          if (alpha < 0.004) {
            discard;
          }

          gl_FragColor = vec4(dropColor, clamp(alpha, 0.0, 0.48));
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
    });

    const rainMesh = new THREE.InstancedMesh(streakGeo, rainMaterial, this.rainCount);
    rainMesh.name = "RainParticles";
    rainMesh.userData.skipInMirror = true;
    rainMesh.userData.skipInPlanarReflection = true;
    rainMesh.frustumCulled = false;
    rainMesh.visible = false;

    // --- B. 路面着水マイクロクラウンスプラッシュ（Ground Impact Splash Rings） ---
    const splashGeo = new THREE.PlaneGeometry(0.22, 0.22);
    const aSplashSeed = new Float32Array(this.splashCount * 4);
    for (let i = 0; i < this.splashCount; i++) {
      aSplashSeed[i * 4 + 0] = Math.random();
      aSplashSeed[i * 4 + 1] = Math.random();
      aSplashSeed[i * 4 + 2] = Math.random();
      aSplashSeed[i * 4 + 3] = Math.random();
    }
    splashGeo.setAttribute("aSplashSeed", new THREE.InstancedBufferAttribute(aSplashSeed, 4));

    const splashMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0.0 },
        uRainIntensity: { value: 1.0 },
        uCarPos: { value: new THREE.Vector3(3.5, 0.8, 26.0) },
        uCarYaw: { value: 0.0 },
        uSkyColor: { value: new THREE.Color(0x94a3b8) },
        uSunColor: { value: new THREE.Color(0xe2e8f0) },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSplashSeed;
        uniform float uTime;
        uniform float uRainIntensity;
        uniform vec3 uCarPos;
        uniform float uCarYaw;

        varying vec2 vUv;
        varying float vPhase;
        varying float vDistFade;

        void main() {
          vUv = uv;

          // 1粒あたり約0.35秒周期で弾けて消えるクラウンスプラッシュ
          float rate = mix(2.4, 3.8, aSplashSeed.w);
          float life = uTime * rate + aSplashSeed.z * 17.0;
          float cycleId = floor(life);
          vPhase = fract(life);

          // サイクルごとに少しずつ着水位置をずらす非三角関数 ALU ハッシュ
          vec2 jitterSeed = vec2(cycleId * 0.1031, cycleId * 0.0973) + aSplashSeed.xy * 4.31;
          vec3 jp3 = fract(vec3(jitterSeed.xyx) * vec3(0.1031, 0.1030, 0.0973));
          jp3 += dot(jp3, jp3.yzx + 33.33);
          vec2 jitter = fract((jp3.xx + jp3.yz) * jp3.zy) - 0.5;
          vec2 areaSize = vec2(44.0, 56.0);
          vec2 baseXZ = (aSplashSeed.xy - 0.5) * areaSize + jitter * 2.5;
          vec2 wrappedXZ = mod(baseXZ - uCarPos.xz + areaSize * 0.5, areaSize) - areaSize * 0.5;
          // 渋谷等の斜面地形に追従（車体基準高 uCarPos.y から路面高を推定し平坦時は 0.025m を維持）
          float splashGroundY = max(0.025, uCarPos.y - 0.775);
          vec3 splashCenter = vec3(uCarPos.x + wrappedXZ.x, splashGroundY, uCarPos.z + wrappedXZ.y);

          // 自車直下（シャシー下）のスプラッシュは車体ヨー逆回転ローカル座標で除外
          vec2 worldCarXZ = splashCenter.xz - uCarPos.xz;
          float cosYaw = cos(-uCarYaw);
          float sinYaw = sin(-uCarYaw);
          vec2 localCarXZ = vec2(
            worldCarXZ.x * cosYaw - worldCarXZ.y * sinYaw,
            worldCarXZ.x * sinYaw + worldCarXZ.y * cosYaw
          );
          float underCar = step(abs(localCarXZ.x), 0.95) * step(abs(localCarXZ.y), 2.35);

          float dist = distance(splashCenter, cameraPosition);
          vDistFade = (1.0 - smoothstep(6.0, 32.0, dist)) * (1.0 - underCar);
          if (vDistFade <= 0.001 || uRainIntensity <= 0.01) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          // カメラへ向く微小クラウンビルボード（拡大しながら弾ける）
          vec3 toCam = normalize(cameraPosition - splashCenter);
          vec3 rightAxis = normalize(cross(vec3(0.0, 1.0, 0.0), toCam));
          float scale = mix(0.35, 1.25, sin(vPhase * 3.14159)) * uRainIntensity;

          vec3 worldPos = splashCenter
            + rightAxis * ((uv.x - 0.5) * 0.14 * scale)
            + vec3(0.0, uv.y * 0.095 * scale, 0.0);

          gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uRainIntensity;
        uniform vec3 uSkyColor;
        uniform vec3 uSunColor;

        varying vec2 vUv;
        varying float vPhase;
        varying float vDistFade;

        void main() {
          if (vDistFade <= 0.01 || uRainIntensity <= 0.05) {
            discard;
          }

          // 王冠状の跳ね返りスプラッシュ弧と3本の微細飛沫ジェット
          vec2 p = vec2((vUv.x - 0.5) * 2.0, vUv.y);
          float arcRadius = mix(0.25, 0.92, vPhase);
          float distFromCenter = length(vec2(p.x * 0.85, p.y * 1.15));
          float crownRing = exp(-pow((distFromCenter - arcRadius) * 9.5, 2.0));
          float crownSpikes = 0.55 + 0.45 * cos(atan(p.y, p.x) * 7.0);

          float fadeOut = sin(vPhase * 3.14159) * (1.0 - vPhase * 0.65);
          float alpha = crownRing * crownSpikes * fadeOut * vDistFade * 0.24 * uRainIntensity;

          if (alpha < 0.005) {
            discard;
          }

          vec3 splashColor = mix(uSkyColor, uSunColor, 0.45) + vec3(0.22, 0.26, 0.30);
          gl_FragColor = vec4(splashColor, clamp(alpha, 0.0, 0.26));
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
    });

    const splashMesh = new THREE.InstancedMesh(splashGeo, splashMaterial, this.splashCount);
    splashMesh.name = "RainSplashParticles";
    splashMesh.userData.skipInMirror = true;
    splashMesh.userData.skipInPlanarReflection = true;
    splashMesh.frustumCulled = false;
    splashMesh.visible = false;

    return { rainMesh, rainMaterial, splashMesh, splashMaterial };
  }

  /**
   * 2つの16進数カラーをブレンドするヘルパー。
   */
  private blendHexColors(hexA: number, hexB: number, ratioB: number): number {
    this.scratchColorA.setHex(hexA);
    this.scratchColorB.setHex(hexB);
    this.scratchColorA.lerp(this.scratchColorB, THREE.MathUtils.clamp(ratioB, 0, 1));
    return this.scratchColorA.getHex();
  }

  /**
   * グラフィック品質プリセット（高 `high` / 中 `medium` / 低 `low`）を天候・大気・シャドウ・雲・雨システムへ適用する。
   * How:
   * - 太陽光シャドウの有効/無効とシャドウマップ解像度（2048 / 1024 / 512）を更新し、既存シャドウマップを安全に破棄・再確保させる
   * - 3D ボリュメトリック雲シェーダーのレイマーチングステップ数（14 / 8 / 4）および太陽ライトマーチングステップ数（2 / 1 / 0）を更新する
   * - GPU インスタンス雨ストリーク（8500 / 4500 / 1800）および着水クラウンスプラッシュ（2600 / 1200 / 0）の描画インスタンス数を動的に切り替える
   */
  public setGraphicsQuality(quality: GraphicsQuality): GraphicsQualityPreset {
    this.currentGraphicsQuality = quality;
    const preset = getGraphicsQualityPreset(quality);

    this.dirLight.castShadow = this.externalSunShadowActive ? false : preset.shadowsEnabled;
    const hasShadowSizeChanged =
      this.dirLight.shadow.mapSize.width !== preset.shadowMapSize ||
      this.dirLight.shadow.mapSize.height !== preset.shadowMapSize;
    if (hasShadowSizeChanged) {
      this.dirLight.shadow.mapSize.set(preset.shadowMapSize, preset.shadowMapSize);
      const hasAllocatedShadowMap = this.dirLight.shadow.map !== null;
      if (hasAllocatedShadowMap) {
        this.dirLight.shadow.map!.dispose();
        this.dirLight.shadow.map = null;
      }
    }

    this.sky.setCloudQuality(preset.cloudMarchSteps, preset.cloudSunSteps);

    this.activeRainCount = Math.max(0, Math.min(this.rainCount, preset.rainParticleCount));
    this.activeSplashCount = Math.max(0, Math.min(this.splashCount, preset.rainSplashCount));
    this.rainMesh.count = this.activeRainCount;
    this.rainSplashMesh.count = this.activeSplashCount;

    const isRainingNow = this.currentWeatherCondition === "rain" || this.rainIntensity > 0.02;
    const isSplashingNow = this.currentWeatherCondition === "rain" || this.rainIntensity > 0.05;
    this.rainMesh.visible = isRainingNow && this.activeRainCount > 0;
    this.rainSplashMesh.visible = isSplashingNow && this.activeSplashCount > 0;

    return preset;
  }

  /**
   * 沿岸（鎌倉高校前〜七里ヶ浜〜江の島）ライティングプリセットを有効/無効化する。
   * 時間帯 (`TimeOfDay`) × 天候 (`WeatherCondition`) の直交分離は完全に維持したまま再適用する。
   */
  public setCoastalPreset(enabled: boolean): void {
    const isUnchanged = this.isCoastalPreset === enabled;
    this.isCoastalPreset = enabled;
    this.applyShadowFrustumForPreset();
    if (isUnchanged && this.seaBounceLight.visible === enabled) {
      return;
    }
    this.setEnvironment(
      this.currentTimeOfDay,
      this.currentWeatherCondition,
      this.currentRoadSurface,
    );
  }

  public isCoastalPresetActive(): boolean {
    return this.isCoastalPreset;
  }

  public isExternalSunShadowActive(): boolean {
    return this.externalSunShadowActive;
  }

  /**
   * 外部の CSM シャドウコントローラ（`CsmSunController`）が太陽の DirectionalLight シャドウを担っているかを切り替える。
   * - Why `dirLight` をシーンから退避するか:
   *   CSM 有効中はシーン内に `cascades` 本の太陽光 `DirectionalLight` が存在する。
   *   元の単一 `dirLight` をシーンへ残すと (1) 二重照射・`NUM_DIR_LIGHT_SHADOWS` 超過、
   *   (2) `shaderPrebuilder` 第2パスでの非表示ライト強制可視化による不要シェーダーバリアント生成が起こるため、
   *   CSM 有効中はシーンから外し、Low 品質フォールバック・破棄時のみ復帰させる。
   */
  public setExternalSunShadowActive(active: boolean): void {
    const isStateUnchanged = this.externalSunShadowActive === active;
    this.externalSunShadowActive = active;
    const preset = getGraphicsQualityPreset(this.currentGraphicsQuality);

    if (active) {
      this.dirLight.castShadow = false;
      this.dirLight.visible = false;
      const isAttachedToScene = this.dirLight.parent === this.scene;
      if (isAttachedToScene) {
        this.scene.remove(this.dirLight);
        this.scene.remove(this.dirLight.target);
      }
      return;
    }

    this.dirLight.visible = true;
    this.dirLight.castShadow = preset.shadowsEnabled;
    const isDetachedFromScene = this.dirLight.parent !== this.scene;
    if (isDetachedFromScene) {
      this.scene.add(this.dirLight);
      this.scene.add(this.dirLight.target);
    }
    if (!isStateUnchanged) {
      this.applyShadowFrustumForPreset();
    }
  }

  /**
   * 現在の時間帯 × 天候 × 沿岸プリセットに対応する `scene.environmentIntensity` を返す。
   */
  public getEnvironmentIntensity(): number {
    return getEnvironmentIntensityForEnvironment(
      this.currentTimeOfDay,
      this.currentWeatherCondition,
      this.isCoastalPreset,
    );
  }

  /**
   * 現在の地面バウンス環境光カラー（Hex）を返す（PMREM 下半球バウンス同期用）。
   */
  public getGroundBounceColorHex(): number {
    return this.hemiLight.groundColor.getHex();
  }

  private applyShadowFrustumForPreset(): void {
    const shadowCam = this.dirLight.shadow.camera;
    const halfSpan = this.isCoastalPreset ? 75 : 80;
    shadowCam.left = -halfSpan;
    shadowCam.right = halfSpan;
    shadowCam.top = halfSpan;
    shadowCam.bottom = -halfSpan;
    shadowCam.updateProjectionMatrix();
    this.dirLight.shadow.bias = this.isCoastalPreset ? -0.00025 : -0.00035;
    this.dirLight.shadow.normalBias = this.isCoastalPreset ? 0.028 : 0.035;
    this.dirLight.shadow.radius = this.isCoastalPreset ? 2.0 : 2.4;
  }

  /**
   * 時間帯（TimeOfDay）を変更し、現在の天候（WeatherCondition）および路面状態（RoadSurfaceCondition）と合成してシーンへ反映する。
   */
  public setTimeOfDay(timeOfDay: TimeOfDay): void {
    this.setEnvironment(timeOfDay, this.currentWeatherCondition, this.currentRoadSurface);
  }

  /**
   * 路面状態（RoadSurfaceCondition: dry 乾燥 / wet 雨上がり・湿潤 / puddle 水たまり）を設定する。
   * 時間帯・天候とは独立した第3の軸として動作し、「晴天 × 雨上がり」「晴天 × 乾燥」「夕暮れ × 水たまり」などを表現する。
   */
  public setRoadSurface(surface: RoadSurfaceCondition): void {
    this.currentRoadSurface = surface;
    this.wetness = this.getRoadWetnessTarget();
  }

  /**
   * 現在の路面状態（RoadSurfaceCondition）に対応する路面湿潤度（wetness ターゲット値）を算出する。
   */
  public getRoadWetnessTarget(): number {
    const isDry = this.currentRoadSurface === "dry";
    if (isDry) {
      return 0.0;
    }

    const isPuddle = this.currentRoadSurface === "puddle";
    if (isPuddle) {
      return 1.0;
    }

    // "wet"（雨上がり・湿潤）：車線の轍や路肩・広場に水たまりが残り、空・太陽・都市ビル群・街灯を鏡面反射する状態
    return 0.72;
  }

  /**
   * 天候（WeatherCondition）または旧プリセット型（WeatherType）を設定する。
   * How: "sunset" / "night" が渡された場合は時間帯（TimeOfDay）を更新し、"clear" / "cloudy" / "rain" の場合は天候を更新する。
   */
  public setWeather(type: WeatherType): void {
    const isLegacyTimeSunset = type === "sunset";
    if (isLegacyTimeSunset) {
      this.setEnvironment("sunset", this.currentWeatherCondition, this.currentRoadSurface);
      return;
    }

    const isLegacyTimeNight = type === "night";
    if (isLegacyTimeNight) {
      this.setEnvironment("night", this.currentWeatherCondition, this.currentRoadSurface);
      return;
    }

    // 雨天に切り替えた場合は路面も自動的に水たまり（puddle）へ連動させ、晴天/曇天に戻した場合は現在の路面状態（雨上がり等）を維持
    const nextSurface: RoadSurfaceCondition = type === "rain" ? "puddle" : this.currentRoadSurface;
    this.setEnvironment(this.currentTimeOfDay, type, nextSurface);
  }

  /**
   * 時間帯（朝・昼・夕暮れ・夜間）× 天候（晴天・曇天・雨天）× 路面状態（乾燥・雨上がり・水たまり）の直交する3軸から
   * 大気・太陽・雲・フォグ・雨パーティクル・路面湿潤度を合成して適用する。
   */
  public setEnvironment(
    timeOfDay: TimeOfDay,
    weather: WeatherCondition,
    roadSurface?: RoadSurfaceCondition,
  ): void {
    this.currentTimeOfDay = timeOfDay;
    this.currentWeatherCondition = weather;
    this.currentWeather = weather;
    if (roadSurface !== undefined) {
      this.currentRoadSurface = roadSurface;
    } else if (weather === "rain") {
      this.currentRoadSurface = "puddle";
    } else {
      this.currentRoadSurface = "dry";
    }

    const base = this.isCoastalPreset
      ? COASTAL_TIME_LIGHTING_PROFILES[timeOfDay]
      : TIME_LIGHTING_PROFILES[timeOfDay];
    const isNight = timeOfDay === "night";
    const isCloudy = weather === "cloudy";
    const isRain = weather === "rain";

    const overcastSlateZenith = isNight ? 0x030712 : 0x1e293b;
    const overcastSlateHorizon = isNight ? 0x0f172a : 0x475569;
    const overcastSunTint = isNight ? 0x1e293b : 0x94a3b8;

    const weatherBlend = isRain ? 0.72 : isCloudy ? 0.48 : 0.0;
    const zenithColor = this.blendHexColors(base.zenithColor, overcastSlateZenith, weatherBlend);
    const horizonColor = this.blendHexColors(base.horizonColor, overcastSlateHorizon, weatherBlend);
    const sunColor = this.blendHexColors(base.sunColor, overcastSunTint, weatherBlend * 0.85);
    const ambientSkyColor = this.blendHexColors(
      base.ambientSkyColor,
      overcastSlateHorizon,
      weatherBlend * 0.75,
    );
    const cloudColor = this.blendHexColors(
      base.cloudColor,
      overcastSlateZenith,
      weatherBlend * 0.65,
    );

    const heightFogProfile = getHeightFogProfileForEnvironment(
      timeOfDay,
      weather,
      this.isCoastalPreset,
    );
    const sunIntensityMultiplier = isRain ? 0.32 : isCloudy ? 0.58 : 1.0;
    const ambientMultiplier = isRain ? 0.68 : isCloudy ? 0.84 : 1.0;

    // Why fogColor を skyShader の horizonColor へ直結するか:
    // 従来の独立した base.fogColor（朝・夕で horizonColor と別色）では遠景ビル群が地平線空色から浮いて
    // 貼り紙状の境界段差が生じていたため、skyShader.uHorizonColor を単一真実源として一致させる。
    const fogColor = horizonColor;
    this.fogColorHex = fogColor;
    this.fogDensity = heightFogProfile.density;

    this.scene.background = new THREE.Color(zenithColor);
    this.scene.fog = new THREE.FogExp2(this.fogColorHex, this.fogDensity);

    this.dirLight.color.setHex(sunColor);
    this.baseSunPosition.set(base.sunPosition[0], base.sunPosition[1], base.sunPosition[2]);
    this.dirLight.position.set(
      this.lastTargetCarPos.x + this.baseSunPosition.x,
      this.lastTargetCarPos.y + this.baseSunPosition.y,
      this.lastTargetCarPos.z + this.baseSunPosition.z,
    );
    this.dirLight.intensity = base.sunIntensity * sunIntensityMultiplier;

    this.hemiLight.color.setHex(ambientSkyColor);
    this.hemiLight.groundColor.setHex(base.ambientGroundColor);
    this.hemiLight.intensity = base.ambientIntensity * ambientMultiplier;

    // 沿岸 HDR GI バウンス光の同期（東京モードでは無効化し既存見た目を完全維持）
    if (this.isCoastalPreset) {
      const bounce = COASTAL_BOUNCE_PROFILES[timeOfDay];
      const bounceWeatherScale = isRain ? 0.3 : isCloudy ? 0.45 : 1.0;
      this.seaBounceLight.color.setHex(bounce.seaColor);
      this.seaBounceLight.intensity = bounce.seaIntensity * bounceWeatherScale;
      this.seaBounceLight.visible = this.seaBounceLight.intensity > 0.001;
      this.skyFillLight.color.setHex(bounce.skyColor);
      this.skyFillLight.intensity = bounce.skyIntensity * ambientMultiplier;
      this.skyFillLight.visible = this.skyFillLight.intensity > 0.001;
      this.syncBounceLightPositions(
        this.lastTargetCarPos.x,
        this.lastTargetCarPos.y,
        this.lastTargetCarPos.z,
      );
    } else {
      this.seaBounceLight.intensity = 0.0;
      this.seaBounceLight.visible = false;
      this.skyFillLight.intensity = 0.0;
      this.skyFillLight.visible = false;
    }

    if (this.scene.environment) {
      this.scene.environmentIntensity = getEnvironmentIntensityForEnvironment(
        timeOfDay,
        weather,
        this.isCoastalPreset,
      );
    }

    const flareAllowed = base.lensflareEnabled && !isRain && !isCloudy;
    // 光学フレア描画は線形深度オクルージョン付きのポストプロセス LensFlarePass に一本化
    this.lensflareConfig = {
      enabled: flareAllowed,
      intensity: flareAllowed ? base.lensflareIntensity : 0.0,
      color: base.lensflareColor,
    };

    this.rainMesh.visible = isRain && this.activeRainCount > 0;
    this.rainSplashMesh.visible = isRain && this.activeSplashCount > 0;
    this.rainIntensity = isRain ? 1.0 : 0.0;
    this.wetness = this.getRoadWetnessTarget();
    this.targetExposure = getExposureForEnvironment(timeOfDay, weather, this.isCoastalPreset);

    const nightFactor = isNight ? 1.0 : timeOfDay === "sunset" ? 0.35 : 0.0;
    this.syncRainShaderEnvironment(horizonColor, sunColor, fogColor, nightFactor);

    const cloudShadowColor = this.blendHexColors(
      base.cloudShadowColor,
      isNight ? 0x020617 : 0x0f172a,
      weatherBlend * 0.8,
    );
    const cloudCoverage = isRain ? 0.94 : isCloudy ? 0.78 : base.baseCloudCoverage;
    const cloudDensity = isRain ? 0.88 : isCloudy ? 0.72 : base.baseCloudDensity;
    const cloudType = isRain ? 0.95 : isCloudy ? 0.62 : timeOfDay === "sunset" ? 0.35 : 0.18;
    const cloudBottomAltitude = isRain ? 420.0 : isCloudy ? 540.0 : 680.0;
    const cloudTopAltitude = isRain ? 1950.0 : isCloudy ? 1750.0 : 1850.0;
    const cloudSpeed = isRain ? 0.042 : isCloudy ? 0.028 : 0.018;
    const silverLiningIntensity = isRain
      ? 0.28
      : isCloudy
        ? 0.42
        : isNight
          ? 0.22
          : timeOfDay === "sunset" || timeOfDay === "morning"
            ? 0.45
            : 0.35;
    const powderStrength = isRain ? 0.95 : isCloudy ? 0.88 : 0.82;
    const cirrusIntensity = isRain
      ? 0.15
      : isCloudy
        ? 0.65
        : isNight
          ? 0.25
          : timeOfDay === "sunset"
            ? this.isCoastalPreset
              ? 0.38
              : 0.72
            : 0.45;
    const starsIntensity = isRain
      ? 0.0
      : isCloudy
        ? base.starsIntensity * 0.25
        : base.starsIntensity;
    const moonIntensity = isRain
      ? base.moonIntensity * 0.15
      : isCloudy
        ? base.moonIntensity * 0.55
        : base.moonIntensity;

    this.baseMoonPosition.set(base.moonPosition[0], base.moonPosition[1], base.moonPosition[2]);
    this.sky.setSunPosition(this.baseSunPosition);
    this.sky.setMoonPosition(this.baseMoonPosition);
    this.sky.setParams({
      zenithColor,
      horizonColor,
      sunColor,
      moonColor: base.moonColor,
      moonIntensity,
      cloudColor,
      cloudShadowColor,
      cloudCoverage,
      cloudDensity,
      cloudType,
      cloudBottomAltitude,
      cloudTopAltitude,
      cloudSpeed,
      silverLiningIntensity,
      powderStrength,
      cirrusIntensity,
      starsIntensity,
    });
  }

  /**
   * YAMLアセットマニフェストで定義されたWeatherPresetを適用する。
   * How: まず時間帯・天候のベース環境（3Dボリュメトリック雲・太陽・月の全パラメータ）を setEnvironment で構築した上で、
   * プリセット固有のカラー・太陽位置・フォグ・雨量を上書き同期する。
   */
  public applyPreset(preset: WeatherPreset): void {
    const isSunsetPreset = preset.id === "sunset";
    const isNightPreset = preset.id === "night";
    const isRainPreset = preset.rain.enabled || preset.id === "rain";
    const isCloudyPreset = preset.id === "cloudy";

    const targetTimeOfDay: TimeOfDay = isSunsetPreset
      ? "sunset"
      : isNightPreset
        ? "night"
        : preset.id === "morning"
          ? "morning"
          : "day";

    const targetWeatherCondition: WeatherCondition = isRainPreset
      ? "rain"
      : isCloudyPreset
        ? "cloudy"
        : "clear";

    const targetRoadSurface: RoadSurfaceCondition = isRainPreset ? "puddle" : "dry";

    // まず 3D ボリュメトリック雲（coverage, type, altitude, silverLining, cirrus）と月パラメータ一式を完全初期化する
    this.setEnvironment(targetTimeOfDay, targetWeatherCondition, targetRoadSurface);

    const baseProfile = TIME_LIGHTING_PROFILES[targetTimeOfDay];

    this.fogColorHex = preset.fogColor;
    this.fogDensity = preset.fogDensity;

    this.scene.background = new THREE.Color(preset.skyColor);
    this.scene.fog = new THREE.FogExp2(preset.fogColor, preset.fogDensity);

    this.dirLight.color.setHex(preset.sunColor);
    this.baseSunPosition.set(preset.sunPosition[0], preset.sunPosition[1], preset.sunPosition[2]);
    this.dirLight.position.set(
      this.lastTargetCarPos.x + this.baseSunPosition.x,
      this.baseSunPosition.y,
      this.lastTargetCarPos.z + this.baseSunPosition.z,
    );
    this.dirLight.intensity = isNightPreset ? 0.5 : isRainPreset ? 1.0 : isSunsetPreset ? 3.2 : 2.8;

    this.hemiLight.color.setHex(preset.ambientColor);
    this.hemiLight.groundColor.setHex(
      isNightPreset ? 0x020617 : isSunsetPreset ? 0x451a03 : 0x526071,
    );
    if (this.scene.environment) {
      this.scene.environmentIntensity = getEnvironmentIntensityForEnvironment(
        targetTimeOfDay,
        targetWeatherCondition,
        this.isCoastalPreset,
      );
    }
    this.hemiLight.intensity = isNightPreset ? 0.45 : isRainPreset ? 0.7 : 1.1;

    this.lensflareConfig = {
      enabled: preset.lensflare.enabled,
      intensity: preset.lensflare.intensity,
      color: preset.lensflare.color,
    };
    this.rainMesh.visible = preset.rain.enabled && this.activeRainCount > 0;
    this.rainSplashMesh.visible = preset.rain.enabled && this.activeSplashCount > 0;

    if (isRainPreset) {
      this.rainIntensity = preset.rain.intensity;
      this.currentRoadSurface = "puddle";
      this.wetness = Math.max(0.92, preset.rain.windshieldWetness);
    } else {
      this.rainIntensity = 0.0;
      this.currentRoadSurface = "dry";
      this.wetness = 0.0;
    }

    const presetNightFactor = isNightPreset ? 1.0 : isSunsetPreset ? 0.35 : 0.0;
    this.syncRainShaderEnvironment(
      preset.fogColor,
      preset.sunColor,
      preset.fogColor,
      presetNightFactor,
    );

    this.sky.setSunPosition(this.baseSunPosition);
    if (isNightPreset) {
      this.baseMoonPosition.copy(this.baseSunPosition);
      this.sky.setMoonPosition(this.baseMoonPosition);
    }
    this.sky.setParams({
      zenithColor: preset.skyColor,
      horizonColor: preset.fogColor,
      sunColor: preset.sunColor,
      moonColor: baseProfile.moonColor,
      moonIntensity: isRainPreset ? baseProfile.moonIntensity * 0.15 : baseProfile.moonIntensity,
      cloudDensity: isRainPreset ? 0.85 : isNightPreset ? 0.34 : baseProfile.baseCloudDensity,
      starsIntensity: isRainPreset ? 0.0 : isNightPreset ? 0.9 : baseProfile.starsIntensity,
    });
  }

  /**
   * 現在の時間帯プリセットと経過秒数から HH:MM 形式の時刻文字列を取得する。
   */
  public getClockText(): string {
    const meta = TIME_OF_DAY_CONFIG[this.currentTimeOfDay];
    const additionalMinutes = Math.floor(this.elapsedSimSeconds / 60) % 60;
    const totalMinutes = meta.baseHour * 60 + meta.baseMinute + additionalMinutes;
    const hh = Math.floor(totalMinutes / 60) % 24;
    const mm = totalMinutes % 60;
    return `${hh.toString().padStart(2, "0")}:${mm.toString().padStart(2, "0")}`;
  }

  /**
   * 現在の時間帯・天候・路面状態の多言語ラベル（既定: 日本語 `"ja"`）を取得する。
   */
  public getEnvironmentSummary(locale: SupportedLocale = "ja"): {
    timeOfDay: TimeOfDay;
    timeLabel: string;
    clockText: string;
    weather: WeatherCondition;
    weatherLabel: string;
    roadSurface: RoadSurfaceCondition;
    roadSurfaceLabel: string;
  } {
    return {
      timeOfDay: this.currentTimeOfDay,
      timeLabel: localizeTimeOfDaySummaryLabel(this.currentTimeOfDay, locale),
      clockText: this.getClockText(),
      weather: this.currentWeatherCondition,
      weatherLabel: localizeWeatherSummaryLabel(this.currentWeatherCondition, locale),
      roadSurface: this.currentRoadSurface,
      roadSurfaceLabel: localizeRoadSurfaceLabel(this.currentRoadSurface, locale),
    };
  }

  /**
   * 夜間ライト・ヘッドライトを点灯すべき環境か判定する（夜間、夕暮れ、または雨天時）。
   */
  public shouldEnableHeadlights(): boolean {
    const isDarkTime = this.currentTimeOfDay === "night" || this.currentTimeOfDay === "sunset";
    const isRainy = this.currentWeatherCondition === "rain";
    return isDarkTime || isRainy;
  }

  /**
   * 都市の街灯・窓明かり・東京駅ライトアップを点灯すべき時間帯か判定する。
   */
  public isCityLightActive(): boolean {
    return this.currentTimeOfDay === "night" || this.currentTimeOfDay === "sunset";
  }

  public updateSky(time: number, cameraPos: THREE.Vector3): void {
    this.sky.update(time, cameraPos);
  }

  public getSunDirection(): THREE.Vector3 {
    return this.scratchSunDir.copy(this.baseSunPosition).normalize();
  }

  public getMoonDirection(): THREE.Vector3 {
    return this.scratchMoonDir.copy(this.baseMoonPosition).normalize();
  }

  public getSunWorldPosition(): THREE.Vector3 {
    return this.scratchSunWorldPos.copy(this.baseSunPosition);
  }

  public getMoonWorldPosition(): THREE.Vector3 {
    return this.scratchMoonWorldPos.copy(this.baseMoonPosition);
  }

  public getSunColor(): THREE.Color {
    return this.dirLight.color;
  }

  /**
   * 現在の `AtmosphericSky` (`skyShader.ts`) のライブ地平線色 (`uHorizonColor`) を返す。
   */
  public getSkyHorizonColor(): THREE.Color {
    const horizonUniform = this.sky.material.uniforms.uHorizonColor;
    return horizonUniform ? (horizonUniform.value as THREE.Color) : this.fallbackHorizonColor;
  }

  /**
   * 現在の `AtmosphericSky` (`skyShader.ts`) のライブ天頂色 (`uZenithColor`) を返す。
   */
  public getSkyZenithColor(): THREE.Color {
    const zenithUniform = this.sky.material.uniforms.uZenithColor;
    return zenithUniform ? (zenithUniform.value as THREE.Color) : this.fallbackZenithColor;
  }

  /**
   * 現在の時間帯 × 天候 × 沿岸プリセットに応じた height fog + skyShader 空色連動パラメータ一式を返す。
   * カスタム YAML プリセット適用時 (`applyPreset`) の `fogDensity` もそのまま尊重する。
   */
  public getHeightFogParams(isCoastalOverride?: boolean): HeightFogEnvironmentProfile & {
    skyHorizonColor: THREE.Color;
    skyZenithColor: THREE.Color;
    seaLevelY: number;
  } {
    const isCoastal = isCoastalOverride ?? this.isCoastalPreset;
    const profile = getHeightFogProfileForEnvironment(
      this.currentTimeOfDay,
      this.currentWeatherCondition,
      isCoastal,
    );
    return {
      ...profile,
      density: isCoastal === this.isCoastalPreset ? this.fogDensity : profile.density,
      skyHorizonColor: this.getSkyHorizonColor(),
      skyZenithColor: this.getSkyZenithColor(),
      seaLevelY: 0.0,
    };
  }

  public getLensFlareConfig() {
    return this.lensflareConfig;
  }

  /**
   * 現在の時間帯 × 天候に対応する目標露出値 (`toneMappingExposure`) を返す。
   */
  public getTargetExposure(): number {
    return this.targetExposure;
  }

  /**
   * 補間適用後の現在露出値 (`toneMappingExposure`) を返す。
   */
  public getCurrentExposure(): number {
    return this.currentExposure;
  }

  /**
   * 初期起動直後など補間せずに目標露出値へ即時同期する。
   */
  public snapExposureToTarget(): void {
    this.currentExposure = this.targetExposure;
  }

  /**
   * 水たまりシェーダー（PuddleMaterial / JapaneseRoadMaterial）へ渡す大気・太陽・波紋パラメータを取得する。
   * How: 現在の時間帯・天候・路面状態に応じた雨滴波紋強度・太陽ベクトル・空の天頂/地平線カラー・夜間係数を返す。
   */
  public getPuddleEnvironmentParams() {
    const isNight = this.currentTimeOfDay === "night";
    const isSunset = this.currentTimeOfDay === "sunset";
    const nightFactor = isNight ? 1.0 : isSunset ? 0.35 : 0.0;
    // Why 雨上がり路面（wet / puddle）でも雨が降っていない時は rippleIntensity を 0.0 にするか:
    // 晴天や曇天の「雨上がり・湿潤 (wet)」「水たまり (puddle)」路面に固定の baseRipple を与えると、
    // 雨が降っていない快晴の空の下でも路面に雨粒が落ちる同心円波紋が常時発生して不自然になるため、
    // 着水波紋強度 (rippleIntensity) は実際の降雨量 (this.rainIntensity) にのみ連動させる。
    const isRainingOnWetRoad = this.currentRoadSurface !== "dry" && this.rainIntensity >= 0.02;
    const rippleIntensity = isRainingOnWetRoad ? this.rainIntensity : 0.0;
    const horizonUniform = this.sky.material.uniforms.uHorizonColor;
    const zenithUniform = this.sky.material.uniforms.uZenithColor;

    return {
      rippleIntensity,
      sunDirection: this.getSunDirection(),
      sunColor: this.dirLight.color,
      skyHorizonColor: horizonUniform
        ? (horizonUniform.value as THREE.Color)
        : this.fallbackHorizonColor,
      skyZenithColor: zenithUniform
        ? (zenithUniform.value as THREE.Color)
        : this.fallbackZenithColor,
      nightFactor,
    };
  }

  public update(
    dt: number,
    carPos: THREE.Vector3,
    carVelocity: THREE.Vector3,
    carYaw?: number,
  ): void {
    this.elapsedSimSeconds += dt;

    if (carYaw !== undefined && Number.isFinite(carYaw)) {
      this.lastCarYaw = carYaw;
    } else if (carVelocity.x * carVelocity.x + carVelocity.z * carVelocity.z > 0.25) {
      this.lastCarYaw = Math.atan2(carVelocity.x, carVelocity.z);
    }

    // Why シャドウカメラをシャドウマップテクセル単位へスナップするか:
    // 連続移動すると影エッジが毎フレーム振動（テクセルスイミング）するため、テクセル幅に量子化して安定化させる。
    this.lastTargetCarPos.copy(carPos);
    const shadowCam = this.dirLight.shadow.camera;
    const shadowMapWidth = Math.max(1, this.dirLight.shadow.mapSize.width);
    const shadowFrustumWidth = shadowCam.right - shadowCam.left;
    const texelSize = shadowFrustumWidth / shadowMapWidth;
    const snappedX = Math.round(carPos.x / texelSize) * texelSize;
    const snappedZ = Math.round(carPos.z / texelSize) * texelSize;
    const targetY = Math.max(0, carPos.y - 0.8);

    this.dirLight.target.position.set(snappedX, targetY, snappedZ);
    this.dirLight.position.set(
      snappedX + this.baseSunPosition.x,
      targetY + this.baseSunPosition.y,
      snappedZ + this.baseSunPosition.z,
    );
    this.dirLight.target.updateMatrixWorld();

    if (this.isCoastalPreset) {
      this.syncBounceLightPositions(snappedX, targetY, snappedZ);
    }

    const isRainWeather = this.currentWeatherCondition === "rain";

    const targetRain = isRainWeather ? 1.0 : 0.0;
    this.rainIntensity = THREE.MathUtils.lerp(this.rainIntensity, targetRain, dt * 2.5);

    const targetWet = this.getRoadWetnessTarget();
    const wetLerpSpeed = isRainWeather ? 1.8 : 1.4;
    this.wetness = THREE.MathUtils.lerp(this.wetness, targetWet, dt * wetLerpSpeed);

    // 時間帯・天候切替時に露出が急変しないようフレームレート非依存の指数補間で追従させる
    const safeExposureDt = THREE.MathUtils.clamp(Number.isFinite(dt) ? dt : 0, 0, 0.25);
    const hasExposureDelta = Math.abs(this.currentExposure - this.targetExposure) > 0.0005;
    if (hasExposureDelta) {
      const exposureAlpha = 1.0 - Math.exp(-safeExposureDt * EXPOSURE_TRANSITION_SPEED);
      this.currentExposure = THREE.MathUtils.lerp(
        this.currentExposure,
        this.targetExposure,
        exposureAlpha,
      );
      const isConverged = Math.abs(this.currentExposure - this.targetExposure) <= 0.0005;
      if (isConverged) {
        this.currentExposure = this.targetExposure;
      }
    } else {
      this.currentExposure = this.targetExposure;
    }

    const isRaining = this.rainIntensity > 0.02;
    this.rainMesh.visible = isRaining && this.activeRainCount > 0;
    this.rainSplashMesh.visible = this.rainIntensity > 0.05 && this.activeSplashCount > 0;
    if (isRaining) {
      this.updateRainParticles(dt, carPos, carVelocity);
    }
  }

  /**
   * 空中雨ストリークおよび路面クラウンスプラッシュシェーダーへ現在の環境光カラーを同期する。
   */
  private syncRainShaderEnvironment(
    skyHex: number,
    sunHex: number,
    fogHex: number,
    nightFactor: number,
  ): void {
    const rainU = this.rainMaterial.uniforms;
    (rainU.uSkyColor.value as THREE.Color).setHex(skyHex);
    (rainU.uSunColor.value as THREE.Color).setHex(sunHex);
    (rainU.uFogColor.value as THREE.Color).setHex(fogHex);
    rainU.uNightFactor.value = nightFactor;
    rainU.uRainIntensity.value = this.rainIntensity;

    const splashU = this.rainSplashMaterial.uniforms;
    (splashU.uSkyColor.value as THREE.Color).setHex(skyHex);
    (splashU.uSunColor.value as THREE.Color).setHex(sunHex);
    splashU.uRainIntensity.value = this.rainIntensity;
  }

  private updateRainParticles(
    _dt: number,
    carPos: THREE.Vector3,
    carVelocity: THREE.Vector3,
  ): void {
    const rainU = this.rainMaterial.uniforms;
    rainU.uTime.value = this.elapsedSimSeconds;
    rainU.uRainIntensity.value = this.rainIntensity;
    (rainU.uCarPos.value as THREE.Vector3).copy(carPos);
    (rainU.uCarVel.value as THREE.Vector3).copy(carVelocity);
    rainU.uCarYaw.value = this.lastCarYaw;

    const splashU = this.rainSplashMaterial.uniforms;
    splashU.uTime.value = this.elapsedSimSeconds;
    splashU.uRainIntensity.value = this.rainIntensity;
    (splashU.uCarPos.value as THREE.Vector3).copy(carPos);
    splashU.uCarYaw.value = this.lastCarYaw;
  }

  private syncBounceLightPositions(targetX: number, targetY: number, targetZ: number): void {
    this.seaBounceLight.target.position.set(targetX, targetY, targetZ);
    this.seaBounceLight.position.set(
      targetX + this.seaBounceOffset.x,
      targetY + this.seaBounceOffset.y,
      targetZ + this.seaBounceOffset.z,
    );
    this.seaBounceLight.target.updateMatrixWorld();

    this.skyFillLight.target.position.set(targetX, targetY, targetZ);
    this.skyFillLight.position.set(
      targetX + this.skyFillOffset.x,
      targetY + this.skyFillOffset.y,
      targetZ + this.skyFillOffset.z,
    );
    this.skyFillLight.target.updateMatrixWorld();
  }

  public dispose(): void {
    this.scene.remove(this.hemiLight);
    this.scene.remove(this.dirLight);
    this.scene.remove(this.dirLight.target);
    this.scene.remove(this.seaBounceLight);
    this.scene.remove(this.seaBounceLight.target);
    this.scene.remove(this.skyFillLight);
    this.scene.remove(this.skyFillLight.target);
    this.scene.remove(this.rainMesh);
    this.scene.remove(this.rainSplashMesh);
    this.scene.remove(this.sky.mesh);

    this.dirLight.shadow.map?.dispose();
    this.dirLight.dispose();
    this.seaBounceLight.dispose();
    this.skyFillLight.dispose();
    this.hemiLight.dispose();
    this.rainMesh.geometry.dispose();
    this.rainMaterial.dispose();
    this.rainSplashMesh.geometry.dispose();
    this.rainSplashMaterial.dispose();
    this.sky.dispose();
  }
}
