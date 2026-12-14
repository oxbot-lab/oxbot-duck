// DRIVE（duck-onboard docs/protocol.md DRIVE 一节）：网页当遥控器。纯函数。
//
// 请求是这一刻"网页遥控器"的样子：站起、张嘴，按着哪个位置的动作，三个摇杆。板子把它换成遥控器的通道，
// 走同一套规矩（死区、限速、摇杆回中才能站起和做动作、0.25 秒没收到就停步、1 秒松力）。请求必须是 5 字节。
// 动作按位置点，不管那个动作有没有遥控器开关。
// 回复是一份 STATUS：谁在用舵机、状态、停止原因、姿态都在里面，当遥控器时不用另外读。

import type { DuckStatus } from '../../protocol/status';
import { decodeStatus, MODEL_SLOTS } from '../../protocol/status';

/** 请求偏移 0 的开关 */
export const DriveFlag = { ON: 1, MOUTH: 2 } as const;
export const DRIVE_FLAGS = 0x03;
/** 摇杆推到头 */
export const STICK_MAX = 100;
/** 遥控器的死区：摇杆不到 20% 不动（duck-onboard src/walker.c RC_DEADZONE） */
export const STICK_DEADZONE = 0.2;

export interface DriveInput {
  on: boolean;
  mouth: boolean;
  /** 按着哪个位置的动作（1–14）；0 是没按 */
  action: number;
  /** −1..1：往前、往左、逆时针 */
  forward: number;
  left: number;
  turn: number;
}

/** DRIVE 的回复：一份 STATUS */
export type DriveReply = DuckStatus;

const stick = (v: number): number => {
  const n = Math.round((Number.isFinite(v) ? v : 0) * STICK_MAX);
  return Math.max(-STICK_MAX, Math.min(STICK_MAX, n)) & 0xff;
};

export function encodeDrive(input: DriveInput): Uint8Array {
  const flags = (input.on ? DriveFlag.ON : 0) | (input.mouth ? DriveFlag.MOUTH : 0);
  return Uint8Array.of(flags, input.action, stick(input.forward), stick(input.left), stick(input.turn));
}

/** 板子收到的请求怎么读（模拟板子用）；不合规矩的是 null，板子回 BAD_REQUEST */
export function decodeDriveRequest(data: Uint8Array): DriveInput | null {
  if (data.length !== 5 || data[0]! & ~DRIVE_FLAGS || data[1]! >= MODEL_SLOTS) {
    return null;
  }
  const signed = (b: number) => (b << 24) >> 24;
  const [forward, left, turn] = [signed(data[2]!), signed(data[3]!), signed(data[4]!)];
  if ([forward, left, turn].some((v) => v < -STICK_MAX || v > STICK_MAX)) {
    return null;
  }
  const f = data[0]!;
  return {
    on: !!(f & DriveFlag.ON),
    mouth: !!(f & DriveFlag.MOUTH),
    action: data[1]!,
    forward: forward / STICK_MAX,
    left: left / STICK_MAX,
    turn: turn / STICK_MAX,
  };
}

export const decodeDrive = (data: Uint8Array): DriveReply => decodeStatus(data);

/** 三个摇杆都在死区里：站起要这样，参数要求回中的动作也要 */
export const sticksCentred = (s: Pick<DriveInput, 'forward' | 'left' | 'turn'>): boolean =>
  Math.abs(s.forward) < STICK_DEADZONE && Math.abs(s.left) < STICK_DEADZONE && Math.abs(s.turn) < STICK_DEADZONE;
