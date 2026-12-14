import { Link } from 'react-router';
import { Doc, Table } from './Doc';
import { useDoc } from './useDoc';
import { chapters, common, type Pair } from './strings';

// 顺序从元件面 USB 端的 5V 开始，沿电源侧排针往另一端读。
const headerRows: readonly (readonly [string, ...Pair])[] = [
  ['5V', '音频板电源输入，接稳压 5 V。', 'Audio supply input from regulated 5 V.'],
  ['GND', '电源地，与 AIO45 共地。', 'Power return and common ground with AIO45.'],
  ['RX', '接主控板 T7/PB4，接收播放命令。', 'Connected to main board T7/PB4 for playback commands.'],
  ['TX', '接上主控板 R7/PB3 时回传播放状态；不接也能播放。', 'When wired to main board R7/PB3, returns playback status; playback works without it.'],
  ['BUSY', '没接，可以用来检测是否正在播放。', 'Not connected. Can sense whether a sound is playing.'],
  ['LED', '没接，留给音频板的指示灯。', 'Not connected. Reserved for the audio board’s indicator LED.'],
  ['SPK', '已接扬声器的一根线。', 'Connected to one speaker lead.'],
  ['SPK', '已接同一扬声器的另一根线。', 'Connected to the other lead of the same speaker.'],
];

const copy = {
  header: ['音频板电源侧 · 8 针排针', 'Audio board · eight-pin power-side header'],
  headerView: ['元件面朝上，USB 口朝下。从右下角的 5V 起沿排针向上读。左侧的 K1–K7 和 GND 是另一排焊孔。', 'With the component side up and USB at the bottom, read upwards from 5V at the lower right. K1–K7 and GND are on the opposite row of pads.'],
  first: [
    '第一次播放',
    'First playback',
  ],
  write: [
    '断开音频板和机身的接线，把音频板自己的 USB 接到电脑。在“写入音频板”里选择盘的根目录，看过要删的文件后写入，写完推出。',
    'Disconnect the audio board from Oxbot Duck and plug its own USB into the computer. In Write the audio board, choose the drive root, review the files to be removed, write, then eject.',
  ],
  writer: [
    '写入音频板',
    'Write the audio board',
  ],
  reconnect: [
    '断电接回音频板，检查 5 V、共地、T7 → RX 和喇叭。连接 Oxbot Duck，在“外接设备”页确认 GPS 插座现在的用途是“音频板”。要改的话先松力，保存后重启主控板。',
    'Reconnect with power off. Check 5 V, shared ground, T7 → RX and the speaker. Connect Oxbot Duck and, on the Peripherals page, check the GPS connector is used for the audio board. To change it, go limp first, save and restart the main board.',
  ],
  gps: [
    '外接设备',
    'Peripherals',
  ],
  play: [
    '在“声音”页按编号播放 1，应听到 01/001.MP3。页面上的曲目清单是随页面带的声音，实际放的是盘上的文件。',
    'On the Sound page, play number 1 to hear 01/001.MP3. The list on the page shows the bundled sounds; what plays is whatever is on the drive.',
  ],
  sound: [
    '声音',
    'Sound',
  ],
  addTrack: [
    '增加自己的声音',
    'Add a custom sound',
  ],
  addSteps: [
    '先备份盘上的声音，再把 01/088.MP3 拷进音频板的盘，推出、接回后按编号播放 88。01 文件夹能放 001–255。再用“写入音频板”时，自己加的文件会列在要删的文件里。',
    'Back up the sounds on the drive, then copy 01/088.MP3 onto the audio board’s drive. Eject, reconnect and play number 88. Folder 01 takes numbers 001–255. Running Write the audio board again lists your own files for removal.',
  ],
  status: [
    '读取音频板状态',
    'Read audio status',
  ],
  statusSteps: [
    '要查询播放状态，把音频板的 TX 接到 R7/PB3，共地。上电播放以后，在“声音 → 排查”查询音量和播放状态。有应答却没声音，检查文件编号、音量和 SPK 两端。',
    'To query playback status, wire the audio board’s TX to R7/PB3, with shared ground. Power up, play a sound and query volume and state under Sound → Troubleshooting. If commands are acknowledged yet silent, check the file number, volume and both SPK terminals.',
  ],
  computer: [
    '接入开发板',
    'Connect a dev board',
  ],
  computerSteps: [
    '用 USB 或蓝牙连接 Oxbot Duck，松力后在“外接设备”页把 GPS 插座设为“开发板”，选 115200 并保存。断电，拔掉音频板的串口线，再把 T7 接开发板 RX、R7 接开发板 TX，共地，用 3.3 V TTL。重新上电，从开发板以相同波特率、8N1 读取 INFO。要同时放声音，让音频板占着 UART7，开发板改接主控板的 USB。',
    'Over USB or Bluetooth, connect Oxbot Duck, go limp, set the GPS connector to Dev board on the Peripherals page, choose 115200 and save. Power off and disconnect the audio board’s UART. Connect T7 to the dev board’s RX and R7 to its TX, share ground and use 3.3 V TTL. Power up and read INFO at the same baud rate, 8N1. To play sounds at the same time, keep UART7 on the audio board and connect the dev board to the main board’s USB.',
  ],
  ownProgram: [
    '怎么读 INFO、自己写程序和主控板通信，见',
    'Reading INFO and writing your own program for the main board:',
  ],
} as const;

export function DevGuidePage() {
  const { i, word, prefix } = useDoc();
  return <Doc chapter="devGuide">
    <h2>{copy.header[i]}</h2>
    <p>{copy.headerView[i]}</p>
    <Table head={[common.marking[i], common.connection[i]]} rows={headerRows.map(([pin, zh, english]) => [pin, word(zh, english)])} />
    <h2>{copy.first[i]}</h2>
    <ol>
      <li>{copy.write[i]} <Link to="/tool/audioBoard">{copy.writer[i]}</Link></li>
      <li>{copy.reconnect[i]} <Link to="/auxPort">{copy.gps[i]}</Link></li>
      <li>{copy.play[i]} <Link to="/sound">{copy.sound[i]}</Link></li>
    </ol>
    <h2>{copy.addTrack[i]}</h2>
    <p>{copy.addSteps[i]}</p>
    <h2>{copy.status[i]}</h2>
    <p>{copy.statusSteps[i]}</p>
    <h2>{copy.computer[i]}</h2>
    <p>{copy.computerSteps[i]}</p>
    <p>{copy.ownProgram[i]} <Link to={prefix + 'hostProtocol'}>{chapters.hostProtocol[i]}</Link></p>
  </Doc>;
}
