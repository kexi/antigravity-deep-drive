import RAPIER from "@dimforge/rapier3d-compat";

/** 物理シミュレーションの基準固定タイムステップ [s] (60Hz) */
export const FIXED_PHYSICS_DT = 1 / 60;
/** 1フレームで許容する最大経過時間 [s]（タブ復帰スパイクによるスパイラル・オブ・デス防止） */
export const MAX_PHYSICS_FRAME_DT = 0.1;
/** 1フレームで実行する最大固定サブステップ数 */
export const MAX_PHYSICS_SUBSTEPS = 4;

/**
 * Rapier 3D 物理ワールド管理
 */
export class PhysicsWorld {
  private static instance: PhysicsWorld | null = null;
  public world!: RAPIER.World;
  public rapier!: typeof RAPIER;
  private initialized = false;
  private accumulator = 0;

  public static async getInstance(): Promise<PhysicsWorld> {
    const hasExistingInstance = PhysicsWorld.instance !== null;
    if (hasExistingInstance) {
      return PhysicsWorld.instance!;
    }
    const inst = new PhysicsWorld();
    await inst.init();
    PhysicsWorld.instance = inst;
    return inst;
  }

  private async init(): Promise<void> {
    await RAPIER.init();
    this.rapier = RAPIER;
    const gravity = new RAPIER.Vector3(0.0, -9.81, 0.0);
    this.world = new RAPIER.World(gravity);
    this.world.timestep = FIXED_PHYSICS_DT;
    this.initialized = true;
  }

  public step(deltaTime: number): void {
    const isReady = this.initialized && this.world !== undefined;
    if (!isReady) {
      return;
    }
    const isFinitePositive = Number.isFinite(deltaTime) && deltaTime > 0;
    if (!isFinitePositive) {
      return;
    }
    // 安定した物理更新のためdtをクランプ
    const clampedTimeStep = Math.min(deltaTime, 0.033);
    this.world.timestep = clampedTimeStep;
    this.world.step();
  }

  /**
   * 固定タイムステップ (FIXED_PHYSICS_DT = 1/60s) の Accumulator で物理ワールドを進める。
   * Why not 可変 deltaTime を直接 timestep に設定しないか:
   * 30/60/120fps でソルバ反復やサスペンション減衰・ブレーキインパルスが変動するのを防ぐため。
   */
  public stepFixed(
    deltaTime: number,
    onBeforeSubStep?: (fixedDt: number, substepIndex: number, totalSubsteps: number) => void,
    onAfterSubStep?: (fixedDt: number, substepIndex: number, totalSubsteps: number) => void,
  ): number {
    const isReady = this.initialized && this.world !== undefined;
    if (!isReady) {
      return 0;
    }
    const isFinitePositive = Number.isFinite(deltaTime) && deltaTime > 0;
    if (!isFinitePositive) {
      return 0;
    }

    const clampedDt = Math.min(deltaTime, MAX_PHYSICS_FRAME_DT);
    this.accumulator += clampedDt;

    const totalSubsteps = Math.max(
      1,
      Math.min(MAX_PHYSICS_SUBSTEPS, Math.floor(this.accumulator / FIXED_PHYSICS_DT)),
    );
    let executedSteps = 0;
    this.world.timestep = FIXED_PHYSICS_DT;
    while (this.accumulator >= FIXED_PHYSICS_DT && executedSteps < MAX_PHYSICS_SUBSTEPS) {
      if (onBeforeSubStep !== undefined) {
        onBeforeSubStep(FIXED_PHYSICS_DT, executedSteps, totalSubsteps);
      }
      this.world.step();
      if (onAfterSubStep !== undefined) {
        onAfterSubStep(FIXED_PHYSICS_DT, executedSteps, totalSubsteps);
      }
      this.accumulator -= FIXED_PHYSICS_DT;
      executedSteps += 1;
    }

    const hasExcessRemainder = this.accumulator >= FIXED_PHYSICS_DT;
    if (hasExcessRemainder) {
      this.accumulator = this.accumulator % FIXED_PHYSICS_DT;
    }

    return executedSteps;
  }

  public resetAccumulator(): void {
    this.accumulator = 0;
  }
}
