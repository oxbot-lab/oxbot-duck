#!/usr/bin/env python3
"""Fetch only the pinned upstream source; never reset an existing dirty checkout."""
from pathlib import Path
import subprocess

root=Path(__file__).resolve().parents[1]
for line in (root/'dependencies.lock').read_text().splitlines():
    if not line.strip() or line.startswith('#'):
        continue
    name,url,revision=line.split()
    dest=root/'deps'/name
    if not dest.exists():
        dest.parent.mkdir(parents=True,exist_ok=True)
        subprocess.run(['git','init',str(dest)],check=True)
        subprocess.run(['git','-C',str(dest),'remote','add','origin',url],check=True)
        subprocess.run(['git','-C',str(dest),'fetch','--depth','1','origin',revision],check=True)
        subprocess.run(['git','-C',str(dest),'checkout','--detach',revision],check=True)
    actual=subprocess.check_output(['git','-C',str(dest),'rev-parse','HEAD'],text=True).strip()
    if actual!=revision:
        raise SystemExit(f'{dest}: expected {revision}, found {actual}; refusing to reset it')
    dirty=subprocess.check_output(['git','-C',str(dest),'status','--porcelain','--untracked-files=no'],text=True)
    if dirty.strip():
        raise SystemExit(f'{dest}: tracked files modified; refusing an unverifiable build')
    print(f'{name}: {revision}')
