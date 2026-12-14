import { Reply, replyName, replyOpcode, Why, whyName } from './commands';
import type { Frame } from './frame';

/** 收到的字节不符合协议：长度、版本、保留字节不对 */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/**
 * 板子回了失败：status 是哪一类（Reply），why 是原因（Why）。
 * 页面认识原因就按原因说话，不认识（固件比网页新）就按类别说（i18n 的 whyText）。
 * data 是原因后面的字节：只有 EXCHANGE 带，是失败前已经收到的舵机字节。
 */
export class ReplyError extends Error {
  constructor(
    readonly status: number,
    readonly why: number,
    readonly data: Uint8Array = new Uint8Array(),
  ) {
    super(`${replyName(status)} / ${whyName(why)}`);
    this.name = 'ReplyError';
  }
}

/** 板子回的失败里页面要说的那两样：哪一类、原因。页面用 useT 的 why() 说成一句话 */
export interface BoardReason {
  status: number;
  why: number;
}

export const reasonOf = (error: ReplyError): BoardReason => ({ status: error.status, why: error.why });

/** 是不是板子回的这个原因 */
export const failedWith = (error: unknown, ...reasons: number[]): error is ReplyError => error instanceof ReplyError && reasons.includes(error.why);

/**
 * 过一会儿自己就会好的"现在不行"：片外 Flash 在忙（FLASH_BUSY：正在擦除，或者正在后台把模型读回 SRAM）。
 * 别的（机器鸭上着力、别的连接占着舵机、标定在采样……）等也没用，马上把原因交给页面去说。
 */
export const clearsSoon = (error: unknown): boolean => failedWith(error, Why.FLASH_BUSY);

export class TimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    readonly sawCorruptFrame: boolean,
  ) {
    super(`no reply within ${timeoutMs} ms${sawCorruptFrame ? ' (saw a corrupt frame)' : ''}`);
    this.name = 'TimeoutError';
  }
}

export class ClosedError extends Error {
  constructor() {
    super('link closed');
    this.name = 'ClosedError';
  }
}

/** 回复帧里状态码后面的数据；状态码不是 OK 时抛 ReplyError（带着类别和原因） */
export function replyData(opcode: number, frame: Frame): Uint8Array {
  if (frame.opcode !== replyOpcode(opcode)) {
    throw new ProtocolError(`reply opcode ${frame.opcode}, expected ${replyOpcode(opcode)}`);
  }
  if (frame.payload.length === 0) {
    throw new ProtocolError('reply is missing its status byte');
  }
  const status = frame.payload[0]!;
  if (status === Reply.OK) {
    return frame.payload.slice(1);
  }
  // 失败固定是两个字节：哪一类、原因；只有 EXCHANGE 后面还接着已经收到的舵机字节
  if (frame.payload.length < 2) {
    throw new ProtocolError(`failure reply (status ${status}) is missing its reason byte`);
  }
  throw new ReplyError(status, frame.payload[1]!, frame.payload.slice(2));
}

/**
 * 一次失败里页面要说的那一样（i18n 的 useT().failure() 说成一句话）：主控板回的原因、没有回复、连接断了；
 * 别的（代码出错、浏览器报的错）给原文。别在页面上直接 String(error)：没回复会显示成英文的 "TimeoutError: …"
 */
export type Failure = { reason: BoardReason } | { lost: 'timeout' | 'closed' } | { detail: string };

export function failureOf(error: unknown): Failure {
  if (error instanceof ReplyError) {
    return { reason: reasonOf(error) };
  }
  if (error instanceof TimeoutError || error instanceof ClosedError) {
    return { lost: error instanceof TimeoutError ? 'timeout' : 'closed' };
  }
  return { detail: error instanceof Error ? error.message : String(error) };
}
