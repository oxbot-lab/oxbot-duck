#!/usr/bin/env python3
"""Test vectors for the firmware's on-board calibration (src/storage/calib.c, tests/test_calib.c).

Joints: tools/make_joint_cal.py itself, run on a zero pose kept in tests/fixtures with the board's compiled
calibration as the reference (what the firmware uses) and no stops, in both poses; the windows clamped
and checked as scripts/gen_joint_limits.py does. The straight-legs zeros must also be those of
calibration/joint-calibration-20261027.json, which make_joint_cal.py made from the same file.

IMU: the raw samples of the level and nose-down captures behind calibration/aio45-imu-20261027-02.json
(tests/fixtures/imu-*.txt) with the summary imu-calibration's capture.assess wrote for each, and the rotation
and gyro bias calibration_math.calibrate made from them.

A second zero pose, the same file with a few joints' samples changed (moved, past 4095, below 0), covers
the joints make_joint_cal.py marks PROBLEM; twenty more with random readings (seeded) cover the rounding.

The zero pose and both calibrations use the previous leg numbering; they are read through tools/renumber_ids.py.

One line per item:
  joint SET POSE INDEX ID SIGN ZERO LO HI | WANT_ZERO WANT_LO WANT_HI WANT_OK WANT_MOVED WANT_CLAMPED | N READINGS...
  zero27 INDEX ZERO
  pose NAME N   then N lines "s AX AY AZ GX GY GZ", then
  summary NAME MEAN_A*3 MEAN_G*3 STD_A*3 STD_G*3 MAX_ANGLE
  imu ROTATION*9 BIAS*3
"""
import argparse
import json
import random
import subprocess
import sys
import tempfile
from pathlib import Path

from renumber_ids import renumber

ROOT = Path(__file__).resolve().parent.parent
ZERO_POSE = ROOT / 'tests/fixtures/zero-pose-20261027-110246+head-20261027-143137.json'
REFERENCE = ROOT / 'calibration/joint-calibration-20261102m.json'
CAL_1027 = ROOT / 'calibration/joint-calibration-20261027.json'
IMU_CAL = ROOT / 'calibration/aio45-imu-20261027-02.json'
IMU_POSES = {'level': ROOT / 'tests/fixtures/imu-level-20261027-04.txt', 'nose_down': ROOT / 'tests/fixtures/imu-nose-down-20261027-04.txt'}
IDS = [20, 21, 22, 23, 24, 10, 11, 12, 13, 14, 30, 31, 32, 33, 34]  # src/control/joints.c joint_ids
STILL = 12  # tools/head_zero.py


def load(path):
    return renumber(json.loads(path.read_text()))


def make_joint_cal(zero_pose, reference, pose, out):
    subprocess.run([sys.executable, str(ROOT / 'tools/make_joint_cal.py'), str(zero_pose), '--reference', str(reference),
                    '--pose', pose, '--out', str(out)], check=True, capture_output=True)
    return json.loads(out.read_text())['joints']


def changed(pose):
    """12 read a turn too far, 34 below 0, 31 and 23 moved during the capture."""
    s = pose['samples']
    s['12'] = [v + 1500 for v in s['12']]
    s['34'] = [v - 1100 for v in s['34']]
    s['31'] = s['31'][:7] + [s['31'][7] + 13] + s['31'][8:]
    s['23'] = s['23'][:3] + [s['23'][3] - 20] + s['23'][4:]
    return pose


def random_pose(seed):
    """20 readings per joint around a random raw value, a few counts apart."""
    rng = random.Random(seed)
    samples = {}
    for sid in IDS:
        centre = rng.randint(200, 3900)
        samples[str(sid)] = [centre + rng.randint(-4, 4) for _ in range(20)]
    return {'at': '2026-11-11T00:00:00+08:00', 'samples': samples}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    ref = load(REFERENCE)['joints']
    lines = []
    with tempfile.TemporaryDirectory() as tmp:
        reference, zero_pose, other = (Path(tmp) / name for name in ('reference.json', 'zero-pose.json', 'changed.json'))
        reference.write_text(json.dumps(load(REFERENCE)))
        zero_pose.write_text(json.dumps(load(ZERO_POSE)))
        other.write_text(json.dumps(changed(load(ZERO_POSE))))
        runs = [('a', zero_pose, 1, 'straight-legs'), ('a', zero_pose, 0, 'model-zero'),
                ('b', other, 0, 'model-zero'), ('b', other, 1, 'straight-legs')]
        for seed in range(20):
            path = Path(tmp) / f'random-{seed}.json'
            path.write_text(json.dumps(random_pose(seed)))
            runs += [(f'r{seed}', path, 1, 'straight-legs'), (f'r{seed}', path, 0, 'model-zero')]
        for tag, zero_pose, code, pose in runs:
            samples = json.loads(zero_pose.read_text())['samples']
            got = make_joint_cal(zero_pose, reference, pose, Path(tmp) / f'{tag}-{pose}.json')
            for index, sid in enumerate(IDS):
                r, j, s = ref[str(sid)], got[str(sid)], samples[str(sid)]
                lo, hi = (round(v) for v in r['range_raw'])  # the compiled window (gen_joint_limits.py)
                g_lo, g_hi = max(j['range_raw'][0], 0), min(j['range_raw'][1], 4095)
                zero = j['zero_raw']
                ok = 0 <= zero <= 4095 and g_lo < g_hi and g_lo <= zero <= g_hi
                moved = max(s) - min(s) > STILL
                clamped = j['range_raw'][0] < 0 or j['range_raw'][1] > 4095
                lines.append(f"joint {tag} {code} {index} {sid} {r['direction_sign']} {r['zero_raw']} {max(lo, 0)} {min(hi, 4095)} "
                             f"{zero} {g_lo} {g_hi} {int(ok)} {int(moved)} {int(clamped)} {len(s)} {' '.join(str(v) for v in s)}")
    for index, sid in enumerate(IDS):
        lines.append(f"zero27 {index} {load(CAL_1027)['joints'][str(sid)]['zero_raw']}")
    cal = json.loads(IMU_CAL.read_text())
    for name, path in IMU_POSES.items():
        rows = [line.split() for line in path.read_text().splitlines() if line and not line.startswith('#')]
        lines.append(f'pose {name} {len(rows)}')
        lines += ['s ' + ' '.join(row) for row in rows]
        q = cal['capture_quality'][name]
        values = q['mean_accel_g'] + q['mean_gyro_dps'] + q['std_accel_g'] + q['std_gyro_dps'] + [q['max_direction_deviation_deg']]
        lines.append(f'summary {name} ' + ' '.join(repr(float(v)) for v in values))
    lines.append('imu ' + ' '.join(repr(float(v)) for row in cal['rotation_sensor_to_body'] for v in row) + ' ' +
                 ' '.join(repr(float(v)) for v in cal['gyro_bias_dps_sensor']))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text('\n'.join(lines) + '\n')
    print(f'wrote {args.out}')


if __name__ == '__main__':
    main()
