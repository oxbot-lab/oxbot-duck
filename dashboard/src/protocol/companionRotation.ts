// Quarter-turns clockwise in the RK3566 companion camera and ToF RPCs.
export type RotationDeg = 0 | 90 | 180 | 270;
export const DEFAULT_CAMERA_ROTATION: RotationDeg = 90;
export const DEFAULT_TOF_ROTATION: RotationDeg = 180;

export function normalizeRotation(deg: number | null | undefined, fallback: RotationDeg = DEFAULT_CAMERA_ROTATION): RotationDeg {
  if (typeof deg !== 'number' || !Number.isFinite(deg)) {
    return fallback;
  }
  const snapped = ((Math.round(deg) % 360) + 360) % 360;
  return snapped === 0 || snapped === 90 || snapped === 180 || snapped === 270 ? snapped : fallback;
}

export function nextRotation(deg: number | null | undefined): RotationDeg {
  return ((normalizeRotation(deg) + 90) % 360) as RotationDeg;
}
