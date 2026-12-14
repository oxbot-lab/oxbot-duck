#!/usr/bin/env python3
"""Thermal test for the Radxa ZERO 3W (RK3566): idle -> full load -> cooldown.

Logs one CSV row per second and writes a JSON summary at the end. Start it
detached, so a dropped SSH/WiFi session does not stop the test:

  cd ~/duck/thermal
  # load A, CPU only (normal user is enough)
  setsid -f nohup python3 thermal_test.py --label bare --note "no fan, no heatsink" > runs/bare.out 2>&1 < /dev/null
  # load B, CPU + NPU: sudo, because the NPU busy % is only readable by root (debugfs)
  sudo setsid -f nohup python3 thermal_test.py --npu 2 --label npu-fan --note "..." > runs/npu-fan.out 2>&1 < /dev/null
  # heavy: B + NPU pinned at 900 MHz + memory stream + one H.264 stream over WiFi (sudo: pinning, nice -10)
  sudo setsid -f nohup python3 thermal_test.py --npu 2 --npu-mhz 900 --stream 1 --venc-host <host-ip> \
      --label heavy-fan --note "..." > runs/heavy-fan.out 2>&1 < /dev/null
  tail -f runs/bare.out
  pkill -f 'label bare'      # stop early; the summary is still written

Phases
  settle  by default 60 s idle, to record the starting temperature, then load
          (no waiting, user's choice 2026-11-11). With a larger --settle-max it waits
          until the SoC temperature stops drifting: the least-squares slope over
          the last --settle-window seconds is within +-(--settle-slope) C/min, at most
          --settle-max seconds. A trend, not max-min: the sensor reads in ~0.56 C steps
          and jumps 1-2 C from second to second even when nothing changes.
  load    stress-ng on all 4 cores (matrixprod) for --load seconds, run in --chunk
          second pieces so the work rate is known over time; with --npu N also N
          npu_load.py processes running YOLOv8 back to back on the NPU (frames counted);
          --npu-mhz pins the NPU clock for the load (devfreq min_freq, restored after);
          --stream N adds stress-ng memory-bandwidth workers; --venc-host streams a test
          pattern through the hardware H.264 encoder to HOST over UDP, like a camera feed
          to the phone (frames and bitrate counted)
  cool    load off, keep logging for --cool seconds

Meanwhile a reader thread asks the AIO45 for STATUS over /dev/ttyS4 the way
`onboard.py monitor` does (request, sleep 40 ms), counts replies per second and
times each request.

Safety: if the SoC reaches --abort-c the load is stopped and the run goes to
cooldown (the kernel itself shuts down at its 115 C critical trip).
"""
import argparse
import csv
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

CPUFREQ = Path('/sys/devices/system/cpu/cpufreq/policy0')
DEVFREQ = Path('/sys/class/devfreq')
WIFI_TX = Path('/sys/class/net/wlan0/statistics/tx_bytes')
HERE = Path(__file__).resolve().parent


def read(path):
    return Path(path).read_text().strip()


def find_zone(kind):
    for z in sorted(Path('/sys/class/thermal').glob('thermal_zone*')):
        if read(z / 'type') == kind:
            return z
    return None


def find_cooling(kind):
    for c in sorted(Path('/sys/class/thermal').glob('cooling_device*')):
        if read(c / 'type') == kind:
            return c
    return None


def trips(zone):
    out = []
    for t in sorted(zone.glob('trip_point_*_temp')):
        n = str(t)[:-len('_temp')]
        out.append((int(read(t)) / 1000, read(n + '_type')))
    return out


def time_in_state():
    """{kHz: time in 10 ms units} for the CPU cluster."""
    d = {}
    for line in read(CPUFREQ / 'stats/time_in_state').splitlines():
        f, t = line.split()
        d[int(f)] = int(t)
    return d


def devfreq_load(name):
    """(busy %, MHz) from a devfreq 'load' file such as '57@1056000000Hz'; busy is None while the clock is off."""
    try:
        m = re.match(r'(\d+)@(\d+)Hz', read(DEVFREQ / name / 'load'))
        busy, mhz = int(m[1]), int(m[2]) // 1000000
        return (busy if mhz else None), mhz
    except (OSError, TypeError):
        return None, None


def stressor_metrics(text):
    """{stressor: {metric: value}} from stress-ng's --yaml output."""
    out = {}
    for block in re.split(r'^ *- stressor: *', text, flags=re.M)[1:]:
        name, *lines = block.splitlines()
        vals = {}
        for ln in lines:
            m = re.match(r' {6,}([\w-]+): *([\d.]+) *$', ln)
            if not m:
                break
            vals[m[1]] = float(m[2])
        out[name.strip()] = vals
    return out


def cpu_jiffies():
    v = [int(x) for x in read('/proc/stat').splitlines()[0].split()[1:]]
    idle = v[3] + v[4]
    return sum(v), idle


class UartReader(threading.Thread):
    """Counts STATUS replies from the AIO45, like `onboard.py monitor` polls."""

    def __init__(self, onboard_dir, port, baud):
        super().__init__(daemon=True)
        self.ok = self.fail = 0
        self.lat = []             # seconds per successful request, since the last take()
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.error = None
        try:
            sys.path.insert(0, str(HERE.parent / 'src'))
            from oxduck_radxa.aio45 import Aio45Client
            from oxduck_radxa.protocol import BridgeError, STATUS, decode_status
            self.client = Aio45Client(port=port, baud=baud, timeout=0.3)
            self.BridgeError, self.STATUS, self.decode = BridgeError, STATUS, decode_status
        except Exception:
            try:
                sys.path.insert(0, str(onboard_dir))
                from servo_bridge import BridgeClient, BridgeError, open_serial
                import onboard
                self.client = BridgeClient(open_serial(port, baud), response_timeout=0.3)
                self.BridgeError, self.STATUS, self.decode = BridgeError, onboard.STATUS, onboard.decode
            except Exception as exc:  # no port, no tools, port busy: run the test without it
                self.client, self.error = None, f'{type(exc).__name__}: {exc}'

    def take(self):
        with self.lock:
            ok, fail, lat, self.ok, self.fail, self.lat = self.ok, self.fail, self.lat, 0, 0, []
        return ok, fail, lat

    def run(self):
        if not self.client:
            return
        while not self.stop.is_set():
            try:
                t = time.monotonic()
                self.decode(self.client.request(self.STATUS))
                dt = time.monotonic() - t
                with self.lock:
                    self.ok += 1
                    self.lat.append(dt)
            except (self.BridgeError, OSError, ValueError, KeyError) as exc:
                with self.lock:
                    self.fail += 1
                if isinstance(exc, OSError):
                    time.sleep(0.5)
            time.sleep(0.04)


class Load(threading.Thread):
    """stress-ng in short pieces; records bogo ops and the rate of each piece."""

    def __init__(self, seconds, chunk, workdir, stream=0):
        super().__init__(daemon=True)
        self.seconds, self.chunk, self.workdir, self.stream = seconds, chunk, workdir, stream
        self.rate = None          # cpu bogo ops/s of the last finished piece
        self.mem_mbps = None      # stream read + write MB/s of the last finished piece
        self.total = 0
        self.pieces = []          # (t_end_monotonic, seconds, ops, rate, mem_mbps)
        self.stop = threading.Event()
        self.proc = None

    def run(self):
        end = time.monotonic() + self.seconds
        yaml = self.workdir / 'stress-piece.yaml'
        while not self.stop.is_set():
            left = end - time.monotonic()
            if left < 1:
                break
            t = int(min(self.chunk, left))
            cmd = ['stress-ng', '--cpu', '4', '--cpu-method', 'matrixprod']
            if self.stream:
                cmd += ['--stream', str(self.stream)]
            self.proc = subprocess.Popen(cmd + ['-t', str(t), '--metrics-brief', '--yaml', str(yaml)],
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                         start_new_session=True)
            self.proc.wait()
            if self.stop.is_set():
                break
            try:
                m = stressor_metrics(yaml.read_text())
                ops, rate = int(m['cpu']['bogo-ops']), m['cpu']['bogo-ops-per-second-real-time']
            except (OSError, KeyError):
                continue
            st = m.get('stream', {})
            mem = round(st.get('memory-read-rate-mb-per-sec', 0) + st.get('memory-write-rate-mb-per-sec', 0)) if st else None
            self.rate, self.mem_mbps = rate, mem
            self.total += ops
            self.pieces.append((time.monotonic(), t, ops, rate, mem))

    def kill(self):
        self.stop.set()
        if self.proc and self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)


class NpuLoad:
    """N npu_load.py processes; each prints its running inference count after every frame."""

    LOAD_FILE = Path('/sys/kernel/debug/rknpu/load')
    FREQ_FILE = Path('/sys/class/devfreq/fde40000.npu/cur_freq')

    def __init__(self, n, seconds, model):
        self.n, self.seconds, self.model = n, seconds, model
        self.counts = [0] * n
        self.procs = []

    def start(self):
        cmd = [sys.executable, str(HERE / 'npu_load.py'), '--seconds', str(self.seconds)]
        if self.model:
            cmd += ['--model', self.model]
        for i in range(self.n):
            p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                                 start_new_session=True)
            self.procs.append(p)
            threading.Thread(target=self._read, args=(i, p), daemon=True).start()

    def _read(self, i, p):
        for line in p.stdout:
            line = line.strip()
            if line.isdigit():
                self.counts[i] = int(line)

    def total(self):
        return sum(self.counts)

    def kill(self):
        for p in self.procs:
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGTERM)
        for p in self.procs:
            try:
                p.wait(5)
            except subprocess.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL)

    @classmethod
    def busy_pct(cls):
        try:
            return int(re.search(r'(\d+)%', cls.LOAD_FILE.read_text()).group(1))
        except (OSError, AttributeError):
            return None

    @classmethod
    def mhz(cls):
        try:
            return int(read(cls.FREQ_FILE)) // 1000000
        except OSError:
            return None


class VencLoad:
    """One H.264 stream like a camera feed to the phone: test pattern -> hardware encoder (MPP) -> UDP.

    The pattern is drawn by the CPU (a camera would deliver frames by DMA); nice -10 so the
    encoder still gets its frames while stress-ng holds every core."""

    def __init__(self, host, port, size, fps, bps, seconds):
        w, h = size.split('x')
        self.cmd = ['timeout', str(seconds), 'nice', '-n', '-10', 'stdbuf', '-oL', 'gst-launch-1.0', '-v',
                    'videotestsrc', 'pattern=smpte', 'is-live=true', '!',
                    f'video/x-raw,format=NV12,width={w},height={h},framerate={fps}/1', '!',
                    'mpph264enc', f'bps={bps}', '!', 'identity', 'silent=false', '!',
                    'h264parse', '!', 'rtph264pay', '!', 'udpsink', f'host={host}', f'port={port}', 'sync=false']
        self.frames = self.bytes = 0
        self.lock = threading.Lock()
        self.proc = None

    def start(self):
        self.proc = subprocess.Popen(self.cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                                     start_new_session=True)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            m = re.search(r'last-message = chain .*?\((\d+) bytes', line)
            if m:
                with self.lock:
                    self.frames += 1
                    self.bytes += int(m[1])

    def take(self):
        with self.lock:
            f, b, self.frames, self.bytes = self.frames, self.bytes, 0, 0
        return f, b

    def kill(self):
        if self.proc and self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)


class NpuPin:
    """Hold the NPU at a fixed clock by raising devfreq min_freq; restore() puts the old value back."""

    PATH = DEVFREQ / 'fde40000.npu' / 'min_freq'

    def __init__(self, mhz):
        self.mhz, self.old = mhz, None

    def pin(self):
        self.old = read(self.PATH)
        self.PATH.write_text(str(self.mhz * 1000000))

    def restore(self):
        if self.old is not None:
            self.PATH.write_text(self.old)
            self.old = None


def percentile(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(q * len(xs)))] if xs else None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--label', required=True, help='e.g. bare, fan, heatsink-fan, heatsink')
    ap.add_argument('--note', default='', help='free text stored in the summary (setup, where the board sits)')
    ap.add_argument('--ambient', type=float, help='room temperature in C, if measured')
    ap.add_argument('--settle-window', type=int, default=300)
    ap.add_argument('--settle-slope', type=float, default=0.1, help='C per minute')
    ap.add_argument('--settle-max', type=int, default=60,
                    help='idle seconds before the load; the default 60 just records a starting temperature')
    ap.add_argument('--load', type=int, default=1800)
    ap.add_argument('--chunk', type=int, default=10)
    ap.add_argument('--cool', type=int, default=600)
    ap.add_argument('--abort-c', type=float, default=95.0)
    ap.add_argument('--onboard', default=str(HERE.parent.parent / 'firmware' / 'tools'))
    ap.add_argument('--port', default='/dev/ttyS4')
    ap.add_argument('--baud', type=int, default=1500000)
    ap.add_argument('--no-uart', action='store_true')
    ap.add_argument('--npu', type=int, default=0, help='number of npu_load.py processes (0 = CPU-only load A)')
    ap.add_argument('--npu-model', help='RKNN model for npu_load.py (default: its YOLOv8)')
    ap.add_argument('--npu-mhz', type=int, help='pin the NPU clock during the load (default: leave the governor alone)')
    ap.add_argument('--stream', type=int, default=0, help='stress-ng memory-bandwidth (stream) workers next to the 4 cpu workers')
    ap.add_argument('--venc-host', help='send one hardware-encoded H.264 stream to this host over UDP during the load')
    ap.add_argument('--venc-port', type=int, default=5600)
    ap.add_argument('--venc-size', default='1920x1080')
    ap.add_argument('--venc-fps', type=int, default=30)
    ap.add_argument('--venc-bps', type=int, default=4000000)
    ap.add_argument('--out', default=str(HERE / 'runs'))
    a = ap.parse_args()

    # Stop cleanly (summary written, stress-ng killed) on Ctrl-C or `pkill -f thermal_test.py`.
    # A shell's `cmd &` starts with SIGINT ignored, so put the handler back.
    def interrupt(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGINT, interrupt)
    signal.signal(signal.SIGTERM, interrupt)

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    base = out / f'{a.label}-{stamp}'
    soc, gpu = find_zone('soc-thermal'), find_zone('gpu-thermal')
    cool_dev = find_cooling('cpufreq-cpu0')
    max_khz = int(read(CPUFREQ / 'cpuinfo_max_freq'))

    uart = None if a.no_uart else UartReader(a.onboard, a.port, a.baud)
    if uart:
        uart.start()
    load = Load(a.load, a.chunk, out, a.stream)
    npu = NpuLoad(a.npu, a.load + 60, a.npu_model) if a.npu else None
    venc = VencLoad(a.venc_host, a.venc_port, a.venc_size, a.venc_fps, a.venc_bps, a.load + 60) if a.venc_host else None
    pin = NpuPin(a.npu_mhz) if a.npu_mhz else None

    def stop_extras():
        if npu:
            npu.kill()
        if venc:
            venc.kill()
        if pin:
            pin.restore()

    meta = dict(label=a.label, note=a.note, ambient_c=a.ambient, start=time.strftime('%Y-%m-%d %H:%M:%S %z'),
                kernel=os.uname().release, soc_trips=trips(soc), cpu_max_mhz=max_khz // 1000,
                uart=None if not uart else (uart.error or 'ok'), args=vars(a),
                boot_id=read('/proc/sys/kernel/random/boot_id'), uptime_s=float(read('/proc/uptime').split()[0]),
                npu_governor=read('/sys/class/devfreq/fde40000.npu/governor') if NpuLoad.FREQ_FILE.exists() else None,
                npu_busy_readable=NpuLoad.busy_pct() is not None,
                npu_min_freq_before=read(NpuPin.PATH) if NpuPin.PATH.exists() else None)
    print(f"开始 {a.label}：{meta['start']}，SoC 温控线 {meta['soc_trips']}，串口 {meta['uart']}", flush=True)

    cols = ['t_s', 'wall', 'phase', 'soc_c', 'gpu_c', 'cpu_mhz_avg', 'cpu_mhz_now', 'cpu_cap_mhz', 'cool_state',
            'cpu_busy_pct', 'stress_rate', 'stress_ops_total', 'npu_frames', 'npu_mhz', 'npu_busy_pct',
            'uart_ok', 'uart_fail', 'uart_p50_ms', 'uart_max_ms',
            'mem_mbps', 'dmc_mhz', 'dmc_busy_pct', 'venc_fps', 'venc_kbps', 'venc_mhz', 'venc_busy_pct',
            'wifi_tx_kbps', 'gpu_mhz', 'gpu_busy_pct']
    rows = []
    f = open(f'{base}.csv', 'w', newline='', buffering=1)
    w = csv.writer(f)
    w.writerow(cols)

    t0 = time.monotonic()
    phase, phase_t0 = 'settle', t0
    tis, jif = time_in_state(), cpu_jiffies()
    npu_prev = 0
    tx_prev = int(read(WIFI_TX)) if WIFI_TX.exists() else None
    lat_by_phase = {'settle': [], 'load': [], 'cool': []}
    aborted = settle_timeout = False
    last_print = 0.0
    try:
        while True:
            next_t = t0 + len(rows) + 1
            time.sleep(max(0.0, next_t - time.monotonic()))
            now = time.monotonic()
            t = round(now - t0, 1)
            if phase == 'load' and not load.is_alive():   # finished during the last second
                stop_extras()
                phase, phase_t0 = 'cool', now
                print(f"{time.strftime('%H:%M:%S')} 满载结束，开始记录降温", flush=True)

            tis2, jif2 = time_in_state(), cpu_jiffies()
            dt = {k: tis2[k] - tis.get(k, 0) for k in tis2}
            spent = sum(dt.values())
            mhz_avg = round(sum(k * v for k, v in dt.items()) / spent / 1000) if spent else None
            busy = None
            if jif2[0] > jif[0]:
                busy = round(100 * (1 - (jif2[1] - jif[1]) / (jif2[0] - jif[0])), 1)
            tis, jif = tis2, jif2

            soc_c = int(read(soc / 'temp')) / 1000
            row = dict(t_s=t, wall=time.strftime('%H:%M:%S'), phase=phase, soc_c=soc_c,
                       gpu_c=int(read(gpu / 'temp')) / 1000 if gpu else None,
                       cpu_mhz_avg=mhz_avg, cpu_mhz_now=int(read(CPUFREQ / 'scaling_cur_freq')) // 1000,
                       cpu_cap_mhz=int(read(CPUFREQ / 'scaling_max_freq')) // 1000,
                       cool_state=int(read(cool_dev / 'cur_state')) if cool_dev else None,
                       cpu_busy_pct=busy, stress_rate=load.rate if phase == 'load' else None,
                       stress_ops_total=load.total)
            row['uart_ok'], row['uart_fail'], lat = uart.take() if uart and uart.client else (None, None, [])
            lat_by_phase[phase] += lat
            row['uart_p50_ms'] = round(1000 * percentile(lat, 0.5), 1) if lat else None
            row['uart_max_ms'] = round(1000 * max(lat), 1) if lat else None
            n_now = npu.total() if npu else 0
            row['npu_frames'] = n_now - npu_prev if npu and phase == 'load' else None
            npu_prev = n_now
            row['npu_mhz'], row['npu_busy_pct'] = NpuLoad.mhz(), NpuLoad.busy_pct()
            row['mem_mbps'] = load.mem_mbps if phase == 'load' else None
            row['dmc_busy_pct'], row['dmc_mhz'] = devfreq_load('dmc')
            row['venc_busy_pct'], row['venc_mhz'] = devfreq_load('fdf40000.rkvenc')
            row['gpu_busy_pct'], row['gpu_mhz'] = devfreq_load('fde60000.gpu')
            vf, vb = venc.take() if venc else (None, None)
            row['venc_fps'], row['venc_kbps'] = (vf, round(vb * 8 / 1000)) if venc and phase == 'load' else (None, None)
            if tx_prev is not None:
                tx = int(read(WIFI_TX))
                row['wifi_tx_kbps'], tx_prev = round((tx - tx_prev) * 8 / 1000), tx
            else:
                row['wifi_tx_kbps'] = None
            rows.append(row)
            w.writerow([row[c] for c in cols])

            slope = None
            if phase == 'settle':
                recent = [(r['t_s'], r['soc_c']) for r in rows if r['phase'] == 'settle'][-a.settle_window:]
                if len(recent) >= a.settle_window:
                    slope = slope_per_min(recent)

            if now - last_print >= 60:
                last_print = now
                trend = f"  趋势 {slope:+.2f}C/分" if slope is not None else ''
                print(f"{row['wall']} {phase:6s} {int(now - phase_t0):5d}s  SoC {soc_c:5.1f}C  CPU {mhz_avg} MHz"
                      f"（上限 {row['cpu_cap_mhz']}）  限速档 {row['cool_state']}  stress {row['stress_rate']}"
                      + (f"  NPU {row['npu_frames']} 帧/秒 {row['npu_mhz']} MHz 忙 {row['npu_busy_pct']}%" if npu else '')
                      + f"  内存 {row['dmc_mhz']} MHz 忙 {row['dmc_busy_pct']}%"
                      + (f"  编码 {row['venc_fps']} 帧/秒 WiFi 发 {row['wifi_tx_kbps']} kbps" if venc else '')
                      + f"  串口 {row['uart_ok']}/{row['uart_fail']} 中位 {row['uart_p50_ms']} ms{trend}", flush=True)

            if phase == 'settle':
                stable = slope is not None and abs(slope) <= a.settle_slope
                if stable or now - phase_t0 >= a.settle_max:
                    settle_timeout = not stable and a.settle_max > a.settle_window   # only when it was waiting
                    phase, phase_t0 = 'load', now
                    if pin:
                        pin.pin()
                    load.start()
                    if npu:
                        npu.start()
                    if venc:
                        venc.start()
                    idle = sum(c for _, c in recent[-60:]) / len(recent[-60:])
                    print(f"{row['wall']} 空载 {idle:.1f}C（最后 1 分钟平均）"
                          f"{'，没等到稳定，到时间了' if settle_timeout else ''}，开始满载", flush=True)
            elif phase == 'load':
                if soc_c >= a.abort_c:
                    aborted = True
                    print(f"{row['wall']} SoC {soc_c}C 到了保险线 {a.abort_c}C，停负载", flush=True)
                if aborted:
                    load.kill()
                    stop_extras()
                    phase, phase_t0 = 'cool', now
                    print(f"{row['wall']} 满载结束，开始记录降温", flush=True)
            elif phase == 'cool' and now - phase_t0 >= a.cool:
                break
    except KeyboardInterrupt:
        print('被中断，保存已有数据', flush=True)
    finally:
        load.kill()
        stop_extras()
        if uart:
            uart.stop.set()
        f.close()

    s = summarize(rows, load, max_khz // 1000)
    for ph, lat in lat_by_phase.items():
        if lat:
            s[f'uart_ms_{ph}'] = {q: round(1000 * percentile(lat, v), 1) for q, v in (('p50', 0.5), ('p99', 0.99))}
            s[f'uart_ms_{ph}']['max'] = round(1000 * max(lat), 1)
    s.update(meta, boot_id_end=read('/proc/sys/kernel/random/boot_id'), aborted=aborted, settle_timeout=settle_timeout, csv=f'{base.name}.csv')
    Path(f'{base}.json').write_text(json.dumps(s, ensure_ascii=False, indent=2))
    print(json.dumps(s, ensure_ascii=False, indent=2), flush=True)


def slope_per_min(points):
    """Least-squares slope of (seconds, C) points, in C per minute."""
    n = len(points)
    mx = sum(x for x, _ in points) / n
    my = sum(y for _, y in points) / n
    sxx = sum((x - mx) ** 2 for x, _ in points)
    return 60 * sum((x - mx) * (y - my) for x, y in points) / sxx if sxx else 0.0


def summarize(rows, load, max_mhz):
    def mean(xs):
        xs = [x for x in xs if x is not None]
        return round(sum(xs) / len(xs), 2) if xs else None

    settle = [r for r in rows if r['phase'] == 'settle']
    lr = [r for r in rows if r['phase'] == 'load']
    cool = [r for r in rows if r['phase'] == 'cool']
    s = {}
    if settle:
        s['idle_start_c'] = mean(r['soc_c'] for r in settle[-60:])   # last minute before load
        s['settle_s'] = round(settle[-1]['t_s'] - settle[0]['t_s'] + 1)
    if lr:
        t_load = lr[0]['t_s']
        last5 = [r for r in lr if r['t_s'] >= lr[-1]['t_s'] - 300]
        half = lr[len(lr) // 2:]
        first_cap = next((r for r in lr if r['cpu_cap_mhz'] < max_mhz or (r['cool_state'] or 0) > 0), None)
        s.update(
            load_s=round(lr[-1]['t_s'] - t_load + 1),
            peak_soc_c=max(r['soc_c'] for r in lr),
            last5min_soc_c=mean(r['soc_c'] for r in last5),
            last5min_slope_c_per_min=round((last5[-1]['soc_c'] - last5[0]['soc_c'])
                                           / max(1, (last5[-1]['t_s'] - last5[0]['t_s'])) * 60, 2),
            first_throttle_s=None if not first_cap else round(first_cap['t_s'] - t_load),
            throttled_s=sum(1 for r in lr if r['cpu_cap_mhz'] < max_mhz or (r['cool_state'] or 0) > 0),
            cpu_mhz_second_half=mean(r['cpu_mhz_avg'] for r in half),
            cpu_mhz_last5min=mean(r['cpu_mhz_avg'] for r in last5),
            stress_ops_total=load.total,
            stress_rate_first=load.pieces[0][3] if load.pieces else None,
            stress_rate_last5min=mean(p[3] for p in load.pieces if p[0] >= load.pieces[-1][0] - 300) if load.pieces else None,
            uart_ok_per_s_load=mean(r['uart_ok'] for r in lr),
            uart_fail_load=sum(r['uart_fail'] or 0 for r in lr),
        )
        if any(r['npu_frames'] is not None for r in lr):
            first = [r for r in lr if r['t_s'] - t_load < 60]
            s.update(
                npu_frames_total=sum(r['npu_frames'] or 0 for r in lr),
                npu_fps_first_min=mean(r['npu_frames'] for r in first[5:]),   # skip model loading
                npu_fps_second_half=mean(r['npu_frames'] for r in half),
                npu_fps_last5min=mean(r['npu_frames'] for r in last5),
                npu_mhz_min=min((r['npu_mhz'] for r in lr if r['npu_mhz']), default=None),
                npu_mhz_max=max((r['npu_mhz'] for r in lr if r['npu_mhz']), default=None),
                npu_busy_pct_mean=mean(r['npu_busy_pct'] for r in lr[5:]),
            )
        if any(r['venc_fps'] is not None for r in lr):
            s.update(venc_fps_mean=mean(r['venc_fps'] for r in lr[5:]),
                     venc_fps_min=min((r['venc_fps'] for r in lr[5:] if r['venc_fps'] is not None), default=None),
                     venc_kbps_mean=mean(r['venc_kbps'] for r in lr[5:]),
                     venc_mhz_max=max((r['venc_mhz'] or 0 for r in lr), default=None))
        if load.pieces and load.pieces[0][4] is not None:
            s['mem_mbps_mean'] = mean(p[4] for p in load.pieces)
        s.update(dmc_mhz_mean_load=mean(r['dmc_mhz'] for r in lr), dmc_busy_pct_mean_load=mean(r['dmc_busy_pct'] for r in lr),
                 wifi_tx_kbps_mean_load=mean(r['wifi_tx_kbps'] for r in lr[5:]),
                 gpu_mhz_max_load=max((r['gpu_mhz'] or 0 for r in lr), default=None))
    if settle:
        s['uart_ok_per_s_idle'] = mean(r['uart_ok'] for r in settle)
        s['uart_fail_idle'] = sum(r['uart_fail'] or 0 for r in settle)
    if cool:
        s['cool_s'] = round(cool[-1]['t_s'] - cool[0]['t_s'] + 1)
        s['cool_end_c'] = cool[-1]['soc_c']
    return s


if __name__ == '__main__':
    main()
