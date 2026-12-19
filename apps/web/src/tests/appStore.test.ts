import { describe, expect, it, vi } from "vitest";
import { AppStore, DRIVE_AREA_IDS, parseAppUrlQuery } from "../core/appStore";

describe("AppStore & parseAppUrlQuery - 型付き状態ストアおよび Zod URL クエリ検証", () => {
  it("parseAppUrlQuery が有効な全クエリパラメータを正しく型検証・正規化することを保証する", () => {
    const parsed = parseAppUrlQuery(
      "?area=skytree&lat=35.71006&lon=139.8107&heading=90&time=night&weather=rain&surface=puddle&graphics=medium&camera=chase&gaze=left_mirror&yaw=-15&pitch=5&blinker=hazard&lang=en&hud=0&autostart=1&debugLanes=true&boost=on&rules=0&autopilot=1",
    );

    expect(DRIVE_AREA_IDS).toHaveLength(7);
    expect(DRIVE_AREA_IDS).toContain("enoshima");
    expect(parsed.area).toBe("skytree");
    expect(parsed.lat).toBeCloseTo(35.71006, 5);
    expect(parsed.lon).toBeCloseTo(139.8107, 5);
    expect(parsed.heading).toBe(90);
    expect(parsed.time).toBe("night");
    expect(parsed.weather).toBe("rain");
    expect(parsed.roadSurface).toBe("puddle");
    expect(parsed.quality).toBe("medium");
    expect(parsed.camera).toBe("chase");
    expect(parsed.gaze).toBe("left_mirror");
    expect(parsed.yawDeg).toBe(-15);
    expect(parsed.pitchDeg).toBe(5);
    expect(parsed.turnSignal).toBe("hazard");
    expect(parsed.lang).toBe("en");
    expect(parsed.hudVisible).toBe(false);
    expect(parsed.autostart).toBe(true);
    expect(parsed.debugLanes).toBe(true);
    expect(parsed.boost).toBe(true);
    expect(parsed.drivingRules).toBe(false);
    expect(parsed.autopilot).toBe(true);
    expect(parseAppUrlQuery("?drivingRules=on").drivingRules).toBe(true);
    expect(parseAppUrlQuery("?auto=off").autopilot).toBe(false);

    const enoshimaQuery = parseAppUrlQuery(
      "?area=enoshima&camera=walk&viewpoint=crossing_closeup&time=sunset&weather=clear&autostart=1",
    );
    expect(enoshimaQuery.area).toBe("enoshima");
    expect(enoshimaQuery.camera).toBe("walk");
    expect(enoshimaQuery.viewpoint).toBe("crossing_closeup");
    for (const vp of [
      "slope_classic",
      "crossing_closeup",
      "r134_enoshima",
      "beach_lookback",
      "station_platform",
      "katase_bridge",
      "bronze_torii_nakamise",
      "shrine_zuishinmon",
      "seacandle_summit",
      "chigogafuchi_iwaya",
      "yacht_harbor",
    ]) {
      expect(parseAppUrlQuery(`?viewpoint=${vp}`).viewpoint).toBe(vp);
    }
    expect(parseAppUrlQuery("?viewpoint=invalid_vp").viewpoint).toBeUndefined();

    for (const driveSpot of [
      "r134_kamakura",
      "r134_koshigoe",
      "katase_subana",
      "enoshima_ohashi",
      "enoshima_parking",
      "enoshima_harbor",
      "slope_classic",
      "crossing_closeup",
      "r134_enoshima",
      "beach_lookback",
      "station_platform",
      "katase_bridge",
      "bronze_torii_nakamise",
      "shrine_zuishinmon",
      "seacandle_summit",
      "chigogafuchi_iwaya",
      "yacht_harbor",
    ]) {
      expect(parseAppUrlQuery(`?area=enoshima&drive=${driveSpot}`).drive).toBe(driveSpot);
    }
    expect(parseAppUrlQuery("?area=enoshima&drive=unknown_spot").drive).toBeUndefined();
  });

  it("parseAppUrlQuery が不正な列挙値・範囲外緯度経度・NaN に対して例外を投げず安全に undefined へフォールバックすることを保証する", () => {
    const invalid = parseAppUrlQuery(
      "?area=mars&lat=999&lon=-500&x=NaN&z=Infinity&time=midnight&weather=typhoon&graphics=ultra&camera=drone&lang=fr&hud=maybe",
    );

    expect(invalid.area).toBeUndefined();
    expect(invalid.lat).toBeUndefined();
    expect(invalid.lon).toBeUndefined();
    expect(invalid.x).toBeUndefined();
    expect(invalid.z).toBeUndefined();
    expect(invalid.time).toBeUndefined();
    expect(invalid.weather).toBeUndefined();
    expect(invalid.quality).toBeUndefined();
    expect(invalid.camera).toBeUndefined();
    expect(invalid.lang).toBeUndefined();
    expect(invalid.hudVisible).toBeUndefined();
  });

  it("AppStore の状態更新・変更キー検出・subscribe / subscribeKey / dispose が正確に動作することを保証する", () => {
    const store = new AppStore({ area: "shibuya", timeOfDay: "sunset" });
    expect(store.get("area")).toBe("shibuya");
    expect(store.get("timeOfDay")).toBe("sunset");
    expect(store.get("drivingRulesEnabled")).toBe(true);
    expect(store.get("autopilotEnabled")).toBe(false);
    store.setState({ drivingRulesEnabled: false, autopilotEnabled: true });
    expect(store.get("drivingRulesEnabled")).toBe(false);
    expect(store.get("autopilotEnabled")).toBe(true);
    store.setState({ drivingRulesEnabled: true, autopilotEnabled: false });

    const globalSpy = vi.fn();
    const areaSpy = vi.fn();
    const unsubGlobal = store.subscribe(globalSpy);
    const unsubArea = store.subscribeKey("area", areaSpy);

    // 同値パッチでは通知されないこと
    const noChange = store.setState({ area: "shibuya" });
    expect(noChange).toEqual([]);
    expect(globalSpy).not.toHaveBeenCalled();
    expect(areaSpy).not.toHaveBeenCalled();

    // 複数キー変更で変更キーのみ通知されること
    const changed = store.setState({ area: "odaiba", weather: "rain" });
    expect(changed).toEqual(["area", "weather"]);
    expect(areaSpy).toHaveBeenCalledTimes(1);
    expect(areaSpy).toHaveBeenCalledWith("odaiba", "shibuya", store.getState());
    expect(globalSpy).toHaveBeenCalledTimes(1);
    expect(globalSpy).toHaveBeenCalledWith(store.getState(), ["area", "weather"]);

    // 個別購読解除と dispose 後は通知されないこと
    unsubArea();
    store.setState({ area: "shinjuku" });
    expect(areaSpy).toHaveBeenCalledTimes(1);
    expect(globalSpy).toHaveBeenCalledTimes(2);

    unsubGlobal();
    store.dispose();
    store.setState({ area: "tokyo" });
    expect(globalSpy).toHaveBeenCalledTimes(2);
  });
});
