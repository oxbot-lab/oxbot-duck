#!/usr/bin/env python3
"""Build a duck's joint calibration from its own zero pose and hard stops.

  make_joint_cal.py ZERO_POSE [--stops STOPS] [--reference calibration/joint-calibration.json]
                    [--pose straight-legs|model-zero] [--robot TEXT] [--transport TEXT] [--out FILE]

Zeros: the median of each joint's samples in ZERO_POSE (joint-calibration's zero.py, or the file
head_zero.py merges), shifted by the straight-leg angle Q_REF for hip pitch and knee; with --pose
model-zero (the CAD assembly pose, every joint at 0, as hand-read on 2026-10-31) not shifted at all.
The firmware's on-board calibration (CALIBRATE) does the same, with the compiled
calibration as the reference and no stops.
Directions: copied from the reference duck (same build).
Ranges: this duck's measured hard stops less 5 deg where STOPS has them, so a limp joint resting on a
stop stays within the firmware's 60-count tolerance (WALKER_OUT_OF_WINDOW); elsewhere the reference
duck's range relative to its zero, moved to this duck's zero. A joint whose zero falls outside 0..4095
or outside its window is marked PROBLEM; scripts/gen_joint_limits.py refuses those.
"""
import argparse
import json
from pathlib import Path

CPD = 4095 / 360
MARGIN = round(5 * CPD)  # keep goals 5 deg inside a measured hard stop
Q_REF = {'left_hip_pitch': -58.3897, 'left_knee': -58.3897, 'right_hip_pitch': 58.3897,
         'right_knee': 58.3897}  # joint-calibration zero.py: legs straight, head level; others 0
POSES = {'straight-legs': Q_REF, 'model-zero': {}}
REFERENCE = Path(__file__).resolve().parent.parent / 'calibration' / 'joint-calibration.json'


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('zero_pose', type=Path)
    parser.add_argument('--stops', type=Path, help='measured hard stops: {"stops_raw": {"10": [lo, hi], ...}}')
    parser.add_argument('--reference', type=Path, default=REFERENCE)
    parser.add_argument('--pose', choices=POSES, default='straight-legs', help='the pose ZERO_POSE was read in')
    parser.add_argument('--robot', help="defaults to the reference's")
    parser.add_argument('--transport', default='Mac USB -> AIO45')
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    first = json.loads(args.reference.read_text())
    pose = json.loads(args.zero_pose.read_text())
    stops = {int(k): v for k, v in json.loads(args.stops.read_text())['stops_raw'].items()} if args.stops else {}
    out = {'robot': args.robot or first['robot'], 'calibrated_at': pose['at'],
           'transport': args.transport,
           'position_register': first['position_register'],
           'zero_source': f'own zero pose {args.zero_pose}',
           'ranges': ("this duck's measured hard stops less 5 deg where measured (legs except hip pitch); elsewhere "
                      "the first duck's range relative to its zero, moved to this duck's zero (hip pitch, head)"),
           'joints': {}}
    for key, j1 in first['joints'].items():
        sid = int(key)
        sign = j1['direction_sign']
        raw = sorted(pose['samples'][key])[len(pose['samples'][key]) // 2]
        zero = round(raw - POSES[args.pose].get(j1['joint'], 0) * sign * CPD)
        if sid in stops:
            lo, hi = stops[sid][0] + MARGIN, stops[sid][1] - MARGIN
            source = 'own stops less 5 deg'
        else:
            lo, hi = (round(zero + r - j1['zero_raw']) for r in j1['range_raw'])
            source = 'first duck relative'
        g_lo, g_hi = max(lo, 0), min(hi, 4095)
        ok = 0 <= zero <= 4095 and g_lo < g_hi and g_lo <= zero <= g_hi
        deg = sorted(sign * (r - zero) / CPD for r in (g_lo, g_hi))
        print(f'{sid:3d} {j1["joint"]:16s} raw {raw:6.0f} zero {zero:5d} window {g_lo:5d}..{g_hi:5d} '
              f'deg {deg[0]:7.1f}..{deg[1]:6.1f}  {source}{"" if ok else "  <-- PROBLEM"}')
        out['joints'][key] = {'joint': j1['joint'], 'zero_raw': zero, 'direction_sign': sign, 'range_raw': [lo, hi],
                              'range_deg': [round(d, 1) for d in deg], 'range_source': source,
                              'angle_formula': j1['angle_formula']}
    if args.out:
        args.out.write_text(json.dumps(out, ensure_ascii=False, indent=2) + '\n')
        print('wrote', args.out)


if __name__ == '__main__':
    main()
