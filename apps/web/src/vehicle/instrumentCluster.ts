import * as THREE from "three";
import { applyTextureAnisotropy } from "../textures/textureAnisotropy";
import type { TurnSignalState, VehicleState, WiperMode } from "../types";

export interface InstrumentClusterRenderContext {
  readonly rainIntensity: number;
  readonly turnSignalState: TurnSignalState;
  readonly turnSignalBlinkOn: boolean;
  readonly headlightsEnabled: boolean;
  readonly wiperMode: WiperMode;
  readonly clockText: string;
}

export interface InstrumentClusterActuators {
  readonly speedNeedleGroup?: THREE.Group;
  readonly tachNeedleGroup?: THREE.Group;
  readonly electroShifterGroup?: THREE.Group;
}

/**
 * 運転席 12.3インチ フルTFTデジタル＋2眼リングメータークラスターの Canvas2D 描画・補間コントローラー。
 */
export class InstrumentClusterDisplay {
  public canvas: HTMLCanvasElement | null = null;
  public context: CanvasRenderingContext2D | null = null;
  public texture: THREE.CanvasTexture | null = null;

  private updateElapsed = 1.0;
  private smoothedSpeedKmh = 0;
  private smoothedRpm = 780;
  private smoothedPowerRatio = 0;
  private tripDistanceKm = 0;
  private readonly odometerBaseKm = 12480.4;

  public createScreenMaterial(): THREE.MeshBasicMaterial {
    const isBrowserCanvasAvailable =
      typeof document !== "undefined" && typeof HTMLCanvasElement !== "undefined";
    if (!isBrowserCanvasAvailable) {
      return new THREE.MeshBasicMaterial({ color: 0x061020, toneMapped: false });
    }

    const canvas = document.createElement("canvas");
    canvas.width = 768;
    canvas.height = 256;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return new THREE.MeshBasicMaterial({ color: 0x061020, toneMapped: false });
    }

    this.canvas = canvas;
    this.context = ctx;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    applyTextureAnisotropy(tex, "signage");
    this.texture = tex;
    return new THREE.MeshBasicMaterial({ map: tex, toneMapped: false });
  }

  public requestImmediateRefresh(): void {
    this.updateElapsed = 1.0;
  }

  public getTripDistanceKm(): number {
    return this.tripDistanceKm;
  }

  public getSmoothedRpm(): number {
    return this.smoothedRpm;
  }

  public render(state: VehicleState, renderCtx: InstrumentClusterRenderContext): void {
    const ctx = this.context;
    const canvas = this.canvas;
    const tex = this.texture;
    const isReady = Boolean(ctx && canvas && tex);
    if (!isReady || !ctx || !canvas || !tex) {
      return;
    }

    const w = canvas.width; // 768
    const h = canvas.height; // 256
    const speedKmh = Math.max(0, state.speedKmh);
    const rpm = Math.max(0, this.smoothedRpm);
    const { rainIntensity } = renderCtx;

    // 1. クラウン TFT 液晶ディープミッドナイトグラデーション背景
    const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
    bgGrad.addColorStop(0, "#040814");
    bgGrad.addColorStop(0.5, "#071022");
    bgGrad.addColorStop(1, "#03060e");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // 2. 上部ステータス＆インジケーターバー（ウインカー、ライト点灯、ワイパー、外気温、時刻）
    ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
    ctx.fillRect(0, 0, w, 30);
    ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, 30);
    ctx.lineTo(w, 30);
    ctx.stroke();

    const activeTurnSignal: TurnSignalState =
      renderCtx.turnSignalState !== "off" ? renderCtx.turnSignalState : (state.turnSignal ?? "off");
    const hasExplicitTurnSignal = activeTurnSignal !== "off";
    const fallbackBlinkOn = Math.floor(performance.now() / 340) % 2 === 0;
    const isTurningLeft = hasExplicitTurnSignal
      ? (activeTurnSignal === "left" || activeTurnSignal === "hazard") &&
        renderCtx.turnSignalBlinkOn
      : state.steeringAngle < -0.14 && fallbackBlinkOn;
    const isTurningRight = hasExplicitTurnSignal
      ? (activeTurnSignal === "right" || activeTurnSignal === "hazard") &&
        renderCtx.turnSignalBlinkOn
      : state.steeringAngle > 0.14 && fallbackBlinkOn;

    ctx.font = "bold 16px sans-serif";
    ctx.fillStyle = isTurningLeft ? "#22c55e" : "#1e293b";
    ctx.fillText("◀", 240, 21);
    ctx.fillStyle = isTurningRight ? "#22c55e" : "#1e293b";
    ctx.fillText("▶", 512, 21);

    ctx.font = "bold 12px monospace";
    ctx.fillStyle = "#22c55e";
    ctx.fillText("READY", 32, 20);

    ctx.fillStyle = renderCtx.headlightsEnabled ? "#38bdf8" : "#475569";
    ctx.fillText(renderCtx.headlightsEnabled ? "💡 AUTO-BEAM" : "💡 OFF", 92, 20);

    const isWiperActive = renderCtx.wiperMode !== "off" || rainIntensity > 0.3;
    ctx.fillStyle = isWiperActive ? "#38bdf8" : "#475569";
    ctx.fillText(`WIPER:${renderCtx.wiperMode.toUpperCase()}`, 645, 20);

    ctx.fillStyle = "#e2e8f0";
    ctx.font = "bold 13px monospace";
    ctx.textAlign = "center";
    const tempText = rainIntensity > 0.2 ? "16.5℃" : "19.5℃";
    ctx.fillText(`${renderCtx.clockText}   OUTSIDE ${tempText}`, w * 0.5, 20);

    // 3. 左右2連リングゲージの目盛り・アーク描画
    const startDeg = 135;
    const sweepDeg = 270;
    const startRad = (startDeg * Math.PI) / 180;
    const endRad = ((startDeg + sweepDeg) * Math.PI) / 180;
    const gaugeCy = 128;
    const gaugeR = 88;

    // 3.1 左側キャンバス (cx = 196): タコメーター / ハイブリッドシステムインジケーター (0〜7 x1000 rpm)
    const tachCx = 196;
    const rpmRatio = THREE.MathUtils.clamp(rpm / 7000, 0, 1);
    const tachCurrentRad = startRad + rpmRatio * (endRad - startRad);

    ctx.beginPath();
    ctx.arc(tachCx, gaugeCy, gaugeR, startRad, endRad, false);
    ctx.strokeStyle = "rgba(30, 41, 59, 0.9)";
    ctx.lineWidth = 12;
    ctx.stroke();

    const isRedZone = rpm >= 5800;
    ctx.beginPath();
    ctx.arc(tachCx, gaugeCy, gaugeR, startRad, tachCurrentRad, false);
    ctx.strokeStyle = isRedZone ? "#f43f5e" : "#38bdf8";
    ctx.lineWidth = 10;
    ctx.stroke();

    const redZoneStartRad = startRad + (6 / 7) * (endRad - startRad);
    ctx.beginPath();
    ctx.arc(tachCx, gaugeCy, gaugeR, redZoneStartRad, endRad, false);
    ctx.strokeStyle = "rgba(244, 63, 94, 0.75)";
    ctx.lineWidth = 6;
    ctx.stroke();

    for (let i = 0; i <= 14; i++) {
      const frac = i / 14;
      const ang = startRad + frac * (endRad - startRad);
      const isMajor = i % 2 === 0;
      const rInner = isMajor ? gaugeR - 16 : gaugeR - 10;
      const rOuter = gaugeR - 2;
      ctx.beginPath();
      ctx.moveTo(tachCx + Math.cos(ang) * rInner, gaugeCy + Math.sin(ang) * rInner);
      ctx.lineTo(tachCx + Math.cos(ang) * rOuter, gaugeCy + Math.sin(ang) * rOuter);
      ctx.strokeStyle = i >= 12 ? "#f43f5e" : "#cbd5e1";
      ctx.lineWidth = isMajor ? 2.5 : 1.2;
      ctx.stroke();

      if (isMajor) {
        const num = i / 2;
        const rText = gaugeR - 28;
        ctx.fillStyle = num >= 6 ? "#fb7185" : "#e2e8f0";
        ctx.font = "bold 14px monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`${num}`, tachCx + Math.cos(ang) * rText, gaugeCy + Math.sin(ang) * rText);
      }
    }

    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 11px sans-serif";
    ctx.fillText("HYBRID / RPM", tachCx, gaugeCy + 34);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 16px monospace";
    ctx.fillText(`${Math.round(rpm / 50) * 50} rpm`, tachCx, gaugeCy + 52);
    ctx.fillStyle = this.smoothedPowerRatio < -0.05 ? "#34d399" : "#38bdf8";
    ctx.font = "bold 11px sans-serif";
    const hsdLabel =
      this.smoothedPowerRatio < -0.05 ? "CHG (REGEN)" : rpm > 3200 ? "PWR BOOST" : "ECO DRIVE";
    ctx.fillText(hsdLabel, tachCx, gaugeCy + 70);

    // 3.2 右側キャンバス (cx = 572): スピードメーター (0〜180 km/h)
    const speedCx = 572;
    const speedRatio = THREE.MathUtils.clamp(speedKmh / 180, 0, 1);
    const speedCurrentRad = startRad + speedRatio * (endRad - startRad);

    ctx.beginPath();
    ctx.arc(speedCx, gaugeCy, gaugeR, startRad, endRad, false);
    ctx.strokeStyle = "rgba(30, 41, 59, 0.9)";
    ctx.lineWidth = 12;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(speedCx, gaugeCy, gaugeR, startRad, speedCurrentRad, false);
    ctx.strokeStyle = speedKmh > 100 ? "#f59e0b" : "#0ea5e9";
    ctx.lineWidth = 10;
    ctx.stroke();

    for (let spd = 0; spd <= 180; spd += 10) {
      const frac = spd / 180;
      const ang = startRad + frac * (endRad - startRad);
      const isMajor = spd % 20 === 0;
      const rInner = isMajor ? gaugeR - 16 : gaugeR - 10;
      const rOuter = gaugeR - 2;
      ctx.beginPath();
      ctx.moveTo(speedCx + Math.cos(ang) * rInner, gaugeCy + Math.sin(ang) * rInner);
      ctx.lineTo(speedCx + Math.cos(ang) * rOuter, gaugeCy + Math.sin(ang) * rOuter);
      ctx.strokeStyle = spd >= 120 ? "#fbbf24" : "#cbd5e1";
      ctx.lineWidth = isMajor ? 2.5 : 1.2;
      ctx.stroke();

      if (isMajor) {
        const rText = gaugeR - 30;
        ctx.fillStyle = spd >= 120 ? "#fde047" : "#e2e8f0";
        ctx.font = "bold 12px monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`${spd}`, speedCx + Math.cos(ang) * rText, gaugeCy + Math.sin(ang) * rText);
      }
    }

    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 11px sans-serif";
    ctx.fillText("SPEEDOMETER", speedCx, gaugeCy + 34);
    ctx.fillStyle = "#94a3b8";
    ctx.font = "bold 12px monospace";
    ctx.fillText("km/h", speedCx, gaugeCy + 52);

    // 4. 中央マルチインフォメーションディスプレイ (MID: x = 304..464)
    const midCx = w * 0.5;
    ctx.textBaseline = "alphabetic";

    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 54px monospace";
    ctx.textAlign = "center";
    ctx.fillText(`${Math.round(speedKmh)}`, midCx, 94);
    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 14px sans-serif";
    ctx.fillText("km/h", midCx, 114);

    const gearRaw = state.gear || "D 1";
    const isReverse = gearRaw.startsWith("R");
    const activeShift = isReverse ? "R" : "D";
    const shiftPositions = ["P", "R", "N", "D"];
    const shiftStartX = midCx - 54;
    for (let i = 0; i < shiftPositions.length; i++) {
      const sp = shiftPositions[i];
      const sx = shiftStartX + i * 36;
      const isSelected = sp === activeShift;
      if (isSelected) {
        ctx.fillStyle = isReverse ? "#ef4444" : "#0284c7";
        ctx.fillRect(sx - 13, 124, 26, 24);
      }
      ctx.fillStyle = isSelected ? "#ffffff" : "#64748b";
      ctx.font = isSelected ? "bold 17px monospace" : "bold 14px monospace";
      ctx.fillText(sp, sx, 142);
    }
    ctx.fillStyle = "#fde047";
    ctx.font = "bold 13px monospace";
    ctx.fillText(`[${gearRaw}]`, midCx, 164);

    // ステアリング舵角＆Gセンサーボールインジケーター
    const gBoxY = 182;
    ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(midCx, gBoxY, 15, 0, Math.PI * 2);
    ctx.stroke();

    const gDotX =
      state.lateralG !== undefined
        ? midCx + THREE.MathUtils.clamp(state.lateralG * 13, -12, 12)
        : midCx - THREE.MathUtils.clamp(state.steeringAngle * 24, -12, 12);
    const gDotY =
      state.longitudinalG !== undefined
        ? gBoxY + THREE.MathUtils.clamp(state.longitudinalG * 13, -12, 12)
        : gBoxY + THREE.MathUtils.clamp(state.pitchAngle * 80, -12, 12);
    ctx.beginPath();
    ctx.arc(gDotX, gDotY, 5, 0, Math.PI * 2);
    ctx.fillStyle = "#38bdf8";
    ctx.fill();

    // 5. 下部オドメーター (ODO) & トリップメーター (TRIP A) & 路面状態バー
    ctx.fillStyle = "rgba(15, 23, 42, 0.92)";
    ctx.fillRect(0, h - 46, w, 46);
    ctx.strokeStyle = "rgba(56, 189, 248, 0.4)";
    ctx.beginPath();
    ctx.moveTo(0, h - 46);
    ctx.lineTo(w, h - 46);
    ctx.stroke();

    const totalOdo = Math.floor(this.odometerBaseKm + this.tripDistanceKm);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 13px monospace";
    ctx.textAlign = "left";
    ctx.fillText(`ODO  ${totalOdo.toLocaleString()} km`, 214, h - 24);

    ctx.textAlign = "center";
    ctx.fillStyle = rainIntensity > 0.2 ? "#38bdf8" : "#34d399";
    ctx.fillText(rainIntensity > 0.2 ? "SURFACE: WET" : "SURFACE: DRY", midCx, h - 24);

    ctx.textAlign = "right";
    ctx.fillStyle = "#f8fafc";
    ctx.fillText(`TRIP A  ${this.tripDistanceKm.toFixed(1)} km`, w - 214, h - 24);

    tex.needsUpdate = true;
  }

  public update(
    dt: number,
    state: VehicleState,
    renderCtx: InstrumentClusterRenderContext,
    actuators: InstrumentClusterActuators,
  ): void {
    const safeDt = Math.max(0, Math.min(dt, 0.25));
    const rawSpeedKmh = Math.max(0, state.speedKmh);

    this.tripDistanceKm += (rawSpeedKmh * safeDt) / 3600;

    // 30/60/120fps で一貫した追従時定数を保つ指数減衰補間
    const lerpFactor = 1 - Math.exp(-16.0 * safeDt);
    const accelKmhPerSec = safeDt > 1e-4 ? (rawSpeedKmh - this.smoothedSpeedKmh) / safeDt : 0;
    this.smoothedSpeedKmh = THREE.MathUtils.lerp(this.smoothedSpeedKmh, rawSpeedKmh, lerpFactor);

    const baseRpm =
      state.engineRpm && state.engineRpm > 0
        ? state.engineRpm
        : 780 + (rawSpeedKmh % 42) * 85 + Math.min(2200, rawSpeedKmh * 22);
    const targetRpm = THREE.MathUtils.clamp(
      baseRpm + Math.max(-400, Math.min(1200, accelKmhPerSec * 45)),
      750,
      6800,
    );
    this.smoothedRpm = THREE.MathUtils.lerp(this.smoothedRpm, targetRpm, lerpFactor);
    this.smoothedPowerRatio = THREE.MathUtils.clamp(accelKmhPerSec / 25, -1, 1);

    const zeroAngleRad = -(3 * Math.PI) / 4;
    const fullSweepRad = (3 * Math.PI) / 2;
    const speedRatio = THREE.MathUtils.clamp(this.smoothedSpeedKmh / 180, 0, 1);
    const rpmRatio = THREE.MathUtils.clamp(this.smoothedRpm / 7000, 0, 1);

    if (actuators.speedNeedleGroup) {
      actuators.speedNeedleGroup.rotation.z = zeroAngleRad + speedRatio * fullSweepRad;
    }
    if (actuators.tachNeedleGroup) {
      actuators.tachNeedleGroup.rotation.z = zeroAngleRad + rpmRatio * fullSweepRad;
    }

    if (actuators.electroShifterGroup) {
      const isReverseGear = (state.gear || "").startsWith("R");
      const targetShiftTilt = isReverseGear ? -0.14 : rawSpeedKmh > 0.2 ? 0.12 : 0.04;
      actuators.electroShifterGroup.rotation.x = THREE.MathUtils.lerp(
        actuators.electroShifterGroup.rotation.x,
        targetShiftTilt,
        lerpFactor,
      );
    }

    // CanvasTexture の定期再描画（約20fps = 0.05秒間隔）
    this.updateElapsed += safeDt;
    const shouldRefreshCluster = this.updateElapsed >= 0.05;
    if (shouldRefreshCluster) {
      this.updateElapsed = 0;
      this.render(state, renderCtx);
    }
  }

  public dispose(): void {
    if (this.texture !== null) {
      this.texture.dispose();
      this.texture = null;
    }
    this.canvas = null;
    this.context = null;
  }
}
