#!/usr/bin/env python3
"""Keep the RK3566 NPU busy: run one RKNN model back to back on a fixed random image.

Prints "ready" once the model is loaded, then the running inference count after
every frame (so the parent can count frames per second exactly). thermal_test.py starts two of
these (one process sends a frame, waits for the result, sends the next; with
two the NPU is busy ~84% instead of ~70%, measured 2026-11-11).

  python3 npu_load.py --seconds 20
"""
import argparse
import signal
import time

import numpy as np
from rknnlite.api import RKNNLite

ap = argparse.ArgumentParser()
ap.add_argument('--model', default='/usr/share/rknn_model_zoo/examples/yolov8/model/yolov8.rknn')
ap.add_argument('--size', type=int, default=640, help='square input size of the model')
ap.add_argument('--seconds', type=float, required=True)
a = ap.parse_args()
signal.signal(signal.SIGTERM, signal.default_int_handler)   # thermal_test stops it with SIGTERM

r = RKNNLite(verbose=False)
if r.load_rknn(a.model) != 0 or r.init_runtime() != 0:
    raise SystemExit('cannot load the model / start the NPU runtime')
img = np.random.default_rng(0).integers(0, 256, (1, a.size, a.size, 3), dtype=np.uint8)
print('ready', flush=True)

n = 0
end = time.monotonic() + a.seconds
try:
    while time.monotonic() < end:
        r.inference(inputs=[img])
        n += 1
        print(n, flush=True)
except KeyboardInterrupt:
    pass
finally:
    r.release()
