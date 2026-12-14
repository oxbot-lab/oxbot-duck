// 网站上提供的模型，按动作分组：一个动作可以有好几个，同一个动作里最新的排在最前面（页面上标"最新"）。
// 动作是模型库自己的分组，给人看的；固件只看模型文件头里的参数，哪个动作放哪个位置都行。
// 文件是 duck-onboard `cmake --build --preset host --target models` 从 policies/*.onnx 生成的
// build/models/<网络名>-int8-g32.bin，复制到 public/models/<id>.bin（id 是网络名的下划线换成连字符；进 git，跟网页一起部署）。
// 加一个模型：放进文件，在这里加一行（动作、名字、大小、CRC-32），新的加在同一个动作的最前面，别处不用改。
// 动作的顺序就是"安装 / 更新"装的顺序：走路，然后按默认装法的位置 1–6（啄地、前滚翻、起身、坐站、表情 Excited、表情 Shy），
// 这样装出来和固件默认的开关通道对得上（duck-onboard docs/protocol.md MODELS「默认装法」）。
// Giggle、Sassy、Proud、Hmph 和跳舞不在固件的默认装法里：文件是用 duck-onboard 的 tools/export_model.py 直接导出的，
// 参数同下面的 ACTION_PARAMS.giggle、ACTION_PARAMS.sassy、ACTION_PARAMS.proud、ACTION_PARAMS.hmph、ACTION_PARAMS.dance；依次装在表情 Shy 后面的空位置，没有默认的开关通道，在遥控器页配一个，网页上也能按。
// payloadCrc 是文件头里记的数据 CRC-32：下载到的文件不一样就拒绝安装。sha 是 ONNX 文件 sha256 的前 4 字节（文件头偏移 20）：
// 板上的模型是哪个网络按它认（同一个网络换了自检数据重新导出，数据的 CRC-32 会变，它不变）。板上装的就是模型库里的那一个，
// 要数据一样、参数也和导出时一样（ACTION_PARAMS）；只改了参数的（改好文件头再装一次）算用户自己的。

import type { Cues } from '../../protocol/motionCues';
import { NO_CUES } from '../../protocol/motionCues';
import type { ModelFile, ModelInfo, ModelParams } from './protocol';
import { Command, isWalkModel, ParamFlag, parseModelFile, SlotState, Trigger } from './protocol';

/** 模型库里的动作 */
export type ActionKey = 'walk' | 'pick' | 'roll' | 'getup' | 'sit' | 'expressive' | 'shy' | 'giggle' | 'sassy' | 'proud' | 'hmph' | 'dance';
export const LIBRARY_ACTIONS: readonly ActionKey[] = ['walk', 'pick', 'roll', 'getup', 'sit', 'expressive', 'shy', 'giggle', 'sassy', 'proud', 'hmph', 'dance'];

export interface LibraryEntry {
  /** 文件名：public/models/<id>.bin */
  id: string;
  action: ActionKey;
  /** 文件头里的名字 */
  name: string;
  bytes: number;
  payloadCrc: number;
  /** ONNX 文件 sha256 的前 4 字节 */
  sha: number;
}

export const LIBRARY: readonly LibraryEntry[] = [
  { id: 'walk-ox1120-8000', action: 'walk', name: 'walk walk_ox1120_8000', bytes: 229888, payloadCrc: 0x0c351820, sha: 0xdfe9ed12 },
  { id: 'pick-ox1120-7500', action: 'pick', name: 'pick pick_ox1120_7500', bytes: 229888, payloadCrc: 0x9d68de13, sha: 0x2e96c717 },
  { id: 'roll-ox1119-8000', action: 'roll', name: 'roll roll_ox1119_8000', bytes: 229888, payloadCrc: 0x8429dc8b, sha: 0xb39fc672 },
  { id: 'getup-ox1123-5750', action: 'getup', name: 'getup getup_ox1123_5750', bytes: 229888, payloadCrc: 0x64f02ac5, sha: 0x2d999cb6 },
  { id: 'sit-ox1119-4999', action: 'sit', name: 'sit sit_ox1119_4999', bytes: 229888, payloadCrc: 0xbf060a72, sha: 0x31825407 },
  { id: 'excited-ox1120-2250', action: 'expressive', name: 'expressive excited_ox1120_2250', bytes: 229888, payloadCrc: 0x43b60990, sha: 0xf5ce3d6a },
  { id: 'shy-ox1120-2750', action: 'shy', name: 'shy shy_ox1120_2750', bytes: 229888, payloadCrc: 0x24b730b3, sha: 0xbe3f07ec },
  { id: 'giggle-ox1126-2999', action: 'giggle', name: 'giggle giggle_ox1126_2999', bytes: 229888, payloadCrc: 0xa92af78b, sha: 0xa6a156a2 },
  { id: 'sassy-ox1125-2750', action: 'sassy', name: 'sassy sassy_ox1125_2750', bytes: 229888, payloadCrc: 0x32712789, sha: 0x00c15672 },
  // Proud 是 11-29 的缩颈版（颈往后 6.9°）；11-28 的原版（14.3°）2026-11-30 起不放了，只留最新的
  { id: 'proud-ox1129-2999', action: 'proud', name: 'proud proud_ox1129_2999', bytes: 229888, payloadCrc: 0x169ea83a, sha: 0xadd55736 },
  { id: 'hmph-ox1128-2999', action: 'hmph', name: 'hmph hmph_ox1128_2999', bytes: 229888, payloadCrc: 0x72d48201, sha: 0xb9153352 },
  { id: 'tremendous70-ox1128-6999', action: 'dance', name: 'dance tremendous70_ox1128_6999', bytes: 229888, payloadCrc: 0x38d63669, sha: 0x86d8a97a },
];

/**
 * 模型库里每个动作导出时的参数，和 duck-onboard tools/export_model.py 的 ACTIONS 一样（与默认的动作参数一致；
 * 手动做的都要摇杆先回中，不在参数里）；
 * Giggle 不在 ACTIONS 里，是照表情动作导出时改了时长、相位（`--action expressive --steps 125 --phase-steps 125`）；
 * Sassy 也不在，参数和 Shy 一样，照 Shy 导出（`--action shy`）；Proud 也不在，照表情动作导出（`--action expressive`）；
 * Hmph 也不在，参数和 Shy 一样，照 Shy 导出（`--action shy`）；跳舞也不在，照表情动作导出时改了时长、相位和倾斜限值
 * （`--action expressive --steps 913 --phase-steps 913 --tilt 40`）。
 * 模型库里的文件都是这样导出的；参数不一样的就不是模型库里的那一个。
 */
export const ACTION_PARAMS = {
  walk: { command: Command.STICKS, trigger: Trigger.HAND, flags: ParamFlag.FALL_RULE, tilt_deg: 25, steps: 0, min_steps: 0, phase_steps: 0, mouth_steps: 0, leg_alpha: 0.35, head_alpha: 0.45 },
  pick: { command: Command.PHASE, trigger: Trigger.HAND, flags: ParamFlag.FALL_RULE, tilt_deg: 55, steps: 180, min_steps: 0, phase_steps: 200, mouth_steps: 80, leg_alpha: 0.35, head_alpha: 0.45 },
  roll: { command: Command.ZERO, trigger: Trigger.HAND, flags: ParamFlag.ENDS_STOOD, tilt_deg: 0, steps: 250, min_steps: 95, phase_steps: 0, mouth_steps: 0, leg_alpha: 0.15, head_alpha: 0.15 },
  getup: { command: Command.ZERO, trigger: Trigger.FALL, flags: ParamFlag.ENDS_STOOD, tilt_deg: 0, steps: 0, min_steps: 0, phase_steps: 0, mouth_steps: 0, leg_alpha: 0.45, head_alpha: 0.45 },
  sit: { command: Command.HOLD, trigger: Trigger.HAND, flags: ParamFlag.ENDS_STOOD | ParamFlag.STOOD_KNEES, tilt_deg: 25, steps: 0, min_steps: 0, phase_steps: 0, mouth_steps: 0, leg_alpha: 0.35, head_alpha: 0.45 },
  expressive: { command: Command.PHASE, trigger: Trigger.HAND, flags: 0, tilt_deg: 25, steps: 150, min_steps: 0, phase_steps: 150, mouth_steps: 0, leg_alpha: 0.35, head_alpha: 0.45 },
  // 同 Excited，一遍 3.5 秒
  shy: { command: Command.PHASE, trigger: Trigger.HAND, flags: 0, tilt_deg: 25, steps: 175, min_steps: 0, phase_steps: 175, mouth_steps: 0, leg_alpha: 0.35, head_alpha: 0.45 },
  // 同 Shy，一遍 2.5 秒（125 拍）
  giggle: { command: Command.PHASE, trigger: Trigger.HAND, flags: 0, tilt_deg: 25, steps: 125, min_steps: 0, phase_steps: 125, mouth_steps: 0, leg_alpha: 0.35, head_alpha: 0.45 },
  // 同 Shy，一遍 3.5 秒（175 拍）
  sassy: { command: Command.PHASE, trigger: Trigger.HAND, flags: 0, tilt_deg: 25, steps: 175, min_steps: 0, phase_steps: 175, mouth_steps: 0, leg_alpha: 0.35, head_alpha: 0.45 },
  // 同 Excited，一遍 3.0 秒（150 拍）
  proud: { command: Command.PHASE, trigger: Trigger.HAND, flags: 0, tilt_deg: 25, steps: 150, min_steps: 0, phase_steps: 150, mouth_steps: 0, leg_alpha: 0.35, head_alpha: 0.45 },
  // 同 Shy，一遍 3.5 秒（175 拍）
  hmph: { command: Command.PHASE, trigger: Trigger.HAND, flags: 0, tilt_deg: 25, steps: 175, min_steps: 0, phase_steps: 175, mouth_steps: 0, leg_alpha: 0.35, head_alpha: 0.45 },
  // 同 Excited，一遍 18.26 秒（913 拍：18.25 秒按 20 毫秒一拍取整，同导入时的算法）。跳舞时机身往后仰、同时侧倾，参考动作最多倾斜 25.7°，
  // 照表情的 25° 会跳到一半松力；倾斜限值暂定 40°，还没定
  dance: { command: Command.PHASE, trigger: Trigger.HAND, flags: 0, tilt_deg: 40, steps: 913, min_steps: 0, phase_steps: 913, mouth_steps: 0, leg_alpha: 0.35, head_alpha: 0.45 },
} as const satisfies Record<ActionKey, ModelParams>;

/**
 * 模型库里每个动作推荐的配音：每个时刻最多三段叫声，按出厂音库的曲目号（sounds/factory-v1.json）。
 * 2026-11 的五个动作采用预设混搭（每个时刻三段不同情绪的轮着放，和 factory-v1.json 的 mixes 逐段一样，测试核对）；
 * 后来加的几个单独配置：Shy 三段低吟，Giggle、Sassy、Proud、Hmph 各是那一类唯一的一段；跳舞不配（音库里没有它的配乐）。
 * 从模型库装、这个模型还没设过时配上；声音页"按推荐填"填回它。配音和开关跟着模型走。走路模型没有。
 */
export const LIBRARY_CUES: Record<ActionKey, Cues> = {
  walk: NO_CUES,
  // pickStart 疑问 4、疑问 9、打招呼 6；pick 打招呼 3、受惊 5、打招呼 2；pickEnd 快速肯定、疑问 5、打招呼 7
  pick: { ...NO_CUES, start: [38, 43, 29], mouth: [26, 48, 25], done: [24, 39, 30] },
  roll: { ...NO_CUES, start: [13, 11, 20] }, // roll 不服、生气 2、否定 3
  getup: { ...NO_CUES, done: [23, 32, 41] }, // getup 肯定、打招呼 9、疑问 7
  sit: { ...NO_CUES, hold: [17, 22, 19], release: [27, 37, 35] }, // sit 嗯？、难过、否定 2；sitUp 打招呼 4、疑问 3、打招呼 12
  expressive: { ...NO_CUES, start: [15, 95, 16] }, // expressive 兴奋、大笑、不耐烦
  shy: { ...NO_CUES, start: [93, 74, 75] }, // 低吟 1、2、3
  giggle: { ...NO_CUES, start: [95] }, // 大笑
  sassy: { ...NO_CUES, start: [10] }, // 嘲讽
  proud: { ...NO_CUES, start: [23] }, // 肯定
  hmph: { ...NO_CUES, start: [13] }, // 不服
  dance: NO_CUES,
};

/**
 * 模型库里每个动作推荐的开关（遥控器的 CH 编号，0 是不用开关），从模型库装完、这个模型还没有开关时配上（通道被别的动作占了就不配）。
 * Shy 默认使用 CH9，Excited 使用 CH11。自动起身不占用开关。
 */
export const LIBRARY_CHANNELS: Record<ActionKey, number> = {
  walk: 0,
  pick: 7,
  roll: 10,
  getup: 0,
  sit: 6,
  expressive: 11,
  shy: 9,
  giggle: 0,
  sassy: 0,
  proud: 0,
  hmph: 0,
  dance: 0,
};

/** 两组参数一样（平滑系数按 float32 比：文件里存的是 float32） */
export function sameParams(a: ModelParams, b: ModelParams): boolean {
  return (
    a.command === b.command && a.trigger === b.trigger && a.flags === b.flags && a.tilt_deg === b.tilt_deg && a.steps === b.steps &&
    a.min_steps === b.min_steps && a.phase_steps === b.phase_steps && a.mouth_steps === b.mouth_steps &&
    Math.fround(a.leg_alpha) === Math.fround(b.leg_alpha) && Math.fround(a.head_alpha) === Math.fround(b.head_alpha)
  );
}

export const libraryUrl = (entry: LibraryEntry): string => `${import.meta.env.BASE_URL}models/${entry.id}.bin`;

/** 这个动作在模型库里的模型，最新的在最前 */
export const entriesOf = (action: ActionKey): LibraryEntry[] => LIBRARY.filter((entry) => entry.action === action);

/** 给人看的名字：文件头里的名字去掉开头的动作（"getup getup_ox1123_5750" → "getup_ox1123_5750"） */
export const displayName = (entry: LibraryEntry): string => entry.name.slice(entry.name.indexOf(' ') + 1);

export type LibraryProblem = ModelFile['problem'] | 'libraryMismatch';

/** 下载到的文件：先做文件检查，再核对大小、CRC-32、参数是不是模型库里记的 */
export function checkLibraryFile(entry: LibraryEntry, bytes: Uint8Array): Omit<ModelFile, 'problem'> & { problem: LibraryProblem } {
  const parsed = parseModelFile(bytes);
  const params = ACTION_PARAMS[entry.action];
  if (!parsed.problem && (bytes.length !== entry.bytes || parsed.payloadCrc !== entry.payloadCrc || !parsed.params || !sameParams(parsed.params, params))) {
    return { ...parsed, problem: 'libraryMismatch' };
  }
  return parsed;
}

/** 板上这个位置的网络是模型库里的哪一个（按 ONNX 的指纹认，不管参数改没改过、是哪一次导出的） */
export function libraryNetworkFor(info: ModelInfo | undefined): LibraryEntry | null {
  if (!info || info.slot_state !== SlotState.HAS_MODEL) {
    return null;
  }
  const walk = isWalkModel(info);
  return LIBRARY.find((m) => m.sha === info.onnx_sha && (m.action === 'walk') === walk) ?? null;
}

/** 板上这个位置装的就是模型库里的哪一个：同一个文件（数据的 CRC-32 一样），参数也和导出时一样 */
export function libraryEntryFor(info: ModelInfo | undefined): LibraryEntry | null {
  const entry = libraryNetworkFor(info);
  return entry && info && info.payload_crc === entry.payloadCrc && sameParams(info, ACTION_PARAMS[entry.action]) ? entry : null;
}

/**
 * 模型库里的网络、参数也没改过，只是以前导出的文件（自检数据不一样，旧版导出器的自检算法不同）：
 * 当它是旧版本，装模型库的文件把它换掉。
 */
export function libraryStaleFor(info: ModelInfo | undefined): LibraryEntry | null {
  const entry = libraryNetworkFor(info);
  return entry && info && info.payload_crc !== entry.payloadCrc && sameParams(info, ACTION_PARAMS[entry.action]) ? entry : null;
}
