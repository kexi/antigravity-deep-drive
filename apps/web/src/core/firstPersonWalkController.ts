import * as THREE from "three";

export type EnoshimaViewpointId =
  | "slope_classic"
  | "crossing_closeup"
  | "r134_enoshima"
  | "beach_lookback"
  | "station_platform"
  | "katase_bridge"
  | "bronze_torii_nakamise"
  | "shrine_zuishinmon"
  | "seacandle_summit"
  | "chigogafuchi_iwaya"
  | "yacht_harbor";

export interface EnoshimaViewpointSpec {
  id: EnoshimaViewpointId;
  label: string;
  /** 鎌倉高校前1号踏切アンカーからの相対 X [m] (+X = 東) */
  xRel: number;
  /** 鎌倉高校前1号踏切アンカーからの相対 Z [m] (+Z = 南) */
  zRel: number;
  /** 北基準・時計回り方位角 [deg] (0=北, 90=東, 180=南, 270=西) */
  bearingDeg: number;
  /** 上下仰角 [deg] (正=上, 負=下) */
  pitchDeg: number;
  description: string;
}

/**
 * 鎌倉高校前〜七里ヶ浜〜片瀬〜江の島全域の11大ボディカム撮影視点プリセット（アンカー相対座標）
 * Why slope_classic を bearingDeg = 202° に設定するか:
 *   16:9 広角 74° VFOV（水平約 106.5°）で、正面の日坂・1号踏切・江ノ電・R134・相模湾と
 *   右奥 250.0° 方向の江の島・シーキャンドルシルエットを同一フレームに自然に収めるため。
 */
export const ENOSHIMA_VIEWPOINTS: Record<EnoshimaViewpointId, EnoshimaViewpointSpec> = {
  slope_classic: {
    id: "slope_classic",
    label: "坂道定番",
    xRel: 0.4,
    zRel: -27.5,
    bearingDeg: 202.0,
    pitchDeg: -5.0,
    description: "日坂中腹から踏切・江ノ電・R134・相模湾・江の島を望む定番アングル",
  },
  crossing_closeup: {
    id: "crossing_closeup",
    label: "踏切至近",
    xRel: -2.2,
    zRel: -8.5,
    bearingDeg: 162.0,
    pitchDeg: -2.5,
    description: "警報機・遮断機・バラスト・レール・海面の煌めきを間近に捉える視点",
  },
  r134_enoshima: {
    id: "r134_enoshima",
    label: "R134・江の島",
    xRel: -1.5,
    zRel: 18.0,
    bearingDeg: 248.0,
    pitchDeg: -1.5,
    description: "国道134号海側歩道から西陽の相模湾・砕波・江の島を正面に望む視点",
  },
  beach_lookback: {
    id: "beach_lookback",
    label: "七里ヶ浜海岸",
    xRel: -12.0,
    zRel: 42.0,
    bearingDeg: 22.0,
    pitchDeg: 6.5,
    description: "七里ヶ浜砂浜から護岸・R134・踏切・江ノ電・鎌倉の丘を見上げる視点",
  },
  station_platform: {
    id: "station_platform",
    label: "駅ホーム",
    xRel: -132.0,
    zRel: -8.0,
    bearingDeg: 242.0,
    pitchDeg: -2.0,
    description: "鎌倉高校前駅海側ホームから相模湾と江の島方面を望む視点",
  },
  katase_bridge: {
    id: "katase_bridge",
    label: "弁天橋・片瀬",
    // 弁天橋（東側歩行者デッキ）中央 centerline: z=-55 付近の BRIDGE_NORTH→SOUTH 補間 - BRIDGE_EAST * 7.8
    xRel: -1725.2,
    zRel: -53.1,
    bearingDeg: 194.0,
    pitchDeg: 2.0,
    description: "片瀬海岸・弁天橋歩行者デッキから江の島大橋と江の島全景を望む視点",
  },
  bronze_torii_nakamise: {
    id: "bronze_torii_nakamise",
    label: "青銅鳥居・仲見世",
    // 青銅鳥居 (-1904.3, +550.4) の北東 6.8m 手前（DEM +9.38m・スロープ上端 +8.75m の上方）から鳥居正面を望む
    xRel: -1900.0,
    zRel: 545.0,
    bearingDeg: 218.0,
    pitchDeg: 5.0,
    description: "青銅の鳥居正面から石畳の仲見世通りと江の島神社方面を望む視点",
  },
  shrine_zuishinmon: {
    id: "shrine_zuishinmon",
    label: "瑞心門・辺津宮",
    xRel: -2005.0,
    zRel: 694.0,
    bearingDeg: 218.0,
    pitchDeg: 12.0,
    description: "朱鳥居と石段の正面に竜宮造りの瑞心門全体を見上げる視点",
  },
  seacandle_summit: {
    id: "seacandle_summit",
    label: "シーキャンドル展望",
    // シーキャンドル (-2145.9, +753.4, 全高 59.8m) から 48.9m 離れ、VFOV 74° で基部〜頂上まで一括フレーミング
    xRel: -2102.0,
    zRel: 775.0,
    bearingDeg: 296.0,
    pitchDeg: 18.0,
    description: "サムエル・コッキング苑の山頂テラスからシーキャンドル全景を見上げる視点",
  },
  chigogafuchi_iwaya: {
    id: "chigogafuchi_iwaya",
    label: "稚児ヶ淵・岩屋",
    xRel: -2542.0,
    zRel: 992.0,
    bearingDeg: 230.0,
    pitchDeg: -6.0,
    description: "海蝕台地の稚児ヶ淵から荒磯の白波と西陽の水平線を望む視点",
  },
  yacht_harbor: {
    id: "yacht_harbor",
    label: "ヨットハーバー",
    // 湘南港水際レール際 (17_yacht_harbor_promenade.jpg) から泊地・係留ヨット・防波堤灯台を一望
    xRel: -1548.0,
    zRel: 822.0,
    bearingDeg: 112.0,
    pitchDeg: 0.0,
    description: "湘南港プロムナードから静穏な泊地・係留ヨット・防波堤灯台を望む視点",
  },
};

export interface WalkInputState {
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  sprint: boolean;
}

export interface WalkBoundsRelative {
  minXRel: number;
  maxXRel: number;
  minZRel: number;
  maxZRel: number;
}

export interface FirstPersonWalkControllerOptions {
  /** アンカー X ワールド座標（既定: 鎌倉高校前1号踏切 -19088.55） */
  anchorX?: number;
  /** アンカー Z ワールド座標（既定: 鎌倉高校前1号踏切 +39426.27） */
  anchorZ?: number;
  /** ワールド座標 (x, z) の地盤高度 [m] を返すサンプラー（疎結合注入） */
  sampleGroundY: (worldX: number, worldZ: number) => number;
  /** 通常歩行速度 [m/s]（既定: 1.45） */
  walkSpeedMps?: number;
  /** ダッシュ速度 [m/s]（既定: 3.2） */
  sprintSpeedMps?: number;
  /** 目線高 [m]（既定: 1.62） */
  eyeHeightM?: number;
  /** 海岸立ち入り下限地盤高 [m]（既定: 0.25） */
  minGroundY?: number;
  /** 移動可能範囲（アンカー相対） */
  bounds?: WalkBoundsRelative;
}

export interface HeadbobOffset {
  x: number;
  y: number;
  rollRad: number;
}

const DEFAULT_ANCHOR_X = -19088.55;
const DEFAULT_ANCHOR_Z = 39426.27;
const DEFAULT_BOUNDS: WalkBoundsRelative = {
  minXRel: -2900,
  maxXRel: 850,
  minZRel: -650,
  maxZRel: 1250,
};

/**
 * 一人称ボディカム歩行コントローラー (`FirstPersonWalkController`)
 *
 * 【特徴】
 * - 実寸目線高 `1.62m`、歩行 `1.45m/s` / ダッシュ `3.2m/s`。
 * - 疎結合な `sampleGroundY(x, z)` による連続接地と緩やかな段差スムージング。
 * - 2倍周波数の上下ボブ・1倍周波数の左右揺れ・踵着地ロール・待機時の微細呼吸揺れ。
 * - 海岸境界（`groundY >= 0.25m`）で浅瀬への深入りを防ぎ、軸ごとに滑らかにスライド移動。
 */
export class FirstPersonWalkController {
  public static readonly EYE_HEIGHT_M = 1.62;
  public static readonly WALK_SPEED_MPS = 1.45;
  public static readonly SPRINT_SPEED_MPS = 3.2;
  public static readonly MIN_GROUND_Y = 0.25;
  public static readonly MIN_PITCH_RAD = THREE.MathUtils.degToRad(-72);
  public static readonly MAX_PITCH_RAD = THREE.MathUtils.degToRad(75);

  public currentViewpoint: EnoshimaViewpointId | null = "slope_classic";
  public readonly position = new THREE.Vector3();
  public readonly groundPos = new THREE.Vector2();
  public yawRad = 0;
  public pitchRad = 0;
  public isMoving = false;
  public isSprinting = false;

  private anchorX: number;
  private anchorZ: number;
  private sampleGroundY: (worldX: number, worldZ: number) => number;
  private readonly walkSpeedMps: number;
  private readonly sprintSpeedMps: number;
  private readonly eyeHeightM: number;
  private readonly minGroundY: number;
  private readonly bounds: WalkBoundsRelative;

  private smoothedGroundY = 0;
  private stepPhase = 0;
  private breathPhase = 0;
  private bobBlend = 0;
  private headbobOffset: HeadbobOffset = { x: 0, y: 0, rollRad: 0 };

  private readonly scratchForward = new THREE.Vector3();
  private readonly scratchRight = new THREE.Vector3();
  private readonly scratchMove = new THREE.Vector3();

  constructor(options: FirstPersonWalkControllerOptions) {
    this.anchorX = options.anchorX ?? DEFAULT_ANCHOR_X;
    this.anchorZ = options.anchorZ ?? DEFAULT_ANCHOR_Z;
    this.sampleGroundY = options.sampleGroundY;
    this.walkSpeedMps = options.walkSpeedMps ?? FirstPersonWalkController.WALK_SPEED_MPS;
    this.sprintSpeedMps = options.sprintSpeedMps ?? FirstPersonWalkController.SPRINT_SPEED_MPS;
    this.eyeHeightM = options.eyeHeightM ?? FirstPersonWalkController.EYE_HEIGHT_M;
    this.minGroundY = options.minGroundY ?? FirstPersonWalkController.MIN_GROUND_Y;
    this.bounds = options.bounds ?? { ...DEFAULT_BOUNDS };

    this.setViewpoint("slope_classic");
  }

  public setAnchor(anchorX: number, anchorZ: number): void {
    this.anchorX = anchorX;
    this.anchorZ = anchorZ;
  }

  public setGroundSampler(sampler: (worldX: number, worldZ: number) => number): void {
    this.sampleGroundY = sampler;
    const sampled = this.sampleGroundY(this.groundPos.x, this.groundPos.y);
    if (Number.isFinite(sampled)) {
      this.smoothedGroundY = sampled;
      this.position.y = this.smoothedGroundY + this.eyeHeightM;
    }
  }

  /**
   * 5つの定番撮影視点プリセットへ即座に移動する。
   */
  public setViewpoint(id: EnoshimaViewpointId): void {
    const spec = ENOSHIMA_VIEWPOINTS[id];
    this.currentViewpoint = id;
    this.setPose(
      this.anchorX + spec.xRel,
      this.anchorZ + spec.zRel,
      spec.bearingDeg,
      spec.pitchDeg,
    );
  }

  /**
   * ワールド座標・方位角（北基準時計回り）・仰角でカメラ姿勢を直接設定する。
   */
  public setPose(worldX: number, worldZ: number, bearingDeg: number, pitchDeg = 0): void {
    this.groundPos.set(worldX, worldZ);
    const groundY = this.safeSampleGroundY(worldX, worldZ);
    this.smoothedGroundY = groundY;
    this.position.set(worldX, groundY + this.eyeHeightM, worldZ);

    // Three.js の +Y 反時計回り yaw と方位角（北=0°, 東=90°時計回り）を厳密に変換する
    this.yawRad = -THREE.MathUtils.degToRad(bearingDeg);
    this.pitchRad = THREE.MathUtils.clamp(
      THREE.MathUtils.degToRad(pitchDeg),
      FirstPersonWalkController.MIN_PITCH_RAD,
      FirstPersonWalkController.MAX_PITCH_RAD,
    );
    this.headbobOffset = { x: 0, y: 0, rollRad: 0 };
    this.bobBlend = 0;
  }

  /**
   * マウスドラッグ・タッチ視点操作の相対角度を加算する（+deltaYaw = 左旋回, +deltaPitch = 上向き）。
   */
  public addLookDelta(deltaYawRad: number, deltaPitchRad: number): void {
    if (Number.isFinite(deltaYawRad)) {
      this.yawRad += deltaYawRad;
    }
    if (Number.isFinite(deltaPitchRad)) {
      this.pitchRad = THREE.MathUtils.clamp(
        this.pitchRad + deltaPitchRad,
        FirstPersonWalkController.MIN_PITCH_RAD,
        FirstPersonWalkController.MAX_PITCH_RAD,
      );
    }
  }

  public getHeadbobOffset(): HeadbobOffset {
    return { ...this.headbobOffset };
  }

  public getAnchorRelativePosition(): { x: number; z: number; y: number } {
    return {
      x: this.groundPos.x - this.anchorX,
      z: this.groundPos.y - this.anchorZ,
      y: this.smoothedGroundY,
    };
  }

  public getBearingDeg(): number {
    const rawDeg = -THREE.MathUtils.radToDeg(this.yawRad);
    return ((rawDeg % 360) + 360) % 360;
  }

  private safeSampleGroundY(worldX: number, worldZ: number): number {
    const y = this.sampleGroundY(worldX, worldZ);
    return Number.isFinite(y) ? y : 0;
  }

  private isWalkable(worldX: number, worldZ: number): boolean {
    const xRel = worldX - this.anchorX;
    const zRel = worldZ - this.anchorZ;
    const isInsideBounds =
      xRel >= this.bounds.minXRel &&
      xRel <= this.bounds.maxXRel &&
      zRel >= this.bounds.minZRel &&
      zRel <= this.bounds.maxZRel;
    if (!isInsideBounds) {
      return false;
    }
    const groundY = this.safeSampleGroundY(worldX, worldZ);
    return groundY >= this.minGroundY;
  }

  /**
   * 1 フレーム分の歩行移動・ヘッドボブ・接地更新を実行し、カメラ姿勢へ反映する。
   */
  public update(dt: number, input: WalkInputState, camera: THREE.PerspectiveCamera): void {
    const isInvalidDt = !(dt > 0 && dt < 0.25);
    if (isInvalidDt) {
      this.applyToCamera(camera);
      return;
    }

    // 水平前後（yaw=0 が -Z 北向き）と右軸を算出
    this.scratchForward.set(-Math.sin(this.yawRad), 0, -Math.cos(this.yawRad));
    this.scratchRight.set(Math.cos(this.yawRad), 0, -Math.sin(this.yawRad));

    let moveForward = 0;
    let moveRight = 0;
    if (input.forward) {
      moveForward += 1;
    }
    if (input.backward) {
      moveForward -= 1;
    }
    if (input.right) {
      moveRight += 1;
    }
    if (input.left) {
      moveRight -= 1;
    }

    const hasMoveInput = moveForward !== 0 || moveRight !== 0;
    this.isMoving = hasMoveInput;
    this.isSprinting = hasMoveInput && input.sprint;

    if (hasMoveInput) {
      this.currentViewpoint = null;
      this.scratchMove
        .set(0, 0, 0)
        .addScaledVector(this.scratchForward, moveForward)
        .addScaledVector(this.scratchRight, moveRight)
        .normalize();

      const speed = this.isSprinting ? this.sprintSpeedMps : this.walkSpeedMps;
      const stepX = this.scratchMove.x * speed * dt;
      const stepZ = this.scratchMove.z * speed * dt;

      const candX = this.groundPos.x + stepX;
      const candZ = this.groundPos.y + stepZ;

      const canMoveBoth = this.isWalkable(candX, candZ);
      if (canMoveBoth) {
        this.groundPos.set(candX, candZ);
      } else {
        // 海岸線や範囲端では斜めに滑るように軸単位でフォールバック判定
        const canMoveX = this.isWalkable(candX, this.groundPos.y);
        if (canMoveX) {
          this.groundPos.x = candX;
        }
        const canMoveZ = this.isWalkable(this.groundPos.x, candZ);
        if (canMoveZ) {
          this.groundPos.y = candZ;
        }
      }
    }

    // 急峻な参道石段（青銅鳥居 +9m → 瑞心門 +46m → 中津宮 +61m）や弁天橋デッキ境界への滑らかな追従
    const targetGroundY = this.safeSampleGroundY(this.groundPos.x, this.groundPos.y);
    const groundDelta = Math.abs(targetGroundY - this.smoothedGroundY);
    const isLargeBridgeOrTeleportJump = groundDelta > 3.5;
    if (isLargeBridgeOrTeleportJump) {
      this.smoothedGroundY = targetGroundY;
    } else {
      const followRate = groundDelta > 0.35 ? 24.0 : 18.0;
      const groundLerp = 1.0 - Math.exp(-followRate * dt);
      this.smoothedGroundY = THREE.MathUtils.lerp(this.smoothedGroundY, targetGroundY, groundLerp);
    }

    // 歩行ヘッドボブ（2×ステップ周波数上下 + 1×左右揺れ + 踵着地ロール）＆待機呼吸揺れ
    this.breathPhase += dt * Math.PI * 2.0 * 0.24;
    const targetBlend = hasMoveInput ? 1.0 : 0.0;
    this.bobBlend = THREE.MathUtils.lerp(this.bobBlend, targetBlend, 1.0 - Math.exp(-10.0 * dt));

    if (hasMoveInput) {
      const stepFreqHz = this.isSprinting ? 2.75 : 1.85;
      this.stepPhase += dt * Math.PI * 2.0 * stepFreqHz;
    }

    const vertAmp = this.isSprinting ? 0.052 : 0.028;
    const latAmp = this.isSprinting ? 0.032 : 0.018;
    const rollAmp = this.isSprinting ? 0.009 : 0.0045;

    const walkY = Math.sin(this.stepPhase * 2.0) * vertAmp;
    const walkX = Math.sin(this.stepPhase) * latAmp;
    const walkRoll = Math.sin(this.stepPhase) * rollAmp;

    const idleY = Math.sin(this.breathPhase) * 0.0045;
    const idleX = Math.sin(this.breathPhase * 0.58) * 0.0025;
    const idleRoll = Math.sin(this.breathPhase * 0.42) * 0.0012;

    this.headbobOffset = {
      x: THREE.MathUtils.lerp(idleX, walkX, this.bobBlend),
      y: THREE.MathUtils.lerp(idleY, walkY, this.bobBlend),
      rollRad: THREE.MathUtils.lerp(idleRoll, walkRoll, this.bobBlend),
    };

    this.position.set(
      this.groundPos.x + this.scratchRight.x * this.headbobOffset.x,
      this.smoothedGroundY + this.eyeHeightM + this.headbobOffset.y,
      this.groundPos.y + this.scratchRight.z * this.headbobOffset.x,
    );

    this.applyToCamera(camera);
  }

  /**
   * 算出済みワールド座標と YXZ 回転（Pitch / Yaw / Roll）をカメラへ適用する。
   */
  public applyToCamera(camera: THREE.PerspectiveCamera): void {
    camera.position.copy(this.position);
    camera.rotation.order = "YXZ";
    camera.rotation.set(this.pitchRad, this.yawRad, this.headbobOffset.rollRad);
    camera.up.set(0, 1, 0);
  }

  public dispose(): void {
    this.isMoving = false;
    this.isSprinting = false;
    this.headbobOffset = { x: 0, y: 0, rollRad: 0 };
    this.bobBlend = 0;
  }
}
