// 桥接协议的客户端：一问一答，规则和 duck-onboard tools/servo_bridge.py 的 BridgeClient 相同。
//
// - 同一时间只有一个请求在等回复，后来的排队。蓝牙口必须这样：板子发送队列放不下最长的回复时会先不读手机发来的字节
//   （docs/protocol.md 蓝牙一节"一次发一条请求、等到回复再发下一条"）。
// - 回复按 seq 配对，seq 对不上的（超时请求迟到的回复）丢掉。不自动重发：重发 DISARM 以外的命令可能做两次。
// - urgent 的请求（松力）排到队首，当前这条回来或超时后马上发。
//
// 不碰任何浏览器 API：字节从哪来、往哪写由调用方给，所以 USB、蓝牙、演示用的模拟板子共用这一份。

import type { Opcode } from '../protocol/commands';
import { ClosedError, replyData, TimeoutError } from '../protocol/errors';
import type { Frame } from '../protocol/frame';
import { encodeFrame, FrameDecoder } from '../protocol/frame';

export type WriteBytes = (bytes: Uint8Array) => Promise<void>;

export interface RequestOptions {
  timeoutMs?: number;
  /** 排到队首（松力用） */
  urgent?: boolean;
}

export interface LinkStats {
  requests: number;
  timeouts: number;
  /** 最近一次请求从写出到收到回复的时间 */
  lastRttMs: number | null;
  crcErrors: number;
  discardedBytes: number;
}

interface Job {
  opcode: Opcode;
  payload: Uint8Array;
  timeoutMs: number;
  resolve(data: Uint8Array): void;
  reject(error: unknown): void;
}

interface Pending {
  seq: number;
  resolve(frame: Frame): void;
}

export class BridgeClient {
  private readonly decoder = new FrameDecoder();
  private readonly queue: Job[] = [];
  private pending: Pending | null = null;
  private pendingReject: ((error: unknown) => void) | null = null;
  private running = false;
  private seq = 0;
  private closed = false;
  private requests = 0;
  private timeouts = 0;
  private lastRttMs: number | null = null;

  constructor(
    private readonly write: WriteBytes,
    private readonly defaultTimeoutMs: number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  get stats(): LinkStats {
    return {
      requests: this.requests,
      timeouts: this.timeouts,
      lastRttMs: this.lastRttMs,
      crcErrors: this.decoder.crcErrors,
      discardedBytes: this.decoder.discardedBytes,
    };
  }

  /** 传输层收到的字节，按到达顺序原样交进来 */
  feed(chunk: Uint8Array): void {
    for (const frame of this.decoder.feed(chunk)) {
      const p = this.pending;
      if (p && frame.seq === p.seq) {
        this.pending = null;
        p.resolve(frame);
      }
    }
  }

  /** 发一个请求，返回状态码后面的数据；状态码不是 0 时抛 ReplyError（带着类别和原因） */
  request(opcode: Opcode, payload: Uint8Array = new Uint8Array(), options: RequestOptions = {}): Promise<Uint8Array> {
    if (this.closed) {
      return Promise.reject(new ClosedError());
    }
    return new Promise((resolve, reject) => {
      const job: Job = { opcode, payload, timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs, resolve, reject };
      if (options.urgent) {
        this.queue.unshift(job);
      } else {
        this.queue.push(job);
      }
      void this.pump();
    });
  }

  /** 结束：正在等的和排队的请求都以 ClosedError 失败 */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.pending = null;
    this.pendingReject?.(new ClosedError());
    this.pendingReject = null;
    for (const job of this.queue.splice(0)) {
      job.reject(new ClosedError());
    }
  }

  private async pump(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      for (let job = this.queue.shift(); job && !this.closed; job = this.queue.shift()) {
        try {
          job.resolve(await this.transact(job));
        } catch (error) {
          job.reject(error);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async transact(job: Job): Promise<Uint8Array> {
    if (this.closed) {
      throw new ClosedError();
    }
    this.seq = (this.seq + 1) & 0xffff;
    const seq = this.seq;
    const crcBefore = this.decoder.crcErrors;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply = new Promise<Frame>((resolve, reject) => {
      this.pending = { seq, resolve };
      this.pendingReject = reject;
      timer = setTimeout(() => {
        this.timeouts += 1;
        reject(new TimeoutError(job.timeoutMs, this.decoder.crcErrors > crcBefore));
      }, job.timeoutMs);
    });
    // close() 可能在写出之前就让它失败，不能变成未处理的 rejection
    reply.catch(() => {});
    try {
      this.requests += 1;
      const sentAt = this.now();
      await this.write(encodeFrame(job.opcode, seq, job.payload));
      const frame = await reply;
      this.lastRttMs = this.now() - sentAt;
      return replyData(job.opcode, frame);
    } finally {
      clearTimeout(timer);
      if (this.pending?.seq === seq) {
        this.pending = null;
      }
      this.pendingReject = null;
    }
  }
}
