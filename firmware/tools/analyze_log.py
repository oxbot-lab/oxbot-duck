#!/usr/bin/env python3
"""Summarise a log written by `onboard.py monitor --log` (walking and picking cycles) (numpy; onnxruntime for --model).

  analyze_log.py LOG[.gz]                    rate, stops, inference time, commands, tilt, read errors
  analyze_log.py LOG[.gz] --model WALK.onnx  also rerun every logged observation on onnxruntime
                                             and compare with the action the board computed
  analyze_log.py LOG[.gz] --json             the same numbers as JSON (for verification/ records)
"""
import argparse
import gzip
import json
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from onboard import STATES, STOPS  # noqa: E402

POLICY_STATES = (3, 5)  # walking and an action (include/walker.h WALKER_WALKING, WALKER_ACTING)


def load(path):
    opener = gzip.open if str(path).endswith('.gz') else open
    rows, errors = [], []
    with opener(path, 'rt') as f:
        for line in f:
            d = json.loads(line)
            (errors if d.get('event') else rows).append(d)
    return rows, errors


def stats(values):
    v = np.asarray(values, dtype=float)
    if v.size == 0:
        return None
    return {'n': int(v.size), 'median': float(np.median(v)), 'p99': float(np.percentile(v, 99)), 'max': float(v.max())}


def summarise(rows, errors, model=None):
    first, last = rows[0], rows[-1]
    # Logs from before 2026-10-20 18:00 have no wall_time; the board clock serves instead.
    clock = (lambda r: r['wall_time']) if 'wall_time' in first else (lambda r: r['now_ms'] / 1000.0)
    out = {'logged_cycles': len(rows), 'span_s': clock(last) - clock(first)}
    seconds = (last['now_ms'] - first['now_ms']) / 1000.0
    steps = last['policy_steps'] - first['policy_steps']
    out['board'] = {'inferences': steps, 'seconds': seconds, 'per_second': steps / seconds if seconds else None,
                    'lost_replies': [first['lost_replies'], last['lost_replies']],
                    'write_errors': [first['write_errors'], last['write_errors']],
                    'inference_max_ms_since_boot': last['policy_cycles_max'] / last['cpu_mhz'] / 1000.0}
    out['read_errors'] = {'count': len(errors), 'kinds': sorted({e['error'] for e in errors}),
                          'at_s': [round(e['wall_time'] - clock(first), 1) for e in errors]}
    timeline, previous = [], None
    for r in rows:
        key = (r['state'], r['last_stop'])
        if key != previous:
            timeline.append({'t_s': round(clock(r) - clock(first), 1), 'state': r['state'],
                             'last_stop': r['last_stop']})
            previous = key
    out['timeline'] = timeline
    walk = [r for r in rows if r['state'] in POLICY_STATES]
    out['policy_cycles_by_state'] = {STATES.get(k, k): sum(r['state'] == k for r in walk) for k in POLICY_STATES}
    if not walk:
        return out
    mhz = last['cpu_mhz']
    out['inference_ms'] = stats([r['policy_cycles'] / mhz / 1000.0 for r in walk])
    cmd = np.array([r['cmd'] for r in walk])
    moving = np.abs(cmd).max(axis=1) > 1e-6
    out['commands'] = {'standing_still': float((~moving).mean()), 'forward': float((cmd[:, 0] > 0).mean()),
                       'backward': float((cmd[:, 0] < 0).mean()), 'sideways': float((cmd[:, 1] != 0).mean()),
                       'turning': float((cmd[:, 2] != 0).mean()),
                       'range': {k: [float(cmd[:, i].min()), float(cmd[:, i].max())] for i, k in enumerate(('vx', 'vy', 'wz'))}}
    tilt = np.array([r['tilt_deg'] if r['tilt_deg'] is not None else math.nan for r in walk])
    out['tilt_deg'] = {'standing_still': stats(tilt[~moving & ~np.isnan(tilt)]),
                       'moving': stats(tilt[moving & ~np.isnan(tilt)])}
    if model is not None:
        import onnxruntime as ort
        session = ort.InferenceSession(str(model), providers=['CPUExecutionProvider'])
        obs = np.array([r['obs'] for r in walk], dtype=np.float32)
        board = np.array([r['action'] for r in walk], dtype=np.float32)
        ref = np.array([session.run(None, {'obs': o[None]})[0][0] for o in obs])
        d = np.degrees(np.abs(ref - board))
        out['action_vs_onnxruntime_deg'] = {'model': Path(model).name, 'cycles': len(walk), 'mean': float(d.mean()),
                                            'p99': float(np.percentile(d, 99)), 'max': float(d.max())}
    return out


def report(s):
    b = s['board']
    print(f"记录 {s['span_s']:.0f} 秒，记下 {s['logged_cycles']} 个周期")
    rate = f"{b['per_second']:.2f}" if b['per_second'] else '--'
    print(f"板上：推理 {b['inferences']} 次 / {b['seconds']:.0f} 秒 = 每秒 {rate} 次；"
          f"舵机丢包 {b['lost_replies'][0]} → {b['lost_replies'][1]}，写失败 {b['write_errors'][0]} → {b['write_errors'][1]}；"
          f"开机以来最长推理 {b['inference_max_ms_since_boot']:.2f} ms")
    e = s['read_errors']
    print(f"读取失败 {e['count']} 次" + (f"（{', '.join(e['kinds'])}），在第 {e['at_s']} 秒" if e['count'] else ''))
    print('状态变化：')
    for t in s['timeline']:
        stop = STOPS.get(t['last_stop'], t['last_stop'])
        print(f"  {t['t_s']:7.1f} s  {STATES.get(t['state'], t['state'])}" + (f"（上次停止：{stop}）" if stop else ''))
    if 'inference_ms' not in s:
        print('没有运行模型的周期')
        return
    i = s['inference_ms']
    print('运行模型的周期：' + '，'.join(f'{k} {v}' for k, v in s['policy_cycles_by_state'].items() if v))
    print(f"推理：中位 {i['median']:.3f} ms，p99 {i['p99']:.3f}，最长 {i['max']:.3f}")
    c = s['commands']
    pct = lambda x: f"{100 * x:.0f}%"  # noqa: E731
    print(f"指令：原地 {pct(c['standing_still'])}，前进 {pct(c['forward'])}，后退 {pct(c['backward'])}，"
          f"横移 {pct(c['sideways'])}，转弯 {pct(c['turning'])}；"
          + '，'.join(f"{k} {lo:+.2f}..{hi:+.2f}" for k, (lo, hi) in c['range'].items()))
    for name, key in (('原地站着', 'standing_still'), ('走动中', 'moving')):
        t = s['tilt_deg'][key]
        if t:
            print(f"倾角（{name}）：中位 {t['median']:.1f}°，p99 {t['p99']:.1f}°，最大 {t['max']:.1f}°")
    if 'action_vs_onnxruntime_deg' in s:
        a = s['action_vs_onnxruntime_deg']
        print(f"板上动作 vs onnxruntime（{a['cycles']} 个周期）：平均差 {a['mean']:.4f}°，p99 {a['p99']:.4f}°，最多 {a['max']:.4f}°")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('log', type=Path)
    parser.add_argument('--model', type=Path, help='rerun the logged observations on this ONNX model')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args()
    rows, errors = load(args.log)
    if not rows:
        raise SystemExit('the log has no STATUS records')
    s = summarise(rows, errors, args.model)
    if args.json:
        print(json.dumps(s, indent=1, ensure_ascii=False))
    else:
        report(s)


if __name__ == '__main__':
    main()
