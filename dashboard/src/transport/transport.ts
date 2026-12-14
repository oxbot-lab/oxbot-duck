// 传输层：只负责搬字节。帧、请求、权限都不在这里。
//
// 两种真实的连接在固件里是两个不同的端点（duck-onboard src/main.c）：
// - usb：AT32 的 USB CDC 串口；
// - ble：板上蓝牙芯片（ESP32-C2）的透明串口，接 AIO45 的 UART1。
// 两个端点能用的命令完全一样。
// 演示用的模拟板子也实现这个接口，可以假装成任何一种端点。

export type Port = 'usb' | 'ble' | 'lan';

export interface TransportEvents {
  data(chunk: Uint8Array): void;
  /** 设备离开（拔线、蓝牙断开、板子重启进 DFU）或者被 close() 关掉 */
  closed(error?: unknown): void;
}

/**
 * RK3566 感知扩展网关通道：
 * - lan：经 HTTP POST /api/radxa/rpc 调用，且带 httpBase 供 MJPEG 视频流与音频回放直接加载；
 * - ble：经 BlueZ GATT 服务 ABF0 下的特征 ABF5（分片换行 JSON）调用，无 HTTP 流时 httpBase 为 null。
 */
export interface CompanionChannel {
  readonly kind: 'lan' | 'ble';
  readonly httpBase: string | null;
  call<T = unknown>(op: string, params?: Record<string, unknown>): Promise<T>;
}

export interface Transport {
  readonly port: Port;
  /** 演示模式的模拟板子 */
  readonly simulated: boolean;
  /** 给人看的设备名 */
  readonly name: string;
  start(events: TransportEvents): Promise<void>;
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  /** 板上蓝牙芯片自己的命令通道：只有蓝牙连接有（演示的蓝牙板子也有），USB 没有 */
  readonly chip?: ChipChannel;
  /** RK3566 感知扩展通道：局域网连接自带，蓝牙连接在 probeCompanion() 探测到 ABF5 后提供 */
  readonly companion?: CompanionChannel | null;
  /** 连接建立后按需探测是否挂载了 RK3566 感知扩展通道 */
  probeCompanion?(): Promise<CompanionChannel | null>;
}

/**
 * 板上蓝牙芯片（ESP32-C2）自己的命令通道：服务 ABF0 下的 ABF3（写）、ABF4（通知），和透传共用同一条蓝牙连接。
 * 这里只搬字节：长度前缀、protobuf、命令号由用它的模块编解码（modules/firmware/protocol.ts）。
 */
export interface ChipChannel {
  /** 开始收 ABF4 的通知（第一次调用时才去找 ABF3/ABF4、打开通知）；连接断开时调 events.closed */
  open(events: TransportEvents): Promise<void>;
  /** 写一条完整的请求：分成小段写 ABF3，和透传的写排同一个队列，一条请求的几段连着发 */
  write(bytes: Uint8Array): Promise<void>;
}
