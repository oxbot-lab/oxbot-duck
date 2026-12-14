import { Doc, Figure, Table } from './Doc';
import { useDoc } from './useDoc';
import type { Pair } from './strings';

const manual = 'https://www.oxbot.cn/FLOW-AIOInstructions.html';
const images = 'https://www.oxbot.cn/static/image/flow-aio-manual/';

const pinRows: readonly (readonly [string, string, ...Pair])[] = [
  ['T7 / R7', 'PB4 / PB3', 'GPS 座 UART7，3.3 V 逻辑，主控板发 / 收。音频板与开发板共用，开机时选择一种用途。', 'GPS UART7, 3.3 V logic, main board TX / RX. Audio and dev-board modes share this port and are selected at boot.'],
  ['SCL / SDA', 'PB10 / PH3', 'GPS 座的 I²C2 引脚。原厂用于罗盘，Oxbot Duck 固件没有这个接口的传感器驱动。', 'GPS I²C2 pins for the stock compass connection. Oxbot Duck firmware has no sensor driver for this connector.'],
  ['G / 4V5', '—', 'GPS 座的地与电源。音频板另取 5 V。', 'GPS ground and supply. Power the audio board from a separate 5 V rail.'],
  ['5V / G', '—', '背面灯带与蜂鸣器座的稳压电源和地。正面图传座的 Vv 可由跳线改为电池电压，取电前须核对。', 'Regulated power and ground on the rear LED/buzzer socket. The front VTX socket’s Vv can be switched to battery voltage by jumper. Check before using it for power.'],
  ['T2', 'PA8', '正面图传排线座旁的焊盘。USART2 半双工，1 Mbaud，一根信号线收发舵机数据。', 'Pad beside the front VTX socket. USART2 half duplex at 1 Mbaud carries servo data in both directions on one wire.'],
  ['DM / DP', 'PA11 / PA12', '主控板 USB 数据负 / 正，配置器经它和主控板通信。', 'Main board USB D− / D+ for the configurator link.'],
  ['USART1 TX / RX', 'PA9 / PA10', '板内蓝牙芯片，主控板发 / 收，115200 8N1。', 'Onboard Bluetooth chip, main board TX / RX at 115200 8N1.'],
  ['UART4 RX / TX', 'PH2 / PA0', '板载 ELRS。PH2 收 CRSF，PA0 仅在对频时发命令。', 'Onboard ELRS. PH2 receives CRSF. PA0 transmits the bind command when requested.'],
  ['SPI1 SCK / MISO / MOSI / CS', 'PA5 / PA6 / PA7 / PC14', '板内 ICM-42688-P 惯性传感器总线。', 'Internal bus for the ICM-42688-P IMU.'],
  ['SPI2 SCK / MISO / MOSI / CS', 'PB13 / PB14 / PB15 / PC13', '板内存储芯片 W25Q64，存模型和设置。', 'Internal W25Q64 storage chip for models and settings.'],
  ['LED0', 'PB5', '固件心跳灯，板内占用。', 'Onboard firmware heartbeat LED.'],
];

const copy = {
  controller: ['Flow AIO45 · Oxbot Duck 固件的引脚分配', 'Flow AIO45 · Oxbot Duck firmware pin assignments'],
  orientation: [
    '先按原厂正反面图找到插座，再查下表。收发方向以主控板为准。点图片看原图。',
    'Locate the connector on the manufacturer’s front and back views, then consult the table. TX and RX are relative to the main board. Open any image for full resolution.',
  ],
  front: [
    '正面 · 图传座与 T2',
    'Front · VTX socket and T2',
  ],
  back: [
    '背面 · GPS 排线座',
    'Back · GPS connector',
  ],
  gpsOrder: [
    '按上方背面图，从上到下为 SCL、SDA、T7、R7、G、4V5。以板上插座为观察对象；面对线束插头时要重新确认方向。',
    'In the back view above, top to bottom is SCL, SDA, T7, R7, G, 4V5. This view shows the board socket. Check orientation again when looking into the cable plug.',
  ],
  expansion: ['哪些接口可以扩展？', 'Which interfaces can I extend?'],
  ready: ['现有固件可直接用：USB 可接电脑或开发板。GPS 座的 T7/R7 可切换为开发板串口；切换会占用音频板的同一个 UART7。', 'Available with existing firmware: USB accepts a PC or a dev board. The GPS T7/R7 pair can be reassigned to a dev board, taking over the audio board’s UART7.'],
  spare: ['需要开发驱动：GPS 座的 SCL/PB10、SDA/PH3 已引出，Oxbot Duck 固件没有启用 I²C2。扩展 I²C 外设前，需核实板上同总线器件、地址、上拉和电平，再添加驱动。', 'Requires a driver: GPS SCL/PB10 and SDA/PH3 expose I²C2. Oxbot Duck firmware does not enable it. Check devices sharing the bus, addresses, pull-ups and logic levels before adding a peripheral driver.'],
  occupied: ['已占用：T2 驱动舵机总线，UART4 接 ELRS，USART1 接蓝牙，SPI1 接惯性传感器，SPI2 接存储芯片，PB5 驱动心跳灯。具体管脚见表。', 'Allocated: T2 drives the servo bus, UART4 serves ELRS, USART1 serves Bluetooth, SPI1 serves the IMU, SPI2 serves the storage chip and PB5 drives the heartbeat LED. See the pin mapping below.'],
  signal: [
    '丝印或信号',
    'Marking or signal',
  ],
  allocation: [
    '用途与占用',
    'Function and allocation',
  ],
  diagrams: [
    '原厂外设与 GPS 接线图',
    'Manufacturer peripheral and GPS wiring diagrams',
  ],
  overview: [
    '飞控外设总览',
    'Flight controller peripheral overview',
  ],
  sixWire: [
    '六线 GPS 与罗盘',
    'Six-wire GPS and compass',
  ],
  fourWire: [
    '四线 GPS',
    'Four-wire GPS',
  ],
} as const;

export function Aio45PinsPage() {
  const { en, i, word } = useDoc();
  /** 原厂说明里的图，中英文各一张 */
  const image = (name: string) => images + name + (en ? '-en.png' : '-cn.png');
  return <Doc chapter="aio45Pins">
    <h2>{copy.controller[i]}</h2>
    <p>{copy.orientation[i]}</p>
    <div className="doc-figures">
      <Figure src={image('3-2')} caption={copy.front[i]} source={manual + '#sec-3-2'} />
      <Figure src={images + (en ? 'image14.png' : 'image13.png')} caption={copy.back[i]} source={manual + '#sec-3-2'} />
    </div>
    <p>{copy.gpsOrder[i]}</p>
    <h3>{copy.expansion[i]}</h3>
    <ul><li>{copy.ready[i]}</li><li>{copy.spare[i]}</li><li>{copy.occupied[i]}</li></ul>
    <Table head={[copy.signal[i], 'MCU', copy.allocation[i]]} rows={pinRows.map(([pin, mcu, zh, english]) => [pin, mcu, word(zh, english)])} />
    <details>
      <summary>{copy.diagrams[i]}</summary>
      <Figure src={image('3-1-2')} caption={copy.overview[i]} source={manual + '#sec-3-1'} />
      <Figure src={image('3-7-1-1')} caption={copy.fourWire[i]} source={manual + '#sec-3-7'} />
      <Figure src={image('3-7-1-2')} caption={copy.sixWire[i]} source={manual + '#sec-3-7'} />
    </details>
  </Doc>;
}
