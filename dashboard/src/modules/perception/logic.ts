// 头部感知模块（RK3566 扩展网关）的数据结构与纯计算逻辑（不引用 React，可在 Node 直接单测）。

export { DEFAULT_TOF_ROTATION, nextRotation, normalizeRotation, type RotationDeg } from '../../protocol/companionRotation';

export interface CompanionSystemInfo {
  companion?: string;
  hostname: string;
  kernel?: string;
  arch?: string;
  temp_c: number | null;
  cpu_mhz: number | null;
  npu_mhz: number | null;
  uptime_s?: number | null;
  ips: string[];
  wifi_available?: boolean;
  wifi_ssid: string | null;
  wifi_signal: number | null;
  http_port: number;
  ble_active: boolean;
  ble_name: string;
}

export interface CompanionUartInfo {
  port: string;
  baud: number;
  node_exists: boolean;
  connected: boolean;
  rtt_ms: number | null;
  requests_ok: number;
  requests_err: number;
}

export interface CompanionCameraInfo {
  bound: boolean;
  device: string;
  available: boolean;
  streaming: boolean;
  rotation?: number;
}

export interface TofFrameData {
  resolution: number;
  rotation?: number;
  distances_mm: number[];
  statuses: number[];
  nearest_mm: number | null;
  min_any_mm: number | null;
  obstacle_ahead: boolean;
  age_ms: number;
}

export interface CompanionTofStatus {
  bus: number;
  alive: boolean;
  detail: string;
  ranging: boolean;
  resolution: number;
  hz: number;
  rotation?: number;
  error: string | null;
  frame: TofFrameData | null;
}

export interface RecordingMeta {
  duration_s: number;
  rms_dbfs: number;
  peak_dbfs: number;
  size_bytes: number;
  recorded_at: number;
}

export interface CompanionAudioInfo {
  available?: boolean;
  card: string | null;
  sounds_dir: string;
  track_count: number;
  volume: number;
  muted: boolean;
  cue_follower: boolean;
  recording_busy: boolean;
  last_recording: RecordingMeta | null;
}

export interface CompanionHealth {
  system: CompanionSystemInfo;
  uart: CompanionUartInfo;
  camera: CompanionCameraInfo;
  tof: CompanionTofStatus;
  audio: CompanionAudioInfo;
}

export interface WifiNetworkItem {
  ssid: string;
  signal: number;
  security: string;
  active: boolean;
}

export type TofTone = 'invalid' | 'danger' | 'near' | 'mid' | 'far';

export const OBSTACLE_WARN_MM = 220;
export const MIN_VALID_TOF_MM = 100;
export const MAX_VALID_TOF_MM = 4000;

/** ST VL53L5CX ULD 有效回波状态码（含 30 cm 以上漫反射面的相位/一致性状态 4 与 13） */
const VALID_TOF_STATUSES: ReadonlySet<number> = new Set([4, 5, 6, 9, 10, 13]);

/** 滤除 < 100 mm 保护窗/保护膜近场串扰与无效状态码；其余有效回波用于热力图和近障检测 */
export function isValidTofZone(mm: number | undefined, status?: number): mm is number {
  if (typeof mm !== 'number' || !Number.isFinite(mm) || mm < MIN_VALID_TOF_MM || mm > MAX_VALID_TOF_MM) {
    return false;
  }
  if (typeof status === 'number' && !VALID_TOF_STATUSES.has(status)) {
    return false;
  }
  return true;
}

/** 按距离分五档色阶，供 CSS 类名渲染热力格 */
export function tofZoneTone(mm: number | undefined, status?: number): TofTone {
  if (!isValidTofZone(mm, status)) {
    return 'invalid';
  }
  if (mm <= OBSTACLE_WARN_MM) {
    return 'danger';
  }
  if (mm <= 550) {
    return 'near';
  }
  if (mm <= 1200) {
    return 'mid';
  }
  return 'far';
}

/** 提取正前方中心区域的最近障碍距离（毫米），优先使用网关已算好的中心最近值 */
export function forwardObstacleMm(tof: CompanionTofStatus | null | undefined): number | null {
  const frame = tof?.frame;
  if (!frame) {
    return null;
  }
  if (typeof frame.nearest_mm === 'number' && frame.nearest_mm >= MIN_VALID_TOF_MM) {
    return frame.nearest_mm;
  }
  const side = frame.resolution === 8 ? 8 : 4;
  const lo = side === 8 ? 2 : 1;
  const hi = side === 8 ? 5 : 2;
  let best: number | null = null;
  for (let r = lo; r <= hi; r++) {
    for (let c = lo; c <= hi; c++) {
      const idx = r * side + c;
      const d = frame.distances_mm[idx];
      const st = frame.statuses[idx];
      if (isValidTofZone(d, st) && (best === null || d < best)) {
        best = d;
      }
    }
  }
  return best;
}

export function formatCompanionHost(hostname: string | null | undefined): string {
  const clean = (hostname ?? '').trim().replace(/\.local\.?$/i, '');
  if (!clean || /^(?:radxa(?:-zero3)?|armbian|localhost|rk3566)$/i.test(clean)) {
    return 'Oxbot Duck';
  }
  const m = /^(?:oxbot-duck|oxduck|microduck)(?:-(.+))?$/i.exec(clean);
  if (m) {
    return m[1] ? `Oxbot Duck · ${m[1]}` : 'Oxbot Duck';
  }
  return clean;
}

export function companionStreamUrl(httpBase: string | null, token = 0): string | null {
  if (!httpBase) {
    return null;
  }
  return `${httpBase}/api/radxa/camera/stream.mjpg${token ? `?t=${token}` : ''}`;
}

export function companionSnapshotUrl(httpBase: string | null, token: number): string | null {
  if (!httpBase) {
    return null;
  }
  return `${httpBase}/api/radxa/camera/snapshot.jpg?w=1280&h=960&t=${token}`;
}

export function companionRecordingUrl(httpBase: string | null, recordedAt: number): string | null {
  if (!httpBase) {
    return null;
  }
  return `${httpBase}/api/radxa/audio/recording.wav?t=${recordedAt}`;
}
