import { Doc, Figure, Table } from './Doc';
import { useDoc } from './useDoc';
import { common, type Pair } from './strings';

const vendor = 'https://www.yuexin-gz.com/76.html';
const photo = 'https://www.yuexin-gz.com/static/upload/image/20260829/1787969157179269.jpg';

const audioRows: readonly (readonly [string, ...Pair])[] = [
  ['5V / GND', '从主控板的稳压 5 V 取电并共地。背面蜂鸣器与灯带座标有 5V 和 G；GPS 座的供电脚标为 4V5。', 'Use regulated 5 V and common ground. The rear buzzer/LED socket has 5V and G pins. The GPS supply is marked 4V5.'],
  ['RX', '输入。接 AIO45 的 T7，接收播放、音量和停止命令。', 'Input from AIO45 T7 for playback, volume and stop commands.'],
  ['TX', '输出。接 AIO45 的 R7 后可读应答、播放状态、音量和文件数。', 'Output to AIO45 R7 for acknowledgements, playback state, volume and file counts.'],
  ['BUSY / LED', '播放忙信号与指示灯接口。Oxbot Duck 的串口控制不用这两脚。', 'Playback busy signal and LED connection. Oxbot Duck’s serial control uses neither.'],
  ['SPK / SPK', '板载功放的两个扬声器端子，喇叭两根线各接一端。', 'Amplified speaker output. Connect one speaker lead to each terminal.'],
  ['K1–K7 / GND', '另一侧的七路按键输入，接地触发。具体动作由模块的按键模式决定。', 'Seven switch inputs on the opposite edge. Short to ground to trigger. The configured key mode determines the action.'],
];

const copy = {
  architecture: [
    '文件和命令走哪条线',
    'How files and commands reach the board',
  ],
  files: [
    '写文件：电脑 → 音频板 USB → 板载 Flash。音频板挂载为约 4 MB 的盘。',
    'Files: computer → audio board USB → onboard flash. The board mounts as a roughly 4 MB drive.',
  ],
  playback: [
    '播放：配置器 → USB 或蓝牙 → AIO45 的 SOUND 命令 → GPS 座 UART7（9600 8N1）→ YX9100 解码与功放 → 喇叭。',
    'Playback: configurator → USB or Bluetooth → AIO45 SOUND command → GPS UART7 (9600 8N1) → YX9100 decoder and amplifier → speaker.',
  ],
  boardPhoto: [
    '悦欣 YX9100-16P 元件面，USB 口朝下',
    'Yuexin YX9100-16P, component side with USB at the bottom',
  ],
  interface: [
    '开发接口',
    'Developer interface',
  ],
  soundRequest: ['SOUND（21）接受空请求或四字节请求：命令、参数低字节、参数高字节、标志。标志 bit 0 交换收发脚，bit 1 省略校验，bit 2 请求应答，其余位为零。默认使用带校验帧，从 T7 发。', 'SOUND (21) accepts an empty request or four bytes: command, parameter low byte, parameter high byte, flags. Bit 0 swaps TX/RX, bit 1 omits the checksum, and bit 2 requests acknowledgement. Leave other bits clear. The default transmits a checksummed frame on T7.'],
  commands: ['常用播放器命令：0x0F 按文件夹和文件编号播放，0x06 设置音量（0–30），0x16 停止，0x0C 复位。0x42、0x43、0x49 分别查询播放状态、音量和板载 Flash 文件数。', 'Player commands: 0x0F plays by folder and file number, 0x06 sets volume (0–30), 0x16 stops, and 0x0C resets. Query playback state with 0x42, volume with 0x43 and onboard flash file count with 0x49.'],
  packet: [
    '主机先读 INFO 确认支持 SOUND。播放 01/001.MP3 时，SOUND 的四字节载荷为 0F 01 01 00，固件加上音频板帧头和校验。空载荷取回最多 32 字节；查询后约等 300 ms 再取。',
    'Read INFO to check SOUND availability. To play 01/001.MP3, send SOUND payload 0F 01 01 00. Firmware adds the audio frame header and checksum. An empty payload reads up to 32 received bytes. Allow about 300 ms after a query before reading.',
  ],
} as const;

export function AudioDevPage() {
  const { i, word } = useDoc();
  return <Doc chapter="audioDev">
    <h2>{copy.architecture[i]}</h2>
    <p>{copy.files[i]}</p>
    <p>{copy.playback[i]}</p>
    <Figure src={photo} caption={copy.boardPhoto[i]} source={vendor} />
    <Table head={[common.marking[i], common.connection[i]]} rows={audioRows.map(([pin, zh, english]) => [pin, word(zh, english)])} />
    <h2>{copy.interface[i]}</h2>
    <p>{copy.soundRequest[i]}</p>
    <p>{copy.commands[i]}</p>
    <p>{copy.packet[i]}</p>
    <pre><code>7E FF 06 0F 00 01 01 FE EA EF</code></pre>
  </Doc>;
}
