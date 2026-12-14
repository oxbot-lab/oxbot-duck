#!/usr/bin/env python3
"""Convert a calibration or zero-pose file from the old numbering (XGO's: left leg 10-14, right leg 20-24)
to the official microduck's (left leg 20-24, right leg 10-14). Head IDs 30-34 stay.

  renumber_ids.py OLD.json --out NEW.json

Every top-level map keyed by servo ID (a calibration's "joints"; a zero pose's "q_ref_deg", "samples",
"report") gets its leg keys swapped. Values stay: they belong to the physical servo, which keeps them
when its ID is rewritten.
"""
import argparse
import json
from pathlib import Path

SWAP = {**{sid: sid + 10 for sid in range(10, 15)}, **{sid: sid - 10 for sid in range(20, 25)}}
NOTE = ("leg keys swapped from the old numbering (left leg 10-14) to the official microduck's (left leg 20-24, "
        "right leg 10-14) by tools/renumber_ids.py; values unchanged")


def per_id(value):
    return isinstance(value, dict) and bool(value) and all(k.isdigit() for k in value)


def renumber(data):
    """The same file with the leg keys of every per-ID map swapped; refuses a calibration already renumbered."""
    joints = data.get('joints', {})
    if 'renumbered' in data or (per_id(joints) and not joints.get('10', {}).get('joint', 'left_').startswith('left_')):
        raise ValueError('already in the official numbering')
    out = {k: {str(SWAP.get(int(i), int(i))): v for i, v in value.items()} if per_id(value) else value
           for k, value in data.items()}
    out['renumbered'] = NOTE
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('source', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    try:
        out = renumber(json.loads(args.source.read_text()))
    except ValueError as exc:
        raise SystemExit(f'{args.source}: {exc}')
    args.out.write_text(json.dumps(out, ensure_ascii=False, indent=2) + '\n')
    print('wrote', args.out)


if __name__ == '__main__':
    main()
