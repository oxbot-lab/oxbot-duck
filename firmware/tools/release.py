#!/usr/bin/env python3
"""Build a release of the firmware from a tagged, clean tree.

  release.py [--out DIR]

The version is the VERSION file at the root of the tree. A release is that version on a commit:

  1. set VERSION, commit;
  2. git tag v<VERSION>;
  3. run this.

It refuses, and writes nothing, unless nothing is uncommitted, HEAD carries the tag v<VERSION>
and the Mac's tests pass. Then it builds the firmware from scratch and collects in
build/release/v<VERSION>/ (or DIR):

  oxbot-duck-firmware-v<VERSION>.bin              the image
  oxbot-duck-firmware-v<VERSION>.build-info.txt   where it came from: the text the image carries
  models/                                         the networks for the external flash's slots
  LICENSES.txt                                    notices for the firmware image
  SHA256SUMS

One image for every duck: what the GPS connector is for (the audio board, a computer) is a setting
on the board, not a build. The name carries the product, not the board: there is one
board (TARGET flow-aio45). A second one gets its own suffix.

The build has no time stamp: the same tag gives the same files, byte for byte.
"""
import argparse
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# The six default actions and the slot-0 walking policy from CMakeLists.txt.
MODEL_OPTIONS = ('PICK_MODEL', 'ROLL_MODEL', 'GETUP_MODEL', 'SIT_MODEL', 'EXPRESSIVE_MODEL', 'SHY_MODEL', 'MODEL')


def run(*command, what):
    result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True)
    if result.returncode != 0:
        sys.stderr.write((result.stdout + result.stderr)[-3000:])
        raise SystemExit(f'发布中止：{what}失败')
    return result.stdout


def git(*args):
    return subprocess.run(['git', '-C', str(ROOT), *args], capture_output=True, text=True, check=True).stdout


def fields(text):
    return dict(line.split('=', 1) for line in text.splitlines() if '=' in line)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', type=Path, help='where to put the release (default build/release/v<VERSION>)')
    args = parser.parse_args()

    version = (ROOT / 'VERSION').read_text().strip()
    if not re.fullmatch(r'\d+\.\d+\.\d+', version):
        raise SystemExit(f'VERSION 里是 {version!r}：要是三段数字，比如 1.2.3')
    tag = f'v{version}'
    changes = git('status', '--porcelain', '--untracked-files=all', '--', '.').splitlines()
    if changes:
        shown = '\n'.join('  ' + line for line in changes[:10])
        raise SystemExit(f'发布中止：有 {len(changes)} 处没提交的改动，先提交。\n{shown}')
    if tag not in git('tag', '--points-at', 'HEAD').split():
        raise SystemExit(f'发布中止：当前提交上没有 tag {tag}（VERSION 是 {version}）。\n'
                         f'  要发布这个提交：git tag {tag}\n  tag 在别的提交上：先切到那个提交，或者改 VERSION')

    out = (args.out or ROOT / 'build' / 'release' / tag).resolve()
    work = out / '_build'
    if out.exists():
        raise SystemExit(f'输出目录已存在，请指定新的 --out 目录：{out}')
    work.mkdir(parents=True)
    print(f'发布 {tag}（提交 {git("rev-parse", "HEAD").strip()[:12]}）')

    print('  测试 …')
    host = work / 'host'
    run('cmake', '--preset', 'host', '-B', str(host), what='配置测试')
    run('cmake', '--build', str(host), what='编译测试')
    passed = run('ctest', '--test-dir', str(host), what='测试')
    print('    ' + next(line for line in passed.splitlines() if 'tests passed' in line).strip())

    build = work / 'firmware'
    run('cmake', '--preset', 'flow-aio45', '-B', str(build), what='配置固件')
    run('cmake', '--build', str(build), what='编译固件')
    info = (build / 'build-info.txt').read_text()
    f = fields(info)
    if f.get('version') != version or f.get('dirty') != 'no':
        raise SystemExit(f'发布中止：固件里写的是 version={f.get("version")}、dirty={f.get("dirty")}，应该是 {version} 和 no')
    name = f'oxbot-duck-firmware-{tag}'
    shutil.copyfile(build / 'duck-onboard.bin', out / f'{name}.bin')
    (out / f'{name}.build-info.txt').write_text(info)
    print(f'  固件 {name}.bin，{(out / (name + ".bin")).stat().st_size} 字节')

    print('  模型 …')
    run('cmake', '--build', str(host), '--target', 'models', what='生成模型文件')
    cache = fields(re.sub(r':[A-Z]+=', '=', (host / 'CMakeCache.txt').read_text()))
    (out / 'models').mkdir()
    for option in MODEL_OPTIONS:
        model = ROOT / 'build' / 'models' / f'{Path(cache[option]).stem}-int8-g32.bin'
        shutil.copyfile(model, out / 'models' / model.name)

    if git('status', '--porcelain', '--untracked-files=all', '--', '.').strip():
        raise SystemExit('发布中止：编译改动了仓库里的文件')
    shutil.rmtree(work)
    shutil.copyfile(ROOT / 'LICENSES.txt', out / 'LICENSES.txt')
    files = sorted(p for p in out.rglob('*') if p.is_file())
    sums = ''.join(f'{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(out).as_posix()}\n' for p in files)
    (out / 'SHA256SUMS').write_text(sums)
    print(f'完成：{out}（{len(files)} 个文件和 SHA256SUMS）')


if __name__ == '__main__':
    main()
