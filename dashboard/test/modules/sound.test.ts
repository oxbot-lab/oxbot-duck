import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, test } from 'vitest';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { fileNameOf, TRACKS } from '../../src/modules/sound/tracks';
import { toHex } from '../../src/protocol/bytes';
import { Reply, Why } from '../../src/protocol/commands';
import { AudioCmd, audioFrame, parseAudioFrames, SoundFlag, soundRequest } from '../../src/modules/sound/protocol';
import { FakeDuck } from '../../src/sim/fakeDuck';
import type { SoundLink } from '../../src/modules/sound/flow';
import { queryAudioBoard, sendAudioCommand, soundLink } from '../../src/modules/sound/flow';
import type { SoundTarget } from '../../src/modules/sound/store';
import { changeVolume, flagsOf, playSound, queryBoard, stopSound, useSound, viewOf, VOLUME_SETTLE_MS } from '../../src/modules/sound/store';
import { ReplyError } from '../../src/protocol/errors';
import type { FakeSound } from '../../src/modules/sound/sim';
import { createSoundSim } from '../../src/modules/sound/sim';
import type { Port } from '../../src/transport/transport';
import type { Vector } from '../helpers';
import { bytesOf, fixture, flush } from '../helpers';
import type { Cues } from '../../src/protocol/motionCues';
import { CUE_TABLE_BYTES, cueMomentsOf, cuesRequest, CueSource, decodeCues, NO_CUES } from '../../src/protocol/motionCues';
import { MODEL_SLOTS } from '../../src/protocol/status';

const onboard = fixture<{ cues: Vector[] }>('duck-onboard-vectors.json');

describe('动作配音（SOUND 04、05）', () => {
  test('回复（226 字节）：键和值与 onboard.py decode_cues() 一样（它每个时刻给 3 个曲目号、0 补齐，这里去掉 0）', () => {
    expect(onboard.cues.length).toBe(4);
    for (const v of onboard.cues) {
      expect(bytesOf(v)).toHaveLength(CUE_TABLE_BYTES);
      const decoded = v.decoded as { source: number; cues: Record<string, number[]>[] };
      const want = { source: decoded.source, cues: decoded.cues.map((c) => Object.fromEntries(Object.entries(c).map(([m, t]) => [m, t.filter((n) => n !== 0)]))) };
      expect(decodeCues(bytesOf(v))).toEqual(want);
    }
    expect(CUE_TABLE_BYTES).toBe(226);
    expect(() => decodeCues(new Uint8Array(CUE_TABLE_BYTES - 1))).toThrow(/bytes/);
  });

  test('请求：04 读；05 加 15 个位置 × 5 个时刻 × 3 个曲目号，0 挪到后面、最多 3 个，走路模型那格总是 0', () => {
    expect([...cuesRequest.read()]).toEqual([4]);
    const cues: Cues[] = Array.from({ length: MODEL_SLOTS }, (_, slot) => ({ ...NO_CUES, start: [9 + slot], release: [95, 93] }));
    const save = cuesRequest.save(cues);
    expect(save).toHaveLength(CUE_TABLE_BYTES);
    expect([...save.subarray(0, 16)]).toEqual([5, ...new Array<number>(15).fill(0)]); // 走路模型
    expect([...save.subarray(16, 31)]).toEqual([10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 95, 93, 0]);
    expect(decodeCues(save).cues.slice(1)).toEqual(cues.slice(1));
    const packed = cuesRequest.save([NO_CUES, { ...NO_CUES, done: [0, 30, 0, 31, 32, 33] }]);
    expect([...packed.subarray(16 + 6, 16 + 9)]).toEqual([30, 31, 32]);
  });

  test('一个模型有哪几个时刻：开始、做完总有；张嘴的有嘴闭上；按住开关的有按住、松开', () => {
    expect(cueMomentsOf({ command: 1, mouth_steps: 0 })).toEqual(['start', 'done']);
    expect(cueMomentsOf({ command: 2, mouth_steps: 80 })).toEqual(['start', 'mouth', 'done']);
    expect(cueMomentsOf({ command: 3, mouth_steps: 0 })).toEqual(['start', 'done', 'hold', 'release']);
  });

  test('模拟板子：一开始是演示板子存着的，存了就是存的；走路模型那格、提示语音、重复的、中间空着的回 VALUE，上着力回 WALKING', async () => {
    const [handler] = createSoundSim();
    const duck = new FakeDuck({ port: 'usb', walking: false, latency: 'instant', clock: () => 0, handlers: [handler!] });
    const quiet: SessionListener = { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
    const session = new DuckSession(duck, quiet);
    await session.start();
    await flush();
    const sound = soundLink(session);
    const first = decodeCues(await sound(cuesRequest.read()));
    expect(first.source).toBe(CueSource.SAVED);
    // 啄地预设的三组混搭，按曲目号
    expect(first.cues[1]).toEqual({ ...NO_CUES, start: [38, 43, 29], mouth: [26, 48, 25], done: [24, 39, 30] });
    expect(first.cues[7]).toEqual(NO_CUES);
    const want = first.cues.map((c, slot) => (slot === 7 ? { ...c, start: [95, 12] } : c));
    const saved = decodeCues(await sound(cuesRequest.save(want)));
    expect(saved).toEqual({ source: CueSource.SAVED, cues: want });
    expect(decodeCues(await sound(cuesRequest.read()))).toEqual(saved);
    const start7 = 1 + 3 * 5 * 7; // 位置 7 开始的那 3 个字节
    for (const [where, tracks] of [
      [start7, [3, 0, 0]], // 提示语音，不是叫声
      [start7, [96, 0, 0]], // 没有这首
      [start7, [25, 25, 0]], // 重复
      [start7, [0, 25, 0]], // 0 要在后面
      [1, [25, 0, 0]], // 走路模型
    ] as const) {
      const bad = cuesRequest.save(want);
      bad.set(tracks, where);
      await expect(sound(bad)).rejects.toMatchObject({ why: Why.VALUE });
    }
    await session.close();
    const walking = new DuckSession(new FakeDuck({ port: 'ble', walking: true, latency: 'instant', clock: () => 0, handlers: createSoundSim() }), quiet);
    await walking.start();
    await flush();
    await expect(soundLink(walking)(cuesRequest.save(want))).rejects.toMatchObject({ why: Why.WALKING });
    await walking.close();
  });
});

describe('SOUND 的字节', () => {
  test('发给音频板的帧和 docs/protocol.md、厂家手册的例子一样', () => {
    expect(toHex(audioFrame(0x03, 1))).toBe('7eff0603000001fef7ef');
    // 手册 4.1.4：放 01 文件夹的 001
    expect(toHex(audioFrame(AudioCmd.PLAY_FILE, 0x0101))).toBe('7eff060f000101feeaef');
    expect(toHex(audioFrame(AudioCmd.VOLUME, 30))).toBe('7eff060600001efed7ef');
    expect(audioFrame(AudioCmd.PLAY_FILE, 0x0101, SoundFlag.NO_CHECKSUM)).toHaveLength(8);
    expect(audioFrame(AudioCmd.PLAY_FILE, 0x0101, SoundFlag.ACK)[4]).toBe(1);
  });

  test('请求：命令、参数（小端）、标志；放第 N 首是 0x0F、01 文件夹、文件 N', () => {
    expect([...soundRequest.play(7, SoundFlag.R7)]).toEqual([0x0f, 7, 0x01, 1]);
    expect([...soundRequest.play(255)]).toEqual([0x0f, 255, 0x01, 0]);
    expect([...soundRequest.volume(99)]).toEqual([0x06, 30, 0, 0]);
    expect([...soundRequest.stop()]).toEqual([0x16, 0, 0, 0]);
    expect(soundRequest.collect()).toHaveLength(0);
  });

  test('从音频板的字节里找帧：带不带校验都认，中间的杂字节跳过', () => {
    const bytes = Uint8Array.of(0x00, 0x7e, ...audioFrame(0x43, 20), 0x55, ...audioFrame(0x3f, 8, SoundFlag.NO_CHECKSUM));
    expect(parseAudioFrames(bytes)).toEqual([
      { command: 0x43, parameter: 20 },
      { command: 0x3f, parameter: 8 },
    ]);
    expect(parseAudioFrames(new Uint8Array(5))).toEqual([]);
  });
});

describe('模拟的音频板', () => {
  const sessions: DuckSession[] = [];
  const quiet: SessionListener = { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
  afterEach(async () => {
    for (const s of sessions.splice(0)) {
      await s.close();
    }
  });
  async function connect(port: Port, walking = false) {
    const [handler] = createSoundSim();
    const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => 0, handlers: [handler!] });
    const session = new DuckSession(duck, quiet);
    sessions.push(session);
    await session.start();
    await flush();
    return { duck, session, audio: (handler as FakeSound).board, sound: soundLink(session) };
  }

  test('蓝牙口、走路时都能放，查询有回答', async () => {
    const { duck, audio, sound } = await connect('ble', true);
    await sound(soundRequest.volume(12));
    await sound(soundRequest.play(10));
    expect(audio.volume).toBe(12);
    expect(audio.playing?.track).toBe(10);
    // 盘上没有的文件：音频板回"未找到指定的文件"（手册 3.3.4）
    await sound(soundRequest.collect());
    await sound(soundRequest.play(96));
    expect(parseAudioFrames(await sound(soundRequest.collect()))).toEqual([{ command: 0x40, parameter: 6 }]);
    await sound(soundRequest.collect());
    await sound(soundRequest.command(AudioCmd.Q_VOLUME));
    expect(parseAudioFrames(await sound(soundRequest.collect()))).toEqual([{ command: AudioCmd.Q_VOLUME, parameter: 12 }]);
    expect(duck.forbiddenSeen).toBe(0);
  });

  test('不认识的标志位回 BAD_REQUEST / VALUE，长度不对回 BAD_REQUEST / LENGTH', async () => {
    const { sound } = await connect('usb');
    await expect(sound(Uint8Array.of(3, 1, 0, 8))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    await expect(sound(Uint8Array.of(4, 1))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
  });

  test('三路连接播报可以独立调节，运动期间禁止保存', async () => {
    const { sound } = await connect('usb');
    expect(await sound(Uint8Array.of(2))).toEqual(Uint8Array.of(7));
    expect(await sound(Uint8Array.of(3, 5))).toEqual(Uint8Array.of(5));
    expect(await sound(Uint8Array.of(2))).toEqual(Uint8Array.of(5));
    await expect(sound(Uint8Array.of(3, 8))).rejects.toMatchObject({ why: Why.VALUE });
    const walking = await connect('ble', true);
    await expect(walking.sound(Uint8Array.of(3, 0))).rejects.toMatchObject({ why: Why.WALKING });
  });

  test('要了应答：发完取回音频板的 ACK；没要应答不取', async () => {
    const { sound } = await connect('usb');
    const noWait = { sleep: async () => {} };
    expect(await sendAudioCommand(sound, AudioCmd.VOLUME, 10, SoundFlag.ACK, noWait)).toBe(true);
    expect(await sendAudioCommand(sound, AudioCmd.STOP, 0, 0, noWait)).toBeNull();
  });

  test('查询音频板：每一项都问到、一行行交出来', async () => {
    const { sound } = await connect('ble');
    const seen: number[] = [];
    const rows = await queryAudioBoard(sound, (r) => seen.push(r.length), async () => {});
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    expect(rows.map((r) => [r.command, r.answers[0]?.parameter])).toEqual([
      [AudioCmd.Q_DEVICES, 8],
      [AudioCmd.Q_STATE, 0],
      [AudioCmd.Q_VOLUME, 30],
      [AudioCmd.Q_USB_FILES, 0],
      [AudioCmd.Q_TF_FILES, 0],
      [AudioCmd.Q_FLASH_FILES, 95],
    ]);
  });
});

describe('页面的状态（store.ts）：按钮按下去，状态怎么变', () => {
  const sessions: DuckSession[] = [];
  const quiet: SessionListener = { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
  afterEach(async () => {
    for (const s of sessions.splice(0)) {
      await s.close();
    }
  });
  let nextSession = 2000;
  /** 每个测试一个新的连接编号；记下发出的每条 SOUND */
  async function page() {
    const [handler] = createSoundSim();
    const duck = new FakeDuck({ port: 'usb', latency: 'instant', clock: () => 0, handlers: [handler!] });
    const session = new DuckSession(duck, quiet);
    sessions.push(session);
    await session.start();
    await flush();
    const sent: Uint8Array[] = [];
    const link: SoundLink = (payload) => {
      sent.push(payload);
      return soundLink(session)(payload);
    };
    const sessionId = (nextSession += 1);
    const target: SoundTarget = { link, sessionId, flags: 0, sleep: async () => {} };
    return { audio: (handler as FakeSound).board, sent, target, sessionId, view: () => viewOf(useSound.getState(), sessionId) };
  }

  test('放、停：记下最近发出的命令和发出去的帧；音频板照着做', async () => {
    const { audio, target, view } = await page();
    await playSound(target, 3);
    expect(view().sent).toMatchObject({ what: 'play', track: { track: 3 } });
    expect(toHex(view().sent!.frame)).toBe(toHex(audioFrame(AudioCmd.PLAY_FILE, 0x0103)));
    expect(audio.playing?.track).toBe(3);
    await stopSound(target);
    expect(view().sent).toMatchObject({ what: 'stop', track: null });
    expect(view().note).toBeNull();
  });

  test('两个排查开关：不带校验时帧短两字节；要应答时提示音频板应答了', async () => {
    const { target, view } = await page();
    await playSound({ ...target, flags: flagsOf(true, true) }, 1);
    expect(view().sent!.frame).toHaveLength(8);
    expect(view().note).toMatchObject({ tone: 'ok', key: 'sound.acked' });
  });

  test('出错变成提示：语音板忙不过来是黄的；板子回的别的失败按原因说；别的错是红的', async () => {
    const { target, view } = await page();
    await playSound({ ...target, link: () => Promise.reject(new ReplyError(Reply.NOT_NOW, Why.SOUND_FULL)) }, 1);
    expect(view().note).toEqual({ tone: 'warn', key: 'sound.busy' });
    await playSound({ ...target, link: () => Promise.reject(new ReplyError(Reply.NO_COMMAND, Why.ABSENT)) }, 1);
    expect(view().note).toEqual({ tone: 'error', key: 'sound.refused', reason: { status: Reply.NO_COMMAND, why: Why.ABSENT } });
    await stopSound({ ...target, link: () => Promise.reject(new Error('断了')) });
    expect(view().note).toMatchObject({ tone: 'error', key: 'sound.error' });
  });

  test('拖动音量：数字马上变；停下以后只发最后那个值', async () => {
    const { audio, sent, target, view } = await page();
    changeVolume(target, 5);
    changeVolume(target, 12);
    expect(view().volume).toBe(12);
    expect(sent).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, VOLUME_SETTLE_MS + 50));
    expect(sent.filter((p) => p[0] === AudioCmd.VOLUME).map((p) => p[1])).toEqual([12]);
    expect(audio.volume).toBe(12);
    expect(view().sent).toMatchObject({ what: 'volume', value: 12 });
  });

  test('查询：一行行交给页面；正在查时再按不起作用', async () => {
    const { sent, target, view } = await page();
    const shown: number[] = [];
    const querying = queryBoard(target, (rows) => shown.push(rows.length));
    expect(await queryBoard(target)).toBeNull();
    const rows = await querying;
    expect(view().note).toBeNull();
    expect(rows!.map((r) => r.command)).toEqual([AudioCmd.Q_DEVICES, AudioCmd.Q_STATE, AudioCmd.Q_VOLUME, AudioCmd.Q_USB_FILES, AudioCmd.Q_TF_FILES, AudioCmd.Q_FLASH_FILES]);
    expect(shown).toEqual([1, 2, 3, 4, 5, 6]);
    expect(sent.filter((p) => p[0] === AudioCmd.Q_DEVICES)).toHaveLength(1);
  });

  test('换了连接：看到的是初始的样子；旧连接上迟到的提示不写进来', async () => {
    const { target, sessionId } = await page();
    const slow = playSound({ ...target, flags: flagsOf(false, true) }, 1);
    const next = (nextSession += 1);
    changeVolume({ ...target, sessionId: next }, 7);
    await slow;
    expect(viewOf(useSound.getState(), sessionId).sent).toBeNull();
    expect(viewOf(useSound.getState(), next)).toMatchObject({ volume: 7, sent: null, note: null });
  });
});

describe('曲目表和随页面带的声音', () => {
  test('001～008 是系统提示，原来的八首移到 088～095', () => {
    expect(TRACKS.map((t) => t.track)).toEqual(Array.from({ length: 95 }, (_, i) => i + 1));
    expect(TRACKS.slice(0, 8).map((t) => t.name)).toEqual([
      'undervoltage_limp', 'servo_link_failed', 'bluetooth_connected', 'bluetooth_disconnected',
      'usb_connected', 'usb_disconnected', 'remote_connected', 'remote_disconnected',
    ]);
    expect(TRACKS.slice(87, 89).map((t) => t.name)).toEqual(['greet_a', 'inquire_a']);
  });

  test('public/sounds 里的文件大小和表一样', () => {
    for (const t of TRACKS) {
      expect(readFileSync(new URL(`../../public/sounds/${fileNameOf(t.track)}`, import.meta.url)).length, t.name).toBe(t.bytes);
    }
  });

  test('出厂音库与固件清单和文件指纹一致', () => {
    const catalog = JSON.parse(readFileSync(new URL('../../../firmware/sounds/factory-v1.json', import.meta.url), 'utf8'));
    const bundled = JSON.parse(readFileSync(new URL('../../src/modules/sound/factory-v1.json', import.meta.url), 'utf8'));
    expect(bundled).toEqual(catalog);
    for (const track of TRACKS) {
      const audio = readFileSync(new URL(`../../public/sounds/${fileNameOf(track.track)}`, import.meta.url));
      expect(createHash('sha256').update(audio).digest('hex'), track.name).toBe(track.sha256);
    }
  });
});
