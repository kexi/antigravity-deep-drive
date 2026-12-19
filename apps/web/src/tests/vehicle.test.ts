import { describe, it, expect, beforeAll } from "vitest";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { CROWN_SEDAN_PHYSICS_SPEC, VehiclePhysics } from "../physics/vehicle";
import { CarModel } from "../vehicle/carModel";
import mainSourceRaw from "../main.ts?raw";
import inputManagerSourceRaw from "../core/inputManager.ts?raw";
import type { WeatherType, WiperMode } from "../types";
import { createSharedCityMap, useSilentTestLogger, type SharedCityMapContext } from "./testHelpers";

describe("車両およびゲームシステムの仕様検証", () => {
  useSilentTestLogger();

  let sharedCityMapCtx: SharedCityMapContext | null = null;
  async function getSharedCityMap(): Promise<SharedCityMapContext> {
    const hasShared = sharedCityMapCtx !== null;
    if (hasShared) {
      return sharedCityMapCtx!;
    }
    sharedCityMapCtx = await createSharedCityMap({ deferGlbLoads: true });
    return sharedCityMapCtx;
  }

  beforeAll(async () => {
    await getSharedCityMap();
  }, 45_000);
  it("Rapier DynamicRayCastVehicleController による4輪レイキャストサスペンション接地・加速・操舵・制動が動作することを保証する", async () => {
    await RAPIER.init();
    const world = new RAPIER.World(new RAPIER.Vector3(0.0, -9.81, 0.0));

    // 地面コライダーを作成
    const groundDesc = RAPIER.ColliderDesc.cuboid(200, 0.5, 200)
      .setTranslation(0, -0.5, 0)
      .setFriction(0.95);
    world.createCollider(groundDesc);

    const vehicle = new VehiclePhysics(world, RAPIER, new THREE.Vector3(0, 0.85, 0));

    // 1. 4輪が vehicleController に登録されていることを保証
    expect(vehicle.vehicleController.numWheels()).toBe(4);

    // 2. サスペンション接地安定化ステップ
    for (let i = 0; i < 45; i++) {
      vehicle.update(1 / 60, { throttle: 0, brake: 0, steer: 0, handbrake: false });
      world.timestep = 1 / 60;
      world.step();
    }

    const settledState = vehicle.getState();
    expect(settledState.wheels).toHaveLength(4);
    const allWheelsTouching = settledState.wheels.every((w) => w.inContact);
    expect(allWheelsTouching).toBe(true);

    // 3. アクセル入力で前進(+Z方向)に加速し、速度・エンジンRPMが上昇することを保証
    const initialZ = settledState.position.z;
    for (let i = 0; i < 60; i++) {
      vehicle.update(1 / 60, { throttle: 1.0, brake: 0, steer: 0, handbrake: false });
      world.timestep = 1 / 60;
      world.step();
    }

    const drivingState = vehicle.getState();
    expect(drivingState.position.z).toBeGreaterThan(initialZ + 1.0);
    expect(drivingState.speedKmh).toBeGreaterThan(10.0);
    expect(drivingState.engineRpm).toBeGreaterThan(1200);

    // 4. ステアリング入力（右旋回 steer=1.0）で車体方位角が変化することを保証
    const headingBeforeTurn = drivingState.headingAngle;
    for (let i = 0; i < 35; i++) {
      vehicle.update(1 / 60, { throttle: 0.7, brake: 0, steer: 1.0, handbrake: false });
      world.timestep = 1 / 60;
      world.step();
    }
    const turningState = vehicle.getState();
    expect(turningState.steeringAngle).toBeGreaterThan(0.05);
    expect(Math.abs(turningState.headingAngle - headingBeforeTurn)).toBeGreaterThan(0.02);

    // 5. フルブレーキ入力で減速することを保証
    const speedBeforeBrake = turningState.speedKmh;
    for (let i = 0; i < 45; i++) {
      vehicle.update(1 / 60, { throttle: 0, brake: 1.0, steer: 0, handbrake: true });
      world.timestep = 1 / 60;
      world.step();
    }
    const brakedState = vehicle.getState();
    expect(brakedState.speedKmh).toBeLessThan(speedBeforeBrake);
  });

  it("時速に応じた適正なギア段数を算出できることを保証する", () => {
    // 速度域ごとのギア選定ロジックをテスト
    const determineGear = (speedKmh: number, isReverse: boolean): string => {
      const isBackingUp = isReverse;
      if (isBackingUp) {
        return "R";
      }
      const isFirstGearRange = speedKmh < 30;
      if (isFirstGearRange) {
        return "D 1";
      }
      const isSecondGearRange = speedKmh < 60;
      if (isSecondGearRange) {
        return "D 2";
      }
      const isThirdGearRange = speedKmh < 95;
      if (isThirdGearRange) {
        return "D 3";
      }
      return "D 4";
    };

    expect(determineGear(0, true)).toBe("R");
    expect(determineGear(15, false)).toBe("D 1");
    expect(determineGear(45, false)).toBe("D 2");
    expect(determineGear(80, false)).toBe("D 3");
    expect(determineGear(120, false)).toBe("D 4");
  });

  it("天候に応じた適切な雨量と路面濡れ度の目標値を保証する", () => {
    const getTargetWeatherParams = (weather: WeatherType) => {
      const isRain = weather === "rain";
      return {
        rainIntensity: isRain ? 1.0 : 0.0,
        wetness: isRain ? 1.0 : 0.0,
      };
    };

    expect(getTargetWeatherParams("clear")).toEqual({ rainIntensity: 0.0, wetness: 0.0 });
    expect(getTargetWeatherParams("sunset")).toEqual({ rainIntensity: 0.0, wetness: 0.0 });
    expect(getTargetWeatherParams("rain")).toEqual({ rainIntensity: 1.0, wetness: 1.0 });
    expect(getTargetWeatherParams("night")).toEqual({ rainIntensity: 0.0, wetness: 0.0 });
  });

  it("ワイパーの動作速度倍率がモードに応じて適切に設定されることを保証する", () => {
    const getWiperSpeedMultiplier = (mode: WiperMode): number => {
      const isOffMode = mode === "off";
      if (isOffMode) {
        return 0.0;
      }
      const isSlowMode = mode === "slow";
      if (isSlowMode) {
        return 3.5;
      }
      return 6.5;
    };

    expect(getWiperSpeedMultiplier("off")).toBe(0.0);
    expect(getWiperSpeedMultiplier("slow")).toBe(3.5);
    expect(getWiperSpeedMultiplier("fast")).toBe(6.5);
  });

  it("車内のルームミラー（バックミラー）と左右のドアミラー（サイドミラー）が実寸JDM右ハンドル配置で構築され、後方鏡面反射シェーダーを備えることを保証する", () => {
    const car = new CarModel();

    // 1. 車内ルームミラー（トヨタ クラウン セダン実車通り車体中央 x=0.00m・フロントガラス上端傾斜面 y=1.258m, z=0.74m）と右ハンドル運転席向きヨー角 (22°) の検証
    expect(car.rearviewMirrorGroup).toBeDefined();
    expect(car.rearviewMirrorGroup.position.x).toBeCloseTo(0.0, 3);
    expect(car.rearviewMirrorGroup.position.y).toBeCloseTo(1.258, 3);
    expect(car.rearviewMirrorGroup.position.z).toBeCloseTo(0.74, 3);
    expect(car.rearviewMirrorGroup.rotation.y).toBeCloseTo(THREE.MathUtils.degToRad(22.0), 3);

    // 1b. ルームミラーが宙に浮かないよう、上部ルーフヘッダー／Toyota Safety Sense 3.0 カメラポッドへ隙間なく接続するステーが構築されていることを保証する
    const stayMesh = car.rearviewMirrorGroup.getObjectByName("RearviewMirrorStay");
    expect(stayMesh).toBeDefined();

    // 2. 左右ドアミラー（右 x=-0.918m, z=1.005m, yaw=-22° / 左 x=+0.918m, z=0.880m, yaw=+27°）のRHD視界確保配置とドアマウントステー結合の検証
    expect(car.sideMirrorRightGroup.position.x).toBeCloseTo(-0.918, 3);
    expect(car.sideMirrorLeftGroup.position.x).toBeCloseTo(0.918, 3);
    expect(car.sideMirrorRightGroup.position.y).toBeCloseTo(0.962, 3);
    expect(car.sideMirrorLeftGroup.position.y).toBeCloseTo(0.962, 3);
    expect(car.sideMirrorRightGroup.position.z).toBeCloseTo(1.005, 3);
    expect(car.sideMirrorLeftGroup.position.z).toBeCloseTo(0.88, 3);
    expect(car.sideMirrorRightGroup.rotation.y).toBeCloseTo(THREE.MathUtils.degToRad(-22.0), 3);
    expect(car.sideMirrorLeftGroup.rotation.y).toBeCloseTo(THREE.MathUtils.degToRad(27.0), 3);
    expect(car.sideMirrorRightGroup.getObjectByName("SideMirrorStalk_R")).toBeDefined();
    expect(car.sideMirrorLeftGroup.getObjectByName("SideMirrorStalk_L")).toBeDefined();

    // 2b. ステアリングコラム（SteeringColumnAssembly）がステアリングホイール（-0.38, 0.888, 0.440, 20°チルト）と同軸（0.0mm偏心）でダッシュボードまで接続されていることを保証する
    const columnAssembly = car.group.getObjectByName("SteeringColumnAssembly");
    expect(columnAssembly).toBeDefined();
    expect(columnAssembly!.position.x).toBeCloseTo(-0.38, 3);
    expect(columnAssembly!.position.y).toBeCloseTo(0.869, 3);
    expect(columnAssembly!.position.z).toBeCloseTo(0.492, 3);
    expect(columnAssembly!.rotation.x).toBeCloseTo(0.35, 3);

    // 3. 後方レンダーターゲット・リアカメラ・3系統ミラーシェーダーマテリアルのユニフォーム検証
    expect(car.rearRenderTarget.width).toBe(512);
    expect(car.rearRenderTarget.height).toBe(256);
    expect(car.rearCamera.fov).toBeGreaterThanOrEqual(70);
    expect(car.rearviewMirrorMaterial.uniforms.tMirror.value).toBe(car.rearRenderTarget.texture);
    expect(car.sideMirrorRightMaterial.uniforms.tMirror.value).toBe(car.rearRenderTarget.texture);
    expect(car.sideMirrorLeftMaterial.uniforms.tMirror.value).toBe(car.rearRenderTarget.texture);
  });

  it("追従視点（chase）への切替初回フレームでカメラ位置が原点(0,0,0)地下から補間されず即座に車両後方へスナップすることを保証する", async () => {
    const { CameraController } = await import("../core/cameraController");
    const cam = new CameraController(16 / 9);
    cam.setMode("chase");

    const carGroup = new THREE.Group();
    carGroup.position.set(3.5, 0.8, 34.0);
    cam.update(
      1 / 60,
      {
        position: { x: 3.5, y: 0.8, z: 34.0 },
        quaternion: { x: 0, y: 0, z: 0, w: 1 },
        velocity: { x: 0, y: 0, z: 0 },
        speedKmh: 0,
        steeringAngle: 0,
        engineRpm: 800,
        gear: "D 1",
        headingAngle: 0,
        pitchAngle: 0,
        rollAngle: 0,
        wheels: [],
      },
      carGroup,
    );

    expect(cam.camera.position.x).toBeCloseTo(3.5, 2);
    expect(cam.camera.position.y).toBeCloseTo(3.4, 2);
    expect(cam.camera.position.z).toBeCloseTo(27.5, 2);
  });

  it("右旋回（steeringAngle > 0）でステアリングホイール上部が右側（-X方向＝ドライバー視点で時計回り）へ、左旋回（steeringAngle < 0）で左側（+X方向＝反時計回り）へ回転することを保証する", () => {
    const car = new CarModel();
    const baseState = {
      position: { x: 0, y: 0, z: 0 },
      quaternion: { x: 0, y: 0, z: 0, w: 1 },
      velocity: { x: 0, y: 0, z: 0 },
      speedKmh: 40,
      steeringAngle: 0,
      engineRpm: 1800,
      gear: "D 2",
      headingAngle: 0,
      pitchAngle: 0,
      rollAngle: 0,
      wheels: [],
    };

    // 1. 右旋回 (D / ArrowRight -> steeringAngle = +0.35 rad)
    car.update(1 / 60, { ...baseState, steeringAngle: 0.35 }, 0);
    car.steeringWheel.updateMatrixWorld(true);
    const topPointRightTurn = new THREE.Vector3(0, 0.164, 0).applyMatrix4(
      car.steeringWheel.matrixWorld,
    );
    // ドライバー視点（+Z向き）で右側は -X なので、中心 x = -0.38m よりさらに右側 (< -0.38m) へ移動すること
    expect(car.steeringWheel.rotation.z).toBeGreaterThan(0);
    expect(topPointRightTurn.x).toBeLessThan(-0.38 - 0.08);

    // 2. 左旋回 (A / ArrowLeft -> steeringAngle = -0.35 rad)
    car.update(1 / 60, { ...baseState, steeringAngle: -0.35 }, 0);
    car.steeringWheel.updateMatrixWorld(true);
    const topPointLeftTurn = new THREE.Vector3(0, 0.164, 0).applyMatrix4(
      car.steeringWheel.matrixWorld,
    );
    // ドライバー視点（+Z向き）で左側は +X なので、中心 x = -0.38m より左側 (> -0.38m) へ移動すること
    expect(car.steeringWheel.rotation.z).toBeLessThan(0);
    expect(topPointLeftTurn.x).toBeGreaterThan(-0.38 + 0.08);
  });

  it("車両が立体障害物（ボラード・ガードレール・街路樹・標識柱・石垣・ビル壁面）に衝突した際、すり抜けず・空中に跳ね上がらずに手前で阻止されることを保証する", async () => {
    await RAPIER.init();
    const world = new RAPIER.World(new RAPIER.Vector3(0.0, -9.81, 0.0));

    // 平坦な路面コライダー
    const groundDesc = RAPIER.ColliderDesc.cuboid(200, 0.5, 200)
      .setTranslation(0, -0.5, 0)
      .setFriction(0.95);
    world.createCollider(groundDesc);

    // 車両前方 z = 8.0m に障害物群（御影石ボラード・街路樹・ビル壁面を模した固定コライダー）を配置
    const obstacleBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, 8),
    );
    const bollardCollider = world.createCollider(
      RAPIER.ColliderDesc.cylinder(0.45, 0.22)
        .setTranslation(0, 0.45, 0)
        .setFriction(0.8)
        .setRestitution(0.15),
      obstacleBody,
    );
    const wallCollider = world.createCollider(
      RAPIER.ColliderDesc.cuboid(4.0, 2.0, 0.4)
        .setTranslation(0, 2.0, 0.5)
        .setFriction(0.8)
        .setRestitution(0.1),
      obstacleBody,
    );

    const vehicle = new VehiclePhysics(world, RAPIER, new THREE.Vector3(0, 0.85, 0));
    vehicle.setObstacleColliderHandles([bollardCollider.handle, wallCollider.handle]);

    // フルスロットルで前進して障害物に突入させる
    let maxHeightReached = 0;
    for (let i = 0; i < 150; i++) {
      vehicle.update(1 / 60, { throttle: 1.0, brake: 0, steer: 0, handbrake: false });
      world.timestep = 1 / 60;
      world.step();
      const currentState = vehicle.getState();
      const isHigherPosition = currentState.position.y > maxHeightReached;
      if (isHigherPosition) {
        maxHeightReached = currentState.position.y;
      }
    }

    const postCollisionState = vehicle.getState();
    // 1. 障害物（z = 8.0m, 車体前端 halfLength = 2.26m）をすり抜けず手前（z < 6.2m）で確実に阻止されること
    expect(postCollisionState.position.z).toBeLessThan(6.2);
    // 2. 4輪レイキャストが障害物を地面と誤認して車体を空中に跳ね上げないこと
    expect(maxHeightReached).toBeLessThan(1.4);
    // 3. 衝突阻止状態では前進速度がほぼゼロに抑えられていること
    expect(postCollisionState.speedKmh).toBeLessThan(5.0);
  });

  it("都市マップ（TokyoStationMap）構築時に建築物・石垣・街路樹・街灯・ボラード・ガードレール・信号機・標識の物理コライダーが生成されることを保証する", async () => {
    const { world, scene, cityMap } = await getSharedCityMap();

    expect(cityMap.roadMaterials.length).toBeGreaterThan(0);
    // 建築物・石垣・街路樹・街灯・ボラード・ガードレール・信号機・標識など数百個の立体障害物コライダーが登録されていること
    expect(cityMap.obstacleColliderHandles.length).toBeGreaterThan(400);
    expect(world.colliders.len()).toBeGreaterThan(cityMap.obstacleColliderHandles.length);

    // 渋谷ストリーム フォールバックの正面バッジが明治通り側（1:1実座標 worldX ≈ -735.7）を向いていることを保証する
    scene.updateMatrixWorld(true);
    const fallbackBadge = scene.getObjectByName("FallbackStreamBadgeBack");
    expect(fallbackBadge).toBeDefined();
    const badgeWorldPos = new THREE.Vector3();
    fallbackBadge!.getWorldPosition(badgeWorldPos);
    expect(badgeWorldPos.x).toBeCloseTo(-735.7, 1);

    // shibuya_stream.glb のマテリアルが適切な 3D テクスチャモードと発光属性にルーティングされ、
    // 共有マテリアル (StreamDarkVoidSteel) が発光色に誤上書きされないことを保証する
    const darkSteelMat = new THREE.MeshStandardMaterial({
      name: "StreamDarkVoidSteel",
      color: 0x171c24,
    });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(darkSteelMat, "ShibuyaStream_MidVoid_0");
    expect(darkSteelMat.userData?.arch3DMode).toBe("cast_iron");
    expect(darkSteelMat.emissiveIntensity).toBe(1);

    const yellowAccentMat = new THREE.MeshStandardMaterial({
      name: "StreamYellowAccent",
      color: 0xd6e614,
    });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(yellowAccentMat, "ShibuyaStream_Podium_2");
    expect(yellowAccentMat.emissive.getHex()).toBe(0xd6e614);
    expect(yellowAccentMat.emissiveIntensity).toBeCloseTo(0.08, 2);

    const verticalGreenMat = new THREE.MeshStandardMaterial({
      name: "StreamVerticalGreen",
      color: 0x2e5721,
    });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(verticalGreenMat, "ShibuyaStream_MidVoid_1");
    expect(verticalGreenMat.userData?.arch3DMode).toBe("white_granite");
    expect(verticalGreenMat.metalness).toBeCloseTo(0.02, 2);

    const warmGlowMat = new THREE.MeshStandardMaterial({
      name: "WarmPlazaGlow",
      color: 0xffe0ad,
    });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(warmGlowMat, "ShibuyaStream_Podium_1");
    expect(warmGlowMat.userData?.arch3DMode).toBe("curtain_glass");
    expect(warmGlowMat.emissiveIntensity).toBeCloseTo(0.04, 2);

    const beaconMat = new THREE.MeshStandardMaterial({
      name: "BeaconRed",
      color: 0xff1e14,
    });
    cityMap.applyShibuyaStreamGlbMaterial3DTexture(beaconMat, "ShibuyaStream_HighRise_1");
    expect(beaconMat.userData?.hasArch3DVolumeShader).toBeUndefined();
    expect(beaconMat.emissiveIntensity).toBeCloseTo(2.8, 2);

    // 夜間・夕暮れモード切替時にライムイエローアクセントおよびロビー窓の発光強度がブーストされることを保証する
    cityMap.setNightMode(true);
    expect(yellowAccentMat.emissiveIntensity).toBeCloseTo(0.95, 2);
    expect(warmGlowMat.emissiveIntensity).toBeCloseTo(0.58, 2);
    cityMap.setNightMode(false);
    expect(yellowAccentMat.emissiveIntensity).toBeCloseTo(0.08, 2);
    expect(warmGlowMat.emissiveIntensity).toBeCloseTo(0.04, 2);

    // 稲荷橋広場（ShibuyaInaribashiPlaza）が渋谷川開渠区間（z = -195..-55）を上から塞がず、
    // 渋谷川水面（13113-wtr-shibuya-river, y = 0.18）が地面（y = -0.01）および河床（ShibuyaRiverBed, y = 0.04）より上に配置されていることを保証する
    const groundMesh = scene.getObjectByName("CityWideGroundMesh") as THREE.Mesh;
    const inaribashiPlaza = scene.getObjectByName("ShibuyaInaribashiPlaza") as THREE.Mesh;
    const shibuyaRiverBed = scene.getObjectByName("ShibuyaRiverBed") as THREE.Mesh;
    const shibuyaRiverWater = scene.getObjectByName("13113-wtr-shibuya-river") as THREE.Mesh;
    expect(groundMesh).toBeDefined();
    expect(inaribashiPlaza).toBeDefined();
    expect(shibuyaRiverBed).toBeDefined();
    expect(shibuyaRiverWater).toBeDefined();

    const plazaBox = new THREE.Box3().setFromObject(inaribashiPlaza);
    const riverBox = new THREE.Box3().setFromObject(shibuyaRiverWater);
    expect(plazaBox.min.z).toBeCloseTo(485.7, 0);
    expect(plazaBox.max.z).toBeCloseTo(534.3, 0);
    expect(riverBox.min.z).toBeCloseTo(519.3, 0);
    expect(riverBox.max.z).toBeCloseTo(869.3, 0);
    // 稲荷橋広場に隣接する渋谷川開渠が南東 (+Z側) へ流下すること
    expect(riverBox.max.z).toBeGreaterThan(plazaBox.max.z);

    // 高さ順序: 地面 (-0.01) < 河床 (0.04) < 水面 (0.18) であること
    expect(groundMesh.position.y).toBeCloseTo(-0.01, 3);
    expect(shibuyaRiverBed.position.y).toBeCloseTo(0.04, 3);
    expect(shibuyaRiverWater.position.y).toBeCloseTo(0.18, 3);
    expect(shibuyaRiverBed.position.y).toBeGreaterThan(groundMesh.position.y);
    expect(shibuyaRiverWater.position.y).toBeGreaterThan(shibuyaRiverBed.position.y);
  });

  it("車内の12.3インチ運転席メータークラスター（スピードメーター指針・タコメーター指針・トリップ距離計）および電子シフトレバーが走行状態に応じてリアルタイムに動作することを保証する", () => {
    const car = new CarModel();

    // 1. メータークラスターが右ハンドル運転席正面（x = -0.38m, y = 0.948m, z = 0.625m）に配置されていること
    expect(car.instrumentClusterGroup).toBeDefined();
    expect(car.instrumentClusterGroup.position.x).toBeCloseTo(-0.38, 2);
    expect(car.instrumentClusterGroup.position.y).toBeCloseTo(0.948, 2);
    expect(car.instrumentClusterGroup.position.z).toBeCloseTo(0.625, 2);
    expect(car.speedNeedleGroup).toBeDefined();
    expect(car.tachNeedleGroup).toBeDefined();
    expect(car.electroShifterGroup).toBeDefined();

    // 停止時の初期角度を記録（ゼロ目盛り側: 運転席から見て左下 7時半方向 = -3π/4 rad ≈ -2.356 rad）
    const idleState = {
      position: { x: 0, y: 0, z: 0 },
      quaternion: { x: 0, y: 0, z: 0, w: 1 },
      velocity: { x: 0, y: 0, z: 0 },
      speedKmh: 0,
      steeringAngle: 0,
      engineRpm: 780,
      gear: "D 1",
      headingAngle: 0,
      pitchAngle: 0,
      rollAngle: 0,
      wheels: [],
    };
    car.update(1 / 60, idleState, 0);
    const initialSpeedNeedleAngle = car.speedNeedleGroup.rotation.z;
    const initialTachNeedleAngle = car.tachNeedleGroup.rotation.z;
    expect(initialSpeedNeedleAngle).toBeCloseTo(-(3 * Math.PI) / 4, 2);
    // 停止時（0 km/h）にスピード針の先端がメーター中心（x = -0.075, y = 0）より左側（+X方向）かつ下側（-Y方向）＝左下7時半を指していることを保証する
    const speedTipIdleLocal = new THREE.Vector3(0, 0.031, 0).applyEuler(
      car.speedNeedleGroup.rotation,
    );
    expect(speedTipIdleLocal.x).toBeGreaterThan(0.015); // +X = 運転席から見て左（0 km/h側）
    expect(speedTipIdleLocal.y).toBeLessThan(-0.015); // -Y = 下側
    expect(car.getTripDistanceKm()).toBe(0);

    // 2. 時速 90 km/h・4200 rpm で前進走行した際、スピード針・タコ針が時計回り（rotation.z 増加方向）へスイープし、トリップ距離が加算されること
    const cruisingState = {
      ...idleState,
      speedKmh: 90,
      engineRpm: 4200,
      gear: "D 3",
    };
    for (let i = 0; i < 60; i++) {
      car.update(0.1, cruisingState, 0);
    }

    // 90 km/h はフルスケール 180 km/h の半分（真上 12時方向 = 0.0 rad 付近）へ動くこと
    expect(car.speedNeedleGroup.rotation.z).toBeGreaterThan(initialSpeedNeedleAngle + 1.8);
    expect(car.speedNeedleGroup.rotation.z).toBeCloseTo(0.0, 1);

    // 4200 rpm はアイドリング時より大きく時計回りへ振れていること
    expect(car.tachNeedleGroup.rotation.z).toBeGreaterThan(initialTachNeedleAngle + 1.5);
    expect(car.getSmoothedRpm()).toBeGreaterThan(3800);

    // 180 km/h フルスケール時は右下 4時半方向（+3π/4 rad ≈ +2.356 rad）を指すこと
    const maxSpeedState = {
      ...idleState,
      speedKmh: 180,
      engineRpm: 6800,
      gear: "D 6",
    };
    for (let i = 0; i < 60; i++) {
      car.update(0.1, maxSpeedState, 0);
    }
    expect(car.speedNeedleGroup.rotation.z).toBeCloseTo((3 * Math.PI) / 4, 1);
    const speedTipMaxLocal = new THREE.Vector3(0, 0.031, 0).applyEuler(
      car.speedNeedleGroup.rotation,
    );
    expect(speedTipMaxLocal.x).toBeLessThan(-0.015); // -X = 運転席から見て右（180 km/h側）
    expect(speedTipMaxLocal.y).toBeLessThan(-0.015); // -Y = 下側

    // 90 km/h で 6.0 秒 (0.15 km) + 180 km/h で 6.0 秒 (0.30 km) = 0.45 km 積算されていること
    expect(car.getTripDistanceKm()).toBeCloseTo(0.45, 3);
    // Dレンジ走行中は電子シフトレバーが後方（+X回転）へチルトしていること
    expect(car.electroShifterGroup.rotation.x).toBeGreaterThan(0.08);

    // 3. リバース（R）ギア時は電子シフトレバーが前方（-X回転）へチルトすること
    const reverseState = {
      ...idleState,
      speedKmh: 15,
      engineRpm: 1600,
      gear: "R",
    };
    for (let i = 0; i < 30; i++) {
      car.update(0.05, reverseState, 0);
    }
    expect(car.electroShifterGroup.rotation.x).toBeLessThan(-0.08);
  });

  it("車内11インチJDMカーナビ画面が街区ビル→3パス道路階層合成（全外枠ケーシング→全路面塗り→車線・交差点）の順で描画し、dt=0.015s等の60Hzフレーム揺らぎでもフレーム落ちせず毎フレーム滑らかに更新されることを保証する", () => {
    const car = new CarModel();

    // カーナビ液晶画面マテリアルが toneMapped: false であり、背面ハウジングと十分なZクリアランスを持つこと
    let navScreenToneMapped: boolean | undefined;
    car.centerNavGroup.traverse((child) => {
      const mesh = child as THREE.Mesh;
      const isPlaneMesh =
        mesh.isMesh &&
        mesh.geometry?.type === "PlaneGeometry" &&
        mesh.material instanceof THREE.MeshBasicMaterial;
      if (isPlaneMesh) {
        navScreenToneMapped = (mesh.material as THREE.MeshBasicMaterial).toneMapped;
      }
    });
    expect(navScreenToneMapped).toBe(false);

    const drawEvents: Array<{ op: "stroke" | "fill"; style: string; lineCap: string }> = [];
    let quadraticCurveCount = 0;
    let transformArgs: number[] = [];

    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      font: "",
      textAlign: "left",
      setTransform: (...args: number[]) => {
        transformArgs = args;
      },
      fillRect: () => {},
      strokeRect: () => {},
      beginPath: () => {},
      closePath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      quadraticCurveTo: () => {
        quadraticCurveCount += 1;
      },
      arc: () => {},
      fill: function () {
        drawEvents.push({
          op: "fill",
          style: String(this.fillStyle),
          lineCap: String(this.lineCap),
        });
      },
      stroke: function () {
        drawEvents.push({
          op: "stroke",
          style: String(this.strokeStyle),
          lineCap: String(this.lineCap),
        });
      },
      fillText: () => {},
      save: () => {},
      restore: () => {},
      rect: () => {},
      clip: () => {},
      setLineDash: () => {},
    };

    const internalCar = car as unknown as {
      navCanvas: { width: number; height: number };
      navContext: typeof mockCtx;
      navTexture: { needsUpdate: boolean };
    };
    internalCar.navCanvas = { width: 1280, height: 720 };
    internalCar.navContext = mockCtx;
    internalCar.navTexture = { needsUpdate: false };

    const tokyoState = {
      position: { x: 0, y: 0.8, z: 85 },
      quaternion: { x: 0, y: 0, z: 0, w: 1 },
      velocity: { x: 0, y: 0, z: 12 },
      speedKmh: 45,
      steeringAngle: 0.08,
      engineRpm: 2100,
      gear: "D 3",
      headingAngle: 0.35,
      pitchAngle: 0,
      rollAngle: 0,
      wheels: [],
    };

    // 初回フレームでカーナビが描画されること
    car.update(0.015, tokyoState, 0);
    expect(internalCar.navTexture.needsUpdate).toBe(true);
    internalCar.navTexture.needsUpdate = false;
    drawEvents.length = 0;
    quadraticCurveCount = 0;

    // 0.10s スロットリング間隔未満（dt=0.015s）の連続フレームでは無駄な Canvas2D 再描画がスキップされること
    car.update(0.015, tokyoState, 0);
    expect(internalCar.navTexture.needsUpdate).toBe(false);

    // 0.10s 経過後にナビ画面が再描画され、街区ビル→外枠ケーシング→路面塗りの順で描画されること
    car.update(0.1, tokyoState, 0);
    expect(internalCar.navTexture.needsUpdate).toBe(true);
    expect(transformArgs[0]).toBeGreaterThan(0);
    expect(transformArgs[3]).toBeGreaterThan(0);
    expect(quadraticCurveCount).toBeGreaterThanOrEqual(5);

    // 1. 街区ビル群 (#475569 ルーフ枠) がすべて道路の外枠ケーシング (#1e293b) より前に描画され、3Dルーフ視差で道路を欠けさせないこと
    const buildingRoofIndices = drawEvents
      .map((e, idx) => (e.op === "stroke" && e.style === "#475569" ? idx : -1))
      .filter((idx) => idx >= 0);
    const casingIndices = drawEvents
      .map((e, idx) => (e.op === "stroke" && e.style === "#1e293b" ? idx : -1))
      .filter((idx) => idx >= 0);
    const fillColors = new Set(["#3f4f63", "#52637a", "#64748b"]);
    const fillIndices = drawEvents
      .map((e, idx) => (e.op === "stroke" && fillColors.has(e.style) ? idx : -1))
      .filter((idx) => idx >= 0);

    expect(buildingRoofIndices.length).toBeGreaterThanOrEqual(5);
    expect(casingIndices.length).toBeGreaterThanOrEqual(10);
    expect(fillIndices.length).toBeGreaterThanOrEqual(10);

    const lastBuildingIdx = Math.max(...buildingRoofIndices);
    const firstCasingIdx = Math.min(...casingIndices);
    const lastCasingIdx = Math.max(...casingIndices);
    const firstFillIdx = Math.min(...fillIndices);
    expect(lastBuildingIdx).toBeLessThan(firstCasingIdx);
    expect(lastCasingIdx).toBeLessThan(firstFillIdx);

    // 2. 道路ケーシング・路面塗りともに lineCap = "round" で描画され、T字路端部の角ばり・はみ出しが発生しないこと
    for (const idx of [...casingIndices, ...fillIndices]) {
      expect(drawEvents[idx].lineCap).toBe("round");
    }

    // 3. 渋谷エリア走行時も180度折り返しなしでコーナーR補間 (quadraticCurveTo) が機能すること
    quadraticCurveCount = 0;
    const shibuyaState = {
      ...tokyoState,
      position: { x: -750, y: 0.8, z: -20 },
    };
    car.update(0.1, shibuyaState, 0);
    expect(quadraticCurveCount).toBeGreaterThanOrEqual(3);
  });

  it("CarModel.setGraphicsQuality が高・中・低の三段階でミラー反射レンダーターゲット解像度と描画間引き間隔を制御することを保証する", () => {
    const car = new CarModel();
    const scene = new THREE.Scene();

    let renderCalls = 0;
    const mockRenderer = {
      getRenderTarget: () => null,
      setRenderTarget: () => {},
      clear: () => {},
      render: () => {
        renderCalls += 1;
      },
    } as unknown as THREE.WebGLRenderer;

    // 1. 高 (high): 512x256, 毎フレーム更新 (interval = 1)
    expect(car.graphicsQuality).toBe("high");
    expect(car.rearRenderTarget.width).toBe(512);
    expect(car.rearRenderTarget.height).toBe(256);
    expect(car.mirrorRenderInterval).toBe(1);
    expect(car.updateMirrors(mockRenderer, scene)).toBe(true);
    expect(car.updateMirrors(mockRenderer, scene)).toBe(true);
    expect(renderCalls).toBe(2);

    // 2. 中 (medium): 256x128, 2フレームに1回更新 (interval = 2: リサイズ直後の初回フレームで描画し、偶数ステップごとに描画)
    renderCalls = 0;
    car.setGraphicsQuality("medium");
    expect(car.graphicsQuality).toBe("medium");
    expect(car.rearRenderTarget.width).toBe(256);
    expect(car.rearRenderTarget.height).toBe(128);
    expect(car.mirrorRenderInterval).toBe(2);
    expect(car.updateMirrors(mockRenderer, scene)).toBe(true); // 1フレーム目描画 (counter=0)
    expect(car.updateMirrors(mockRenderer, scene)).toBe(false); // 2フレーム目スキップ (counter=1)
    expect(car.updateMirrors(mockRenderer, scene)).toBe(true); // 3フレーム目描画 (counter=2)
    expect(car.updateMirrors(mockRenderer, scene)).toBe(false); // 4フレーム目スキップ (counter=3)
    expect(renderCalls).toBe(2);

    // 3. 低 (low): 128x64, 6フレームに1回更新 (interval = 6)、force=true 時は即時描画
    renderCalls = 0;
    car.setGraphicsQuality("low");
    expect(car.graphicsQuality).toBe("low");
    expect(car.rearRenderTarget.width).toBe(128);
    expect(car.rearRenderTarget.height).toBe(64);
    expect(car.mirrorRenderInterval).toBe(6);
    expect(car.updateMirrors(mockRenderer, scene)).toBe(true); // 初回フレームでリサイズ後のテクスチャを即時更新 (counter=0)
    for (let i = 0; i < 5; i++) {
      expect(car.updateMirrors(mockRenderer, scene)).toBe(false); // 続く5フレームはスキップ (counter=1..5)
    }
    expect(car.updateMirrors(mockRenderer, scene)).toBe(true); // 7フレーム目で再描画 (counter=6)
    expect(renderCalls).toBe(2);

    // force = true 指定時は間引きカウンタに関係なく即座に再描画されること
    expect(car.updateMirrors(mockRenderer, scene, true)).toBe(true);
    expect(renderCalls).toBe(3);

    // 4. ミラー描画中に RainParticles / RainSplashParticles / VolumetricCloudDome が一時的に非表示化され、描画後に復元されること
    const rainMesh = new THREE.Mesh();
    rainMesh.name = "RainParticles";
    const splashMesh = new THREE.Mesh();
    splashMesh.name = "RainSplashParticles";
    scene.add(rainMesh, splashMesh);

    let rainVisibleDuringMirror = true;
    let splashVisibleDuringMirror = true;
    let mirrorFarDuringRender = 0;
    const inspectRenderer = {
      shadowMap: { autoUpdate: true },
      getRenderTarget: () => null,
      setRenderTarget: () => {},
      clear: () => {},
      render: () => {
        rainVisibleDuringMirror = rainMesh.visible;
        splashVisibleDuringMirror = splashMesh.visible;
        mirrorFarDuringRender = car.rearCamera.far;
      },
    } as unknown as THREE.WebGLRenderer;

    car.updateMirrors(inspectRenderer, scene, true);
    expect(rainVisibleDuringMirror).toBe(false);
    expect(splashVisibleDuringMirror).toBe(false);
    expect(mirrorFarDuringRender).toBeLessThanOrEqual(100);
    expect(rainMesh.visible).toBe(true);
    expect(splashMesh.visible).toBe(true);
  });

  it("TokyoStationMap の距離カリング (updateDistanceCulling) と動的 PointLight / SpotLight のシーングラフ完全除外を保証する", async () => {
    const { cityMap: map } = await getSharedCityMap();

    // 1. TokyoStationMap のシーンツリー内に PointLight / SpotLight が一切残っていないこと
    let attachedLightCount = 0;
    map.group.traverse((child) => {
      const isLight = (child as THREE.Light).isLight === true;
      if (isLight) {
        attachedLightCount += 1;
      }
    });
    expect(attachedLightCount).toBe(0);

    // 2. CarModel のシーンツリー内のヘッドライト光源は左右対称の SpotLight 2灯（右 x = -0.66m / 左 x = +0.66m）であり、
    //    消灯時 (setHeadlights(false)) は両方 visible = false、点灯時 (setHeadlights(true)) は両方 visible = true になること
    const car = new CarModel();
    const carAttachedLights: THREE.SpotLight[] = [];
    car.group.traverse((child) => {
      const isLight = (child as THREE.Light).isLight === true;
      if (isLight) {
        carAttachedLights.push(child as THREE.SpotLight);
      }
    });
    expect(carAttachedLights.length).toBe(2);
    expect(carAttachedLights[0].position.x).toBeCloseTo(-0.66, 2);
    expect(carAttachedLights[1].position.x).toBeCloseTo(0.66, 2);
    expect(carAttachedLights[0].position.y).toBeCloseTo(0.675, 3);
    expect(carAttachedLights[1].position.y).toBeCloseTo(0.675, 3);
    expect(carAttachedLights[0].position.z).toBeCloseTo(2.38, 2);
    expect(carAttachedLights[1].position.z).toBeCloseTo(2.38, 2);
    car.setHeadlights(false);
    expect(carAttachedLights[0].visible).toBe(false);
    expect(carAttachedLights[1].visible).toBe(false);
    car.setHeadlights(true);
    expect(carAttachedLights[0].visible).toBe(true);
    expect(carAttachedLights[1].visible).toBe(true);

    // 3. 丸の内エリア (x = 0, z = 42) 走行時は渋谷エリア (x ≈ -750) のオブジェクトが非表示 (visible = false) にカリングされ、
    //    広域地面 (CityWideGroundMesh) と東京駅周辺のオブジェクトは表示 (visible = true) を維持すること
    const totalChildren = map.group.children.length;
    const visibleAtMarunouchi = map.updateDistanceCulling(new THREE.Vector3(0, 0.8, 42), 380);
    expect(visibleAtMarunouchi).toBeGreaterThan(10);
    expect(visibleAtMarunouchi).toBeLessThan(totalChildren);

    const groundMesh = map.group.children.find((c) => c.name === "CityWideGroundMesh");
    expect(groundMesh?.visible).toBe(true);

    const shibuyaBuilding = map.group.children.find((c) => c.position.x < -600);
    expect(shibuyaBuilding?.visible).toBe(false);

    // 4. 渋谷エリア (x = -750, z = -15) へ移動すると渋谷側オブジェクトが表示され、丸の内側がカリングされること
    const visibleAtShibuya = map.updateDistanceCulling(new THREE.Vector3(-750, 0.8, -15), 380);
    expect(visibleAtShibuya).toBeGreaterThan(5);
    expect(shibuyaBuilding?.visible).toBe(true);
    expect(groundMesh?.visible).toBe(true);
  });

  it("CarModel のウインカー（方向指示器: left / right / hazard / off）が 0.34秒周期で点滅し、外装・ドアミラーLED・右ハンドルウインカーレバー角度が連動することを保証する", () => {
    const car = new CarModel();
    const stalkGroup = car.group.getObjectByName("TurnSignalStalk_R");
    const lampGroup = car.group.getObjectByName("TurnSignalLamps");
    expect(stalkGroup).toBeDefined();
    expect(lampGroup).toBeDefined();

    const baseState = {
      position: { x: 0, y: 0, z: 0 },
      quaternion: { x: 0, y: 0, z: 0, w: 1 },
      velocity: { x: 0, y: 0, z: 0 },
      speedKmh: 30,
      steeringAngle: 0,
      engineRpm: 1500,
      gear: "D 2",
      headingAngle: 0,
      pitchAngle: 0,
      rollAngle: 0,
      wheels: [],
    };

    const observedPhases: Array<{ blinkOn: boolean; state: string }> = [];
    car.onTurnSignalBlinkPhaseChange = (blinkOn, state) => {
      observedPhases.push({ blinkOn, state });
    };

    // 初期状態は off（JIS右側ウインカーレバーの中立角度 = -0.18 rad）
    const neutralStalkRotZ = -0.18;
    expect(car.getTurnSignal()).toBe("off");
    expect(car.isTurnSignalBlinkOn()).toBe(false);
    expect(stalkGroup!.rotation.z).toBeCloseTo(neutralStalkRotZ, 4);

    // 1. 左ウインカー (Q -> "left") 点灯開始: 即座に ON フェーズから始まり、右側レバーが上（左折側 -Z回転）へ引き上げられること
    car.setTurnSignal("left");
    expect(car.getTurnSignal()).toBe("left");
    expect(car.isTurnSignalBlinkOn()).toBe(true);
    expect(stalkGroup!.rotation.z).toBeCloseTo(neutralStalkRotZ - 0.22, 4);
    expect(observedPhases[observedPhases.length - 1]).toEqual({ blinkOn: true, state: "left" });

    // 0.35秒経過すると OFF フェーズへ切り替わること
    car.update(0.35, { ...baseState, turnSignal: "left" }, 0);
    expect(car.isTurnSignalBlinkOn()).toBe(false);
    expect(observedPhases[observedPhases.length - 1]).toEqual({ blinkOn: false, state: "left" });

    // さらに 0.35秒経過すると再び ON フェーズへ戻ること
    car.update(0.35, { ...baseState, turnSignal: "left" }, 0);
    expect(car.isTurnSignalBlinkOn()).toBe(true);

    // 2. 右ウインカー (E -> "right") 切替: 右側レバーが下（右折側 +Z回転）へ押し下げられること
    car.setTurnSignal("right");
    expect(car.getTurnSignal()).toBe("right");
    expect(car.isTurnSignalBlinkOn()).toBe(true);
    expect(stalkGroup!.rotation.z).toBeCloseTo(neutralStalkRotZ + 0.22, 4);

    // 3. ハザードランプ (Z -> "hazard"): レバーは中立 (-0.18 rad) に戻りつつ両側ランプが点滅すること
    car.setTurnSignal("hazard");
    expect(car.getTurnSignal()).toBe("hazard");
    expect(car.isTurnSignalBlinkOn()).toBe(true);
    expect(stalkGroup!.rotation.z).toBeCloseTo(neutralStalkRotZ, 4);

    // 4. 消灯 ("off"): すべて消灯しレバーが中立 (-0.18 rad) になること
    car.setTurnSignal("off");
    expect(car.getTurnSignal()).toBe("off");
    expect(car.isTurnSignalBlinkOn()).toBe(false);
    expect(stalkGroup!.rotation.z).toBeCloseTo(neutralStalkRotZ, 4);
  });

  it("停止中の車両に微小な前後速度ジッター (-0.2 m/s〜+0.2 m/s) が発生してもリバース入力が無い限り D 1 を維持し R へ切り替わらないこと、および明示的なリバース入力時のみ R へ遷移することを保証する", async () => {
    await RAPIER.init();
    const world = new RAPIER.World(new RAPIER.Vector3(0.0, -9.81, 0.0));
    const groundDesc = RAPIER.ColliderDesc.cuboid(200, 0.5, 200)
      .setTranslation(0, -0.5, 0)
      .setFriction(0.95);
    world.createCollider(groundDesc);

    const vehicle = new VehiclePhysics(world, RAPIER, new THREE.Vector3(0, 0.85, 0));

    // サスペンション接地安定化
    for (let i = 0; i < 30; i++) {
      vehicle.update(1 / 60, { throttle: 0, brake: 0, steer: 0, handbrake: false });
      world.timestep = 1 / 60;
      world.step();
    }
    expect(vehicle.getState().gear).toBe("D 1");

    // 1. リバース入力無し (brake=0) で微小後退・前進速度ジッター (-0.35 m/s〜+0.2 m/s) および強い瞬間後退スパイク (-1.2 m/s) が加わっても
    //    "D 1" から絶対に "R" へ誤遷移せず "D 1" を維持すること
    const jitterSamplesMs = [-0.2, -0.12, -0.05, -0.35, -1.2, -0.8, -0.18, 0.0, 0.08, 0.2, -0.2];
    for (const sampleVz of jitterSamplesMs) {
      vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, 0, sampleVz), true);
      vehicle.update(1 / 60, { throttle: 0, brake: 0, steer: 0, handbrake: false });
      world.timestep = 1 / 60;
      world.step();
      expect(vehicle.getState().gear).toBe("D 1");
    }

    // 2. ハンドブレーキ併用制動時 (handbrake=true, brake=1.0) も停止状態で R に入らず D 1 を維持すること
    vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, 0, -0.15), true);
    vehicle.update(1 / 60, { throttle: 0, brake: 1.0, steer: 0, handbrake: true });
    world.timestep = 1 / 60;
    world.step();
    expect(vehicle.getState().gear).toBe("D 1");

    // 3. 明示的なリバース入力 (brake=1.0, throttle=0, handbrake=false) を与えた場合のみ R ギアへ遷移すること
    for (let i = 0; i < 15; i++) {
      vehicle.update(1 / 60, { throttle: 0, brake: 1.0, steer: 0, handbrake: false });
      world.timestep = 1 / 60;
      world.step();
    }
    expect(vehicle.getState().gear).toBe("R");

    // 4. リバース入力を離して物理ステップ直後に衝突/停止で 0 km/h へ減速した際、getState() で "R" に張り付かず即座に "D 1" へ復帰すること
    vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, 0, -1.2), true);
    vehicle.update(1 / 60, { throttle: 0, brake: 0, steer: 0, handbrake: false });
    vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, 0, 0), true);
    expect(vehicle.getState().gear).toBe("D 1");

    // 5. リバース入力を離して停止付近 (|forwardSpeed| < 0.4 m/s) に戻った際も、安定して D 1 へ復帰すること
    vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, 0, -0.1), true);
    vehicle.update(1 / 60, { throttle: 0, brake: 0, steer: 0, handbrake: false });
    world.timestep = 1 / 60;
    world.step();
    expect(vehicle.getState().gear).toBe("D 1");
  });

  it("URLクエリの緯度経度 (?lat=...&lon=...&heading=...) のローカル座標変換・URL同期・StreetReaderAI 空間コンテキスト算出が正しく機能することを保証する", async () => {
    const {
      buildShareableLocationUrl,
      buildUrlWithGpsCoordinates,
      computeStreetReaderContext,
      getObserverRelativePosition,
      parseUrlLocationQuery,
      stripLocationCoordsFromUrl,
    } = await import("../main");

    // 1. 渋谷スクランブル交差点付近の緯度経度 URL クエリ解析と渋谷エリア自動推定（非鏡像 +Z=南 -> heading=180 で yaw=0, heading=0 で |yaw|=π）
    const shibuyaParsed = parseUrlLocationQuery("?lat=35.65959&lon=139.70187&heading=180");
    expect(shibuyaParsed.hasLatLonQuery).toBe(true);
    expect(shibuyaParsed.hasCustomCoordinates).toBe(true);
    expect(shibuyaParsed.area).toBe("shibuya");
    expect(shibuyaParsed.x).toBeLessThan(-750);
    expect(shibuyaParsed.z).toBeGreaterThan(200);
    expect(shibuyaParsed.yawRadians).toBeCloseTo(0, 2);
    const shibuyaNorthParsed = parseUrlLocationQuery("?lat=35.65959&lon=139.70187&heading=0");
    expect(Math.abs(shibuyaNorthParsed.yawRadians)).toBeCloseTo(Math.PI, 2);

    // 2. 共有用 URL 生成 (?area=...&lat=...&lon=...&heading=... かつ古い x/z/drive/viewpoint パラメータを除去)
    const syncedUrl = buildUrlWithGpsCoordinates(
      "http://localhost:3000/?x=-792&z=222&drive=slope_classic&viewpoint=crossing_closeup&graphics=high",
      {
        area: "shibuya",
        lat: 35.659591,
        lon: 139.701872,
        headingDeg: 270,
      },
    );
    expect(syncedUrl).toContain("area=shibuya");
    expect(syncedUrl).toContain("lat=35.65959");
    expect(syncedUrl).toContain("lon=139.70187");
    expect(syncedUrl).toContain("heading=270");
    expect(syncedUrl).toContain("graphics=high");
    expect(syncedUrl).not.toContain("x=-792");
    expect(syncedUrl).not.toContain("drive=");
    expect(syncedUrl).not.toContain("viewpoint=");

    // 2b. 明示的共有 URL 生成と往復復元、および走行中 URL 自動同期（syncBrowserUrlWithGps）の廃止回帰チェック
    const shareUrl = buildShareableLocationUrl(
      "https://kexi.github.io/antigravity-deep-drive/?area=enoshima&drive=slope_classic",
      {
        area: "shibuya",
        lat: 35.659591,
        lon: 139.701872,
        headingDeg: 270,
      },
    );
    expect(shareUrl.startsWith("https://kexi.github.io/antigravity-deep-drive/?")).toBe(true);
    expect(shareUrl).not.toContain("drive=");
    const shareFromDrivePage = buildShareableLocationUrl(
      "https://kexi.github.io/antigravity-deep-drive/drive.html?area=shibuya",
      {
        area: "shibuya",
        lat: 35.659591,
        lon: 139.701872,
        headingDeg: 270,
      },
    );
    expect(shareFromDrivePage.startsWith("https://kexi.github.io/antigravity-deep-drive/?")).toBe(
      true,
    );
    expect(shareFromDrivePage).not.toContain("drive.html");
    const roundTrip = parseUrlLocationQuery(new URL(shareUrl).search);
    expect(roundTrip.area).toBe("shibuya");
    expect(roundTrip.lat).toBeCloseTo(35.65959, 4);
    expect(roundTrip.lon).toBeCloseTo(139.70187, 4);
    expect(mainSourceRaw).not.toContain("syncBrowserUrlWithGps");
    expect(mainSourceRaw).toContain("openShareLocationModal");
    expect(mainSourceRaw).toContain("confirmCopyShareLocationUrl");
    expect(inputManagerSourceRaw).toContain("#share-location-modal:not(.is-hidden)");
    const strippedUrl = stripLocationCoordsFromUrl(
      "https://kexi.github.io/antigravity-deep-drive/?area=shibuya&lat=35.65959&lon=139.70187&lng=139.7&x=-792&z=222&heading=270&graphics=high&time=sunset#top",
    );
    expect(strippedUrl).toBe("/antigravity-deep-drive/?area=shibuya&graphics=high&time=sunset#top");

    // 3. StreetReaderAI 方式の進行方向基準4象限相対位置 (FRONT LEFT / FRONT RIGHT / BEHIND LEFT / BEHIND RIGHT) と空間コンテキスト
    expect(getObserverRelativePosition(0, 0, 0, -10, 20)).toBe("FRONT RIGHT");
    expect(getObserverRelativePosition(0, 0, 0, 10, 20)).toBe("FRONT LEFT");
    expect(getObserverRelativePosition(0, 0, 0, -10, -20)).toBe("BEHIND RIGHT");
    expect(getObserverRelativePosition(0, 0, 0, 10, -20)).toBe("BEHIND LEFT");
    expect(getObserverRelativePosition(0, 0, Math.PI, 10, -20)).toBe("FRONT RIGHT");

    const ctxJa = computeStreetReaderContext(-750, -30, 0, "ja");
    expect(ctxJa.currentStreetName.length).toBeGreaterThan(0);
    expect(ctxJa.intersectionAnnouncement).toContain("前方:");
    expect(ctxJa.nearbyPois.length).toBeGreaterThanOrEqual(1);
    expect(ctxJa.sceneSummary).toContain("POI:");
  });

  it("平坦面および渋谷3D傾斜路面で停車放置した際に低FPS相当(dt=1/30)でも車体が揺れ・ずり動きせず、発進操作で即座にオートホールド解除されることを保証する", async () => {
    await RAPIER.init();
    const { sampleShibuyaTerrainY } = await import("../openData/gsiPlateauLoader");

    // 1. 渋谷スポーン地点周辺の傾斜 Trimesh を構築
    const world = new RAPIER.World(new RAPIER.Vector3(0.0, -9.81, 0.0));
    const xMin = -780;
    const xMax = -640;
    const zMin = 420;
    const zMax = 560;
    const step = 8;
    const cols = Math.floor((xMax - xMin) / step) + 1;
    const rows = Math.floor((zMax - zMin) / step) + 1;
    const verts = new Float32Array(cols * rows * 3);
    const indices = new Uint32Array((rows - 1) * (cols - 1) * 6);
    for (let r = 0; r < rows; r += 1) {
      const z = zMin + r * step;
      for (let c = 0; c < cols; c += 1) {
        const x = xMin + c * step;
        const idx3 = (r * cols + c) * 3;
        verts[idx3] = x;
        verts[idx3 + 1] = sampleShibuyaTerrainY(x, z);
        verts[idx3 + 2] = z;
      }
    }
    let cursor = 0;
    for (let r = 0; r < rows - 1; r += 1) {
      for (let c = 0; c < cols - 1; c += 1) {
        const i00 = r * cols + c;
        const i10 = i00 + 1;
        const i01 = (r + 1) * cols + c;
        const i11 = i01 + 1;
        indices[cursor++] = i00;
        indices[cursor++] = i01;
        indices[cursor++] = i10;
        indices[cursor++] = i10;
        indices[cursor++] = i01;
        indices[cursor++] = i11;
      }
    }
    const terrainBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, 0));
    const terrainCollider = world.createCollider(
      RAPIER.ColliderDesc.trimesh(verts, indices).setFriction(0.9).setRestitution(0.01),
      terrainBody,
    );

    const sx = -709.4;
    const sz = 492.3;
    const gy = sampleShibuyaTerrainY(sx, sz);
    const vehicle = new VehiclePhysics(world, RAPIER, new THREE.Vector3(sx, gy + 0.62, sz));
    vehicle.setDrivableColliderHandles([terrainCollider.handle]);

    for (const dt of [1 / 60, 1 / 30]) {
      vehicle.resetPosition(new THREE.Vector3(sx, gy + 0.62, sz), -2.35);
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let minPitch = Number.POSITIVE_INFINITY;
      let maxPitch = Number.NEGATIVE_INFINITY;
      let minRoll = Number.POSITIVE_INFINITY;
      let maxRoll = Number.NEGATIVE_INFINITY;
      let maxSpeed = 0;
      let anchorX = 0;
      let anchorZ = 0;
      let maxDriftM = 0;

      for (let i = 0; i < 240; i += 1) {
        vehicle.update(dt, { throttle: 0, brake: 0, steer: 0, handbrake: false });
        world.timestep = dt;
        world.step();
        const s = vehicle.getState();
        if (i === 90) {
          anchorX = s.position.x;
          anchorZ = s.position.z;
        }
        if (i >= 90) {
          minY = Math.min(minY, s.position.y);
          maxY = Math.max(maxY, s.position.y);
          minPitch = Math.min(minPitch, s.pitchAngle);
          maxPitch = Math.max(maxPitch, s.pitchAngle);
          minRoll = Math.min(minRoll, s.rollAngle);
          maxRoll = Math.max(maxRoll, s.rollAngle);
          maxSpeed = Math.max(maxSpeed, s.speedKmh);
          maxDriftM = Math.max(
            maxDriftM,
            Math.hypot(s.position.x - anchorX, s.position.z - anchorZ),
          );
        }
      }

      expect(maxSpeed).toBe(0);
      expect(maxY - minY).toBeLessThan(0.001);
      expect(THREE.MathUtils.radToDeg(maxPitch - minPitch)).toBeLessThan(0.05);
      expect(THREE.MathUtils.radToDeg(maxRoll - minRoll)).toBeLessThan(0.05);
      expect(maxDriftM).toBeLessThan(0.002);
    }

    // オートホールド状態からアクセル入力で即座に解除・発進できることを保証する
    const beforeStart = vehicle.getState().position;
    for (let i = 0; i < 60; i += 1) {
      vehicle.update(1 / 60, { throttle: 1.0, brake: 0, steer: 0, handbrake: false });
      world.timestep = 1 / 60;
      world.step();
    }
    const afterAccelerate = vehicle.getState();
    const movedDist = Math.hypot(
      afterAccelerate.position.x - beforeStart.x,
      afterAccelerate.position.z - beforeStart.z,
    );
    expect(afterAccelerate.speedKmh).toBeGreaterThan(10.0);
    expect(movedDist).toBeGreaterThan(1.0);
  });

  it("トヨタ クラウン セダン (1,980 kg FR) の質量・52:48重心・3軸慣性モーメント・加減速荷重移動・空気抵抗・路面別制動距離が物理的に再現されることを保証する", async () => {
    await RAPIER.init();
    const dt = 1 / 60;

    const createFlatWorldAndVehicle = (surface: "dry" | "wet" | "puddle") => {
      const world = new RAPIER.World(new RAPIER.Vector3(0.0, -9.81, 0.0));
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(1200, 0.5, 1200).setTranslation(0, -0.5, 0).setFriction(0.95),
      );
      const vehicle = new VehiclePhysics(world, RAPIER, new THREE.Vector3(0, 0.622, 0));
      vehicle.setRoadSurfaceCondition(surface);
      return { world, vehicle };
    };

    // 1. 質量 (1,980 kg)・ローカル重心 (52:48, h_cg≈0.54m)・3軸慣性モーメント (I_x=3450, I_y=3850, I_z=780) の厳密検証
    const { world, vehicle } = createFlatWorldAndVehicle("dry");
    expect(vehicle.rigidBody.mass()).toBeCloseTo(CROWN_SEDAN_PHYSICS_SPEC.massKg, 1);
    const com = vehicle.rigidBody.localCom();
    expect(com.x).toBeCloseTo(0, 4);
    expect(com.y).toBeCloseTo(CROWN_SEDAN_PHYSICS_SPEC.centerOfMassLocal.y, 4);
    expect(com.z).toBeCloseTo(CROWN_SEDAN_PHYSICS_SPEC.centerOfMassLocal.z, 4);

    // 各ローカル軸へ単位トルクインパルスを与えて真の慣性モーメント I = τ / ω を実測検証
    const measureAxisInertia = (tx: number, ty: number, tz: number): number => {
      vehicle.rigidBody.setAngvel(new RAPIER.Vector3(0, 0, 0), true);
      vehicle.rigidBody.applyTorqueImpulse(new RAPIER.Vector3(tx, ty, tz), true);
      const w = vehicle.rigidBody.angvel();
      const mag = Math.hypot(tx, ty, tz);
      const wAxis = tx !== 0 ? w.x : ty !== 0 ? w.y : w.z;
      vehicle.rigidBody.setAngvel(new RAPIER.Vector3(0, 0, 0), true);
      return mag / wAxis;
    };
    expect(measureAxisInertia(100, 0, 0)).toBeCloseTo(3450, -1); // ピッチ慣性
    expect(measureAxisInertia(0, 100, 0)).toBeCloseTo(3850, -1); // ヨー慣性
    expect(measureAxisInertia(0, 0, 100)).toBeCloseTo(780, -1); // ロール慣性

    // 2. 静的平衡時の4輪合計接地荷重 = m*g (19,424 N) かつ前後重量配分 52:48、水平静止・路面接地 0mm 整合の検証
    for (let i = 0; i < 120; i += 1) {
      vehicle.update(dt, { throttle: 0, brake: 0, steer: 0, handbrake: false });
      world.timestep = dt;
      world.step();
    }
    const settled = vehicle.getState();
    const staticFrontLoadN =
      (settled.wheels[0].suspensionForce ?? 0) + (settled.wheels[1].suspensionForce ?? 0);
    const staticRearLoadN =
      (settled.wheels[2].suspensionForce ?? 0) + (settled.wheels[3].suspensionForce ?? 0);
    const staticTotalLoadN = staticFrontLoadN + staticRearLoadN;
    const expectedWeightN = CROWN_SEDAN_PHYSICS_SPEC.massKg * CROWN_SEDAN_PHYSICS_SPEC.gravityMs2;
    expect(staticTotalLoadN).toBeGreaterThan(expectedWeightN * 0.96);
    expect(staticTotalLoadN).toBeLessThan(expectedWeightN * 1.04);
    const staticFrontRatio = staticFrontLoadN / staticTotalLoadN;
    expect(staticFrontRatio).toBeGreaterThan(0.505);
    expect(staticFrontRatio).toBeLessThan(0.535);
    expect(Math.abs(THREE.MathUtils.radToDeg(settled.pitchAngle))).toBeLessThan(0.35);
    expect(Math.abs(settled.position.y)).toBeLessThan(0.02);

    // 3. FR 後輪駆動（前輪駆動力 0 / 後輪2本合計 <= launchTractionForceCapN）・0-100 km/h 実車相当加速 (6.2〜9.0秒)・加速スクワット荷重移動の検証
    let timeTo100S = -1;
    let peakSquatPitchDeg = 0;
    let peakRearLoadDuringAccelN = 0;
    let peakLongG = 0;
    const gearsSeen = new Set<string>();

    for (let step = 1; step <= 600; step += 1) {
      vehicle.update(dt, { throttle: 1.0, brake: 0, steer: 0, handbrake: false });
      if (step === 10) {
        expect(vehicle.vehicleController.wheelEngineForce(0)).toBe(0);
        expect(vehicle.vehicleController.wheelEngineForce(1)).toBe(0);
        const rearLeftF = vehicle.vehicleController.wheelEngineForce(2) ?? 0;
        const rearRightF = vehicle.vehicleController.wheelEngineForce(3) ?? 0;
        expect(rearLeftF).toBeGreaterThan(2000);
        expect(rearRightF).toBeCloseTo(rearLeftF, 3);
        expect(rearLeftF + rearRightF).toBeLessThanOrEqual(
          CROWN_SEDAN_PHYSICS_SPEC.launchTractionForceCapN + 1,
        );
      }
      world.timestep = dt;
      world.step();
      const s = vehicle.getState();
      gearsSeen.add(s.gear);
      const pitchDeg = THREE.MathUtils.radToDeg(s.pitchAngle);
      peakSquatPitchDeg = Math.max(peakSquatPitchDeg, pitchDeg);
      const rearLoadN = (s.wheels[2].suspensionForce ?? 0) + (s.wheels[3].suspensionForce ?? 0);
      peakRearLoadDuringAccelN = Math.max(peakRearLoadDuringAccelN, rearLoadN);
      peakLongG = Math.max(peakLongG, s.longitudinalG ?? 0);
      if (timeTo100S < 0 && s.speedKmh >= 100.0) {
        timeTo100S = step * dt;
        break;
      }
    }
    expect(timeTo100S).toBeGreaterThan(6.2);
    expect(timeTo100S).toBeLessThan(9.0);
    expect(peakSquatPitchDeg).toBeGreaterThan(0.35);
    expect(peakRearLoadDuringAccelN).toBeGreaterThan(staticRearLoadN + 1200);
    expect(peakLongG).toBeGreaterThan(0.28);
    expect(peakLongG).toBeLessThan(0.65);
    expect(gearsSeen.has("D 2")).toBe(true);

    // 4. 100 -> 0 km/h フルブレーキング制動距離 (30〜48m)・ノーズダイブ・前輪荷重増加の検証（乾燥路面 vs 水たまり路面）
    const measureBrakeFrom100 = (surface: "dry" | "puddle") => {
      const env = createFlatWorldAndVehicle(surface);
      for (let i = 0; i < 60; i += 1) {
        env.vehicle.update(dt, { throttle: 0, brake: 0, steer: 0, handbrake: false });
        env.world.timestep = dt;
        env.world.step();
      }
      env.vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, 0, 100 / 3.6), true);
      const startZ = env.vehicle.rigidBody.translation().z;
      let minPitchDeg = 99;
      let maxFrontLoadN = 0;
      for (let i = 1; i <= 500; i += 1) {
        env.vehicle.update(dt, { throttle: 0, brake: 1.0, steer: 0, handbrake: false });
        env.world.timestep = dt;
        env.world.step();
        const s = env.vehicle.getState();
        minPitchDeg = Math.min(minPitchDeg, THREE.MathUtils.radToDeg(s.pitchAngle));
        const frontLoadN = (s.wheels[0].suspensionForce ?? 0) + (s.wheels[1].suspensionForce ?? 0);
        maxFrontLoadN = Math.max(maxFrontLoadN, frontLoadN);
        if (s.speedKmh < 1.0) {
          return {
            distM: env.vehicle.rigidBody.translation().z - startZ,
            minPitchDeg,
            maxFrontLoadN,
          };
        }
      }
      return {
        distM: env.vehicle.rigidBody.translation().z - startZ,
        minPitchDeg,
        maxFrontLoadN,
      };
    };

    const dryBrake = measureBrakeFrom100("dry");
    const puddleBrake = measureBrakeFrom100("puddle");
    expect(dryBrake.distM).toBeGreaterThan(30.0);
    expect(dryBrake.distM).toBeLessThan(48.0);
    expect(dryBrake.minPitchDeg).toBeLessThan(-1.0);
    expect(dryBrake.maxFrontLoadN).toBeGreaterThan(staticFrontLoadN + 3000);
    expect(puddleBrake.distM).toBeGreaterThan(dryBrake.distM + 6.0);

    // 5. 空気抵抗 (v^2) 検証: 高速域 (120 km/h) からの惰性減速度が低速域 (40 km/h) より大きいこと
    const measureCoastDecelMs2 = (initialKmh: number): number => {
      const env = createFlatWorldAndVehicle("dry");
      for (let i = 0; i < 45; i += 1) {
        env.vehicle.update(dt, { throttle: 0, brake: 0, steer: 0, handbrake: false });
        env.world.timestep = dt;
        env.world.step();
      }
      const v0 = initialKmh / 3.6;
      env.vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, 0, v0), true);
      for (let i = 0; i < 60; i += 1) {
        env.vehicle.update(dt, { throttle: 0, brake: 0, steer: 0, handbrake: false });
        env.world.timestep = dt;
        env.world.step();
      }
      const v1 = env.vehicle.rigidBody.linvel().z;
      return (v0 - v1) / 1.0;
    };
    const decelAt120 = measureCoastDecelMs2(120);
    const decelAt40 = measureCoastDecelMs2(40);
    expect(decelAt120).toBeGreaterThan(decelAt40 + 0.15);

    // 6. 旋回時の外輪荷重移動とアンチロールバー制御下の自然なボディロール検証
    const cornerEnv = createFlatWorldAndVehicle("dry");
    for (let i = 0; i < 60; i += 1) {
      cornerEnv.vehicle.update(dt, { throttle: 0, brake: 0, steer: 0, handbrake: false });
      cornerEnv.world.timestep = dt;
      cornerEnv.world.step();
    }
    cornerEnv.vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, 0, 58 / 3.6), true);
    let maxAbsRollDeg = 0;
    let peakOutsideMinusInsideN = 0;
    for (let i = 0; i < 90; i += 1) {
      cornerEnv.vehicle.update(dt, { throttle: 0.25, brake: 0, steer: 0.75, handbrake: false });
      cornerEnv.world.timestep = dt;
      cornerEnv.world.step();
      const s = cornerEnv.vehicle.getState();
      maxAbsRollDeg = Math.max(maxAbsRollDeg, Math.abs(THREE.MathUtils.radToDeg(s.rollAngle)));
      // 右旋回 (steer > 0) では外輪 (+X側: wheels[1], wheels[3]) の荷重が内輪 (-X側: wheels[0], wheels[2]) より増える
      const outsideLoad = (s.wheels[1].suspensionForce ?? 0) + (s.wheels[3].suspensionForce ?? 0);
      const insideLoad = (s.wheels[0].suspensionForce ?? 0) + (s.wheels[2].suspensionForce ?? 0);
      peakOutsideMinusInsideN = Math.max(peakOutsideMinusInsideN, outsideLoad - insideLoad);
    }
    expect(maxAbsRollDeg).toBeGreaterThan(0.4);
    expect(maxAbsRollDeg).toBeLessThan(4.5);
    expect(peakOutsideMinusInsideN).toBeGreaterThan(1000);
  });

  it("片面 Trimesh すり抜け貫通防止ガードと江ノ島コース外落下時の実路面高リセットを保証する", async () => {
    await RAPIER.init();
    const world = new RAPIER.World(new RAPIER.Vector3(0, -9.81, 0));
    const dt = 1 / 60;
    world.timestep = dt;

    // 標高 y = 10.2m に片面 Trimesh 路面を作成（江ノ島 R134 相当）
    const verts = new Float32Array([-50, 10.2, -50, 50, 10.2, -50, -50, 10.2, 50, 50, 10.2, 50]);
    const indices = new Uint32Array([0, 2, 1, 1, 2, 3]);
    const roadBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, 0));
    const roadCol = world.createCollider(RAPIER.ColliderDesc.trimesh(verts, indices), roadBody);

    const vehicle = new VehiclePhysics(world, RAPIER, new THREE.Vector3(0, 10.9, 0));
    vehicle.setDrivableColliderHandles([roadCol.handle]);
    world.step();

    // 1. 車両を片面 Trimesh の 0.6m 裏側へ押し込んで下向き速度を与えても、1フレームで路面上 (y >= 10.7m) へ救済復帰すること
    vehicle.rigidBody.setTranslation(new RAPIER.Vector3(0, 9.6, 0), true);
    vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, -3.5, 0), true);
    vehicle.update(dt, { throttle: 0, brake: 0, steer: 0, handbrake: false });
    world.step();
    expect(vehicle.rigidBody.translation().y).toBeGreaterThan(10.65);

    // 2. 路面の存在しない虚空 (x = 500) で落下した場合は誤ワープせず自由落下すること
    vehicle.rigidBody.setTranslation(new RAPIER.Vector3(500, 5.0, 500), true);
    vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, -3.5, 0), true);
    vehicle.update(dt, { throttle: 0, brake: 0, steer: 0, handbrake: false });
    world.step();
    expect(vehicle.rigidBody.translation().y).toBeLessThan(5.0);

    // 3. 江ノ島座標付近で y < -10m へ落下した際、地下 (y=1.52m) ではなく R134 実路面高 (> 10.5m) へ安全復帰すること
    vehicle.rigidBody.setTranslation(new RAPIER.Vector3(-19043.55, -12.0, 39440.27), true);
    vehicle.rigidBody.setLinvel(new RAPIER.Vector3(0, -5.0, 0), true);
    vehicle.update(dt, { throttle: 0, brake: 0, steer: 0, handbrake: false });
    expect(vehicle.rigidBody.translation().y).toBeGreaterThan(10.5);

    world.free();
  });
});
