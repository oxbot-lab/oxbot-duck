#!/usr/bin/env python3
"""Write where a firmware image comes from (include/build_info.h, docs/protocol.md BUILD_INFO).

  gen_build_info.py --options BUILD/build-options.txt --out BUILD/generated/build_info.c --text BUILD/build-info.txt

CMake writes build-options.txt when it configures (one KEY=VALUE per line; file:KEY=PATH for an
input file) and runs this before every build. The text names:

  version the firmware's version, the VERSION file at the root of the tree: as it stands there for
          a release (nothing uncommitted and the tag v<VERSION> on this commit) and outside git (a
          source archive is taken at its word), with -dev after it for every other build
  commit  the git commit of the tree (unknown outside git)
  dirty   no, or yes and a fingerprint of the uncommitted changes: git diff HEAD plus every
          untracked, not ignored file (path and contents), sha256, first 16 hex digits
  options every build option as CMake resolved it
  files   the built-in network and the calibrations, path as given and the file's sha256

The generated C also carries what INFO answers in numbers (docs/protocol.md INFO), taken from the
same text so the two cannot disagree: the three numbers of version, whether it ends in -dev, whether
dirty is yes, the commit's first four bytes (zero outside git) and TARGET, the board's name.

No time stamp, so the same sources and options keep giving the same image. Both outputs are
rewritten only when their text changes, so an unchanged tree does not relink.
"""
import argparse
import hashlib
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FORMAT = 'Oxbot Duck build-info 1'


def git(*args):
    return subprocess.run(['git', '-C', str(ROOT), *args], capture_output=True, check=True).stdout


def source_state():
    try:
        commit = git('rev-parse', 'HEAD').decode().strip()
    except (OSError, subprocess.CalledProcessError):
        return 'unknown', 'unknown'
    digest = hashlib.sha256(git('diff', 'HEAD', '--binary', '--', '.'))
    untracked = sorted(p for p in git('ls-files', '--others', '--exclude-standard', '-z', '--', '.').split(b'\0') if p)
    for rel in untracked:
        digest.update(b'\0untracked\0' + rel + b'\0')
        path = ROOT / rel.decode()
        if path.is_file():
            digest.update(path.read_bytes())
    clean = not git('status', '--porcelain', '--untracked-files=all', '--', '.').strip()
    return commit, 'no' if clean else f'yes {digest.hexdigest()[:16]}'


def version(commit, dirty):
    text = (ROOT / 'VERSION').read_text().strip()
    if not re.fullmatch(r'\d+\.\d+\.\d+', text):
        raise SystemExit(f'VERSION holds {text!r}: it must be three numbers, like 1.2.3')
    if commit == 'unknown':
        return text
    released = dirty == 'no' and f'v{text}' in git('tag', '--points-at', 'HEAD').decode().split()
    return text if released else f'{text}-dev'


def sha16(path):
    p = Path(path)
    p = p if p.is_absolute() else ROOT / p
    return hashlib.sha256(p.read_bytes()).hexdigest()[:16]


def c_string(text):
    lines = []
    for line in text.splitlines(keepends=True):
        body = line.replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\n')
        lines.append(f'    "{body}"')
    return '\n'.join(lines)


BOARD_NAME_BYTES = 16  # BRIDGE_INFO_BOARD_SIZE (include/bridge.h)


def identity(lines):
    """INFO's numbers, from the lines of the text: (major, minor, patch), flags, commit bytes, board name."""
    fields = dict(line.split('=', 1) for line in lines[1:])
    numbers, _, suffix = fields['version'].partition('-')
    triple = [int(n) for n in numbers.split('.')]
    if max(triple) > 255:
        raise SystemExit(f"VERSION holds {numbers}: INFO has one byte for each number, at most 255")
    flags = (1 if suffix == 'dev' else 0) | (2 if fields['dirty'].startswith('yes') else 0)
    commit = bytes(4) if fields['commit'] == 'unknown' else bytes.fromhex(fields['commit'][:8])
    board = fields.get('TARGET', '')
    if not board or not board.isascii() or len(board) >= BOARD_NAME_BYTES:
        raise SystemExit(f'TARGET is {board!r}: INFO needs a name of 1 to {BOARD_NAME_BYTES - 1} ASCII characters')
    return triple, flags, commit, board


def write_if_changed(path, text):
    path = Path(path)
    if path.is_file() and path.read_text() == text:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--options', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True, help='generated C')
    parser.add_argument('--text', type=Path, required=True, help='the same text, next to the image')
    args = parser.parse_args()
    commit, dirty = source_state()
    lines = [FORMAT, f'version={version(commit, dirty)}', f'commit={commit}', f'dirty={dirty}']
    for raw in args.options.read_text().splitlines():
        if not raw.strip():
            continue
        if raw.startswith('file:'):
            key, path = raw[5:].split('=', 1)
            lines.append(f'{key}={path} sha256={sha16(path)}')
        else:
            lines.append(raw)
    text = '\n'.join(lines) + '\n'
    if not text.isascii() or len(text) > 0xffff:
        raise SystemExit('build info must be ASCII and shorter than 64 KiB')
    triple, flags, commit, board = identity(lines)
    write_if_changed(args.text, text)
    write_if_changed(args.out, '\n'.join([
        '/* Generated by tools/gen_build_info.py; do not edit. */',
        '#include "build_info.h"',
        '',
        'const char duck_build_info[] =',
        c_string(text) + ';',
        f'const uint16_t duck_build_info_len = {len(text)}u;',
        f"const uint8_t duck_build_version[3] = {{{', '.join(f'{n}u' for n in triple)}}};",
        f'const uint8_t duck_build_flags = {flags}u;',
        f"const uint8_t duck_build_commit[4] = {{{', '.join(f'0x{b:02x}u' for b in commit)}}};",
        f'const char duck_build_board[{BOARD_NAME_BYTES}] = "{board}";',
        '',
    ]))


if __name__ == '__main__':
    main()
