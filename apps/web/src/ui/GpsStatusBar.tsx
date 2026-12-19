export interface GpsDisplayData {
  lat: number;
  lon: number;
  x: number;
  z: number;
  elevationTpM: number;
  headingDeg: number;
  compassLabel: string;
  roadName: string;
  sceneSummary?: string;
}

export interface GpsStatusBarProps {
  gps: GpsDisplayData;
  onCopy?: () => void;
}

/**
 * 現在地 GPS（WGS84緯度経度・ローカル3D座標・標高TP・コンパス方位）を描画する宣言的ステータスバー。
 */
export function GpsStatusBar({ gps, onCopy }: GpsStatusBarProps) {
  const latLonText = `${gps.lat.toFixed(5)}°N, ${gps.lon.toFixed(5)}°E`;
  const xyzText = `X: ${gps.x.toFixed(1)} · Z: ${gps.z.toFixed(1)} · TP +${gps.elevationTpM.toFixed(1)}m · ${gps.compassLabel} ${gps.headingDeg}°`;

  return (
    <div
      className="react-gps-status-bar"
      data-testid="react-gps-status-bar"
      title={gps.sceneSummary}
    >
      <span className="react-gps-latlon">{latLonText}</span>
      <span className="react-gps-xyz">{xyzText}</span>
      {gps.roadName ? <span className="react-gps-road">{gps.roadName}</span> : null}
      {onCopy ? (
        <button type="button" className="hud-btn" onClick={onCopy}>
          Share URL
        </button>
      ) : null}
    </div>
  );
}
