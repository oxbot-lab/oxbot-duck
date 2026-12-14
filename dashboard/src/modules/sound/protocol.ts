// SOUND：给音频板发一条命令，或者取回它发来的字节。逐字节的说明在 duck-onboard docs/protocol.md 的 SOUND 一节。
//
// 音频板是 YX9100-16P，命令和 DFPlayer 一样，接 GPS 插座的 UART7（9600 8N1）。只有 AUDIO=1 编的固件有；
// USB 和蓝牙都能用，任何时候都能用（不碰舵机总线，走路时也行）。
// 放声音用 0x0F（按文件夹和文件名），不用 0x03：0x03 按文件拷进去的先后顺序编号，盘上删过东西以后新文件会插到空位里，
// 顺序就乱了；0x0F 找 01 文件夹里名字是 007.MP3 的那个文件（厂家手册 4.1.4）。
// 请求：空 = 只取回字节；4 字节 = 命令（u8）、参数（u16 小端）、标志（u8）。
// 回复：从上一次 SOUND 到这次之间音频板发来的字节，最多 32 个。

/** 常用命令和查询（DFPlayer 命令表） */
export const AudioCmd = {
  /** 按文件夹和文件名放：参数高字节是文件夹（01～99），低字节是文件（001～255） */
  PLAY_FILE: 0x0f,
  VOLUME: 0x06,
  RESET: 0x0c,
  STOP: 0x16,
  /** 音频板播完一首时自己发 */
  FINISHED_FLASH: 0x3e,
  Q_DEVICES: 0x3f,
  /** 应答（标志 bit2 要的那种） */
  ACK: 0x41,
  Q_STATE: 0x42,
  Q_VOLUME: 0x43,
  Q_USB_FILES: 0x47,
  Q_TF_FILES: 0x48,
  Q_FLASH_FILES: 0x49,
} as const;

/** 页面"查询音频板"依次发的查询，顺序和 tools/onboard.py sound query 一样 */
export const AUDIO_QUERIES = [AudioCmd.Q_DEVICES, AudioCmd.Q_STATE, AudioCmd.Q_VOLUME, AudioCmd.Q_USB_FILES, AudioCmd.Q_TF_FILES, AudioCmd.Q_FLASH_FILES] as const;

export const MAX_VOLUME = 30;
export const DEFAULT_VOLUME = 20;
export const LinkNotice = { Bluetooth: 1, USB: 2, Remote: 4 } as const;
export const ALL_LINK_NOTICES = LinkNotice.Bluetooth | LinkNotice.USB | LinkNotice.Remote;

/** 声音放在 01 文件夹 */
export const SOUND_FOLDER = 1;
/** 0x0F 一个文件夹里最多 255 个文件 */
export const MAX_FILE = 255;

/** 请求第 4 个字节的标志 */
export const SoundFlag = {
  /** 改从 R7 发（线接反时用） */
  R7: 1,
  /** 不带校验（8 字节的帧） */
  NO_CHECKSUM: 2,
  /** 要音频板应答（它回 0x41） */
  ACK: 4,
} as const;

export const soundRequest = {
  /** 不发命令，只取回音频板发来的字节 */
  collect: () => new Uint8Array(0),
  command: (command: number, parameter = 0, flags = 0) => {
    const out = new Uint8Array(4);
    out[0] = command;
    new DataView(out.buffer).setUint16(1, parameter & 0xffff, true);
    out[3] = flags;
    return out;
  },
  /** 放 01 文件夹里的第 track 个文件（01/NNN.MP3） */
  play: (track: number, flags = 0) => soundRequest.command(AudioCmd.PLAY_FILE, (SOUND_FOLDER << 8) | (track & 0xff), flags),
  volume: (level: number, flags = 0) => soundRequest.command(AudioCmd.VOLUME, Math.max(0, Math.min(MAX_VOLUME, Math.round(level))), flags),
  stop: (flags = 0) => soundRequest.command(AudioCmd.STOP, 0, flags),
};

/**
 * 固件经 UART7 发给音频板的帧：7E FF 06 命令 应答 参数高 参数低 [校验高 校验低] EF。
 * 校验是 FF、06、命令、应答、参数高、参数低之和取负（16 位）。页面显示"发出去的是什么"，模拟板子也用它。
 */
export function audioFrame(command: number, parameter: number, flags = 0): Uint8Array {
  const body = [0xff, 0x06, command & 0xff, flags & SoundFlag.ACK ? 1 : 0, (parameter >> 8) & 0xff, parameter & 0xff];
  if (flags & SoundFlag.NO_CHECKSUM) {
    return Uint8Array.of(0x7e, ...body, 0xef);
  }
  const sum = (-body.reduce((a, b) => a + b, 0)) & 0xffff;
  return Uint8Array.of(0x7e, ...body, sum >> 8, sum & 0xff, 0xef);
}

export interface AudioReply {
  command: number;
  parameter: number;
}

/** 音频板发来的字节里的每一帧（带不带校验都认），和 tools/onboard.py 的 sound_frames() 一样 */
export function parseAudioFrames(data: Uint8Array): AudioReply[] {
  const frames: AudioReply[] = [];
  let i = 0;
  while (i + 8 <= data.length) {
    if (data[i] === 0x7e && data[i + 1] === 0xff && data[i + 2] === 0x06) {
      const end = i + 9 < data.length && data[i + 9] === 0xef ? 9 : 7;
      if (data[i + end] === 0xef) {
        frames.push({ command: data[i + 3]!, parameter: (data[i + 5]! << 8) | data[i + 6]! });
        i += end + 1;
        continue;
      }
    }
    i += 1;
  }
  return frames;
}
