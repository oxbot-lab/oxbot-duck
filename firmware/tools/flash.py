#!/usr/bin/env python3
"""Flash an Oxbot Duck firmware image over the AT32 ROM DFU loader (run with pyserial).

  flash.py IMAGE.bin [--port PORT]

If no DFU device is present but the board runs the duck firmware, it is asked to
restart into DFU first (BOOTLOADER, refused while torque is on), so the BOOT
button is only needed for other firmware. After flashing it waits for the
firmware to come back and prints its status.
"""
import argparse
import subprocess
import sys
import time
import types
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import onboard  # noqa: E402
from servo_bridge import BridgeError, BridgeStatusError, ProtocolError  # noqa: E402

DFU_ID = '2e3c:df11'
DFU_WAIT_S = 10.0
BACK_WAIT_S = 15.0


def dfu_present():
    out = subprocess.run(['dfu-util', '-l'], capture_output=True, text=True).stdout
    return DFU_ID in out


def wait_for(test, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if test():
            return True
        time.sleep(0.5)
    return False


def duck_port():
    try:
        return onboard.find_port()
    except SystemExit:
        return None


def enter_dfu(port):
    with onboard.connect(types.SimpleNamespace(port=port, baud=115200)) as client:
        try:
            client.request(onboard.BOOTLOADER, b'DFU!')
        except BridgeStatusError as exc:
            raise SystemExit(f'板子拒绝进 DFU：{exc.text}') from exc
        except ProtocolError as exc:  # a firmware with the old failure format refuses without a reason
            raise SystemExit('板子拒绝进 DFU，没说原因（板上是旧固件）：多半是机器鸭正在上力，先把 CH5 拨到关') from exc


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('image', type=Path)
    parser.add_argument('--port', help="the duck's USB port (found by name if omitted)")
    args = parser.parse_args()
    if not args.image.is_file():
        raise SystemExit(f'{args.image} 不存在：先编固件（cmake --build …）')
    if not dfu_present():
        port = args.port or duck_port()
        if port is None:
            raise SystemExit('没有找到 DFU 设备，也没有运行机器鸭固件的板子。'
                             '断电后按住 BOOT 插上 USB，再运行一次')
        print('让板子重启进 DFU …')
        enter_dfu(port)
        if not wait_for(dfu_present, DFU_WAIT_S):
            raise SystemExit(f'{DFU_WAIT_S:.0f} 秒内没有出现 DFU 设备。断电后按住 BOOT 插上 USB，再运行一次')
    print(f'刷入 {args.image}（{args.image.stat().st_size} 字节）')
    result = subprocess.run(['dfu-util', '-d', DFU_ID, '-a', '0', '-s', '0x08000000:leave', '-D', str(args.image)],
                            capture_output=True, text=True)
    if 'File downloaded successfully' not in result.stdout:
        sys.stdout.write(result.stdout[-2000:])
        sys.stderr.write(result.stderr[-2000:])
        raise SystemExit('dfu-util 失败')
    print('写入完成，等固件启动 …')
    if not wait_for(lambda: duck_port() is not None, BACK_WAIT_S):
        raise SystemExit('固件没有在 USB 上出现。AT32 的引导程序有时 leave 后不启动新固件：拔插一次 USB')
    time.sleep(1.0)
    try:
        with onboard.connect(types.SimpleNamespace(port=duck_port(), baud=115200)) as client:
            print(onboard.read_summary(client))
    except BridgeError as exc:
        print(f'读取状态失败：{exc}')


if __name__ == '__main__':
    main()
