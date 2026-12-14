#!/usr/bin/env python3
"""Write the walk policy ONNX as C: weights in the chosen format (--weights), float
normalizer and biases, and self-test vectors whose expected outputs use those same
weights (for int8 also the board's int16 input steps).

  fp16      IEEE half floats
  int8-row  int8 with one float scale per row
  int8-g32  int8 with one float scale per 32 inputs of a row

Only the graph the vendor exports is accepted: Sub, Div, then Gemm (transB) with
Elu between them. Anything else stops the build instead of being guessed at.

--image writes the same model as a model file for the external flash instead
(docs/protocol.md "MODELS"): a 128-byte header, then the arrays laid
out as the board's policy_copy() writes them, then the self-test vectors. The
header carries how the walker runs the model: --action takes one of
ACTIONS below (by default --name), and the options after it change single
parameters, for a network trained another way.
"""
import argparse
import hashlib
import math
import struct
import zlib
from pathlib import Path

import numpy as np
import onnx
from onnx import helper, numpy_helper

OPS = ['Sub', 'Div', 'Gemm', 'Elu', 'Gemm', 'Elu', 'Gemm', 'Elu', 'Gemm']
ROW_ALIGN = 8  # POLICY_ROW_ALIGN in include/policy.h
WEIGHTS = {'fp16': (0, None), 'int8-row': (1, 'row'), 'int8-g32': (2, 32)}  # policy_weights_t, scale group
INPUT_STEPS = np.float32(32767.0)  # INPUT_STEPS in src/control/policy.c
IMAGE_MAGIC = b'DOMF'
IMAGE_VERSION = 5  # MODEL_FORMAT_VERSION in include/model_store.h; 2: parameters, no kind; 3: sounds;
# 4: no sounds, byte 91 zero (what an action sounds like is the board's setting, SOUND 04/05);
# 5: no centred flag (every action by hand waits for the sticks centred), the others renumbered

# How the walker runs a model (walker_params_t in include/walker.h, docs/protocol.md MODELS).
COMMANDS = {'sticks': 0, 'zero': 1, 'phase': 2, 'hold': 3}  # walker_command_t
TRIGGERS = {'hand': 0, 'fall': 1}                            # walker_trigger_t
ENDS_STOOD, STOOD_KNEES, FALL_RULE = 1, 2, 4                # WALKER_ENDS_STOOD ...
# The walk model and the five actions of 2026-11, with the parameters that keep how the firmware ran
# each in the previous model format (the vendor's runtime where it had one), except that in the current model format every action
# by hand starts only with the sticks centred (pick did not ask). tilt 0 is no limit; steps 0 runs
# until stood.
ACTIONS = {
    # The sticks; limp past 25 deg, or with a getup model the vendor's fall rule. Legs 0.35, head
    # 0.45 (the vendor's runtime, b401d85 policy.py).
    'walk': dict(command='sticks', flags=FALL_RULE, tilt=25, leg=0.35, head=0.45),
    # The vendor's 4 s pick: the phase turns once in 200 cycles, the mouth open while phi < 0.4. The
    # slot hands back at cycle 180: oxduck_rl trains back-to-back picks, so its network starts the
    # next one at the end of the cycle (pick_ox_v5_9500, 2026-11-15: from cycle 191); cycles
    # 160..190 are its still, upright part. Handed over at 200 (pick_ox_v5_9750, 2026-11-19), pitching
    # forward at 7..14 deg/s, the walk model swings the legs for about 0.5 s to catch it; at 180 the
    # pitch rate is near zero (the user chose 180, 2026-11-20). Sticks ignored while it runs (centred to
    # start, as every action by hand in the current model format); 55 deg, the vendor's
    # fall threshold, or with a getup model the fall rule.
    'pick': dict(command='phase', flags=FALL_RULE, tilt=55, steps=180, phase=200, mouth=80, leg=0.35, head=0.45),
    # The vendor's roll smoothing (0.15). Over once stood for 1 s, not before the vendor's 1.9 s, and
    # at 5 s (the training's roll episode) anyway.
    'roll': dict(command='zero', flags=ENDS_STOOD, steps=250, min=95, leg=0.15, head=0.15),
    # After a fall, from lying down: no tilt limit, no time limit, over once stood for 1 s.
    'getup': dict(command='zero', trigger='fall', flags=ENDS_STOOD, leg=0.45, head=0.45),
    # oxduck_rl's sit-stand: 1 (sit) while the switch is on; over once stood for 1 s with both knees
    # home after the switch is off (the vendor's sit settings).
    'sit': dict(command='hold', flags=ENDS_STOOD | STOOD_KNEES, tilt=25, leg=0.35, head=0.45),
    # oxduck_rl's Excited: a 3 s episode, its phase turning once in it.
    'expressive': dict(command='phase', tilt=25, steps=150, phase=150, leg=0.35, head=0.45),
    # oxduck_rl's Shy (2026-11-28): as Excited but a 3.5 s episode.
    'shy': dict(command='phase', tilt=25, steps=175, phase=175, leg=0.35, head=0.45),
}
HEADER_BYTES = 128
NAME_BYTES = 32


def attrs(node):
    return {a.name: helper.get_attribute_value(a) for a in node.attribute}


def load(raw):
    model = onnx.load_from_string(raw)
    graph = model.graph
    if [n.op_type for n in graph.node] != OPS:
        raise SystemExit(f'unexpected graph {[n.op_type for n in graph.node]}')
    init = {t.name: numpy_helper.to_array(t) for t in graph.initializer}
    mean = init[graph.node[0].input[1]].reshape(-1).astype(np.float32)
    div = init[graph.node[1].input[1]].reshape(-1).astype(np.float32)
    layers = []
    for node in graph.node[2:]:
        a = attrs(node)
        if node.op_type == 'Elu':
            if a.get('alpha', 1.0) != 1.0:
                raise SystemExit('Elu alpha must be 1')
            continue
        if (a.get('alpha', 1.0), a.get('beta', 1.0), a.get('transA', 0), a.get('transB', 0)) != (1.0, 1.0, 0, 1):
            raise SystemExit(f'unsupported Gemm attributes {a}')
        layers.append((init[node.input[1]].astype(np.float32), init[node.input[2]].astype(np.float32)))
    width = mean.size
    for w, b in layers:
        if w.shape != (b.size, width):
            raise SystemExit(f'layer shape {w.shape} does not follow width {width}')
        width = b.size
    if mean.size != 61 or width != 14:
        raise SystemExit(f'expected 61 -> 14, got {mean.size} -> {width}')
    return mean, div, layers


def stride_for(n_in, group):
    align = ROW_ALIGN if group in (None, 'row') else math.lcm(ROW_ALIGN, group)
    return -(-n_in // align) * align


def quantize(w, stride, group):
    """int8 weights padded to stride, and float32 scales [out][stride / group]."""
    padded = np.zeros((w.shape[0], stride), np.float32)
    padded[:, :w.shape[1]] = w
    g = stride if group == 'row' else group
    blocks = padded.reshape(w.shape[0], stride // g, g)
    scale = (np.abs(blocks).max(axis=2) / 127.0).astype(np.float32)
    scale[scale == 0] = 1.0
    q = np.clip(np.round(blocks / scale[..., None]), -127, 127).astype(np.int8)
    return q.reshape(w.shape[0], stride), scale, g


def interleave(q):
    """Each 4 inputs as w0 w2 w1 w3, the order the SXTB16 pairs in src/control/policy.c expect."""
    return q.reshape(q.shape[0], -1, 4)[:, :, [0, 2, 1, 3]].reshape(q.shape)


# The self-test's inputs and the int8 reference use only steps that come out the same bit for bit
# on any IEEE double: a 32-bit xorshift for the inputs, sums in a fixed order, and expm1 from + - * /.
# The configurator converts an ONNX file in the browser the same way (its src/modules/models/onnx.ts)
# and its tests check that both make the same file.
LN2 = 0.6931471805599453
SELFTEST_SEED = 20261020


def selftest_inputs(mean, div, count):
    """count observation vectors, each input mean + div * z, z the sum of four uniforms on [0, 1)
    minus 2 times sqrt(3) (mean 0, variance 1), from a 32-bit xorshift; float64 math, then float32."""
    x = SELFTEST_SEED
    out = np.zeros((count, mean.size), np.float32)
    for i in range(count):
        for j in range(mean.size):
            z = 0.0
            for _ in range(4):
                x ^= (x << 13) & 0xFFFFFFFF
                x ^= x >> 17
                x ^= (x << 5) & 0xFFFFFFFF
                z += x / 4294967296.0
            out[i, j] = np.float32(float(mean[j]) + float(div[j]) * ((z - 2.0) * 1.7320508075688772))
    return out


def series(first, y, terms):
    """first + y + y^2/2! + ... (terms of them after first), the small ones added first."""
    t, parts = 1.0, []
    for k in range(1, terms + 1):
        t = t * y / k
        parts.append(t)
    total = 0.0
    for part in reversed(parts):
        total += part
    return first + total


def expm1_det(y):
    """e^y - 1 for y < 0 (the ELU), to about 1e-16, from + - * / only."""
    if y > -0.5:
        return series(0.0, y, 25)
    if y < -40.0:
        return -1.0
    k = int(np.floor(y / LN2 + 0.5))
    e = series(1.0, y - k * LN2, 25)
    for _ in range(-k):
        e /= 2.0
    return e - 1.0


def reference_int8(obs, mean, div, quantized):
    """float64 sums of the board's exact steps: float32 normalizer and int16 input
    rounding, int8 x int16 sums per group, then the scales, group after group."""
    result = []
    for o in obs:
        x = (o.astype(np.float32) - mean) / div
        for k, (q, scale, g, b, n_in, stride) in enumerate(quantized):
            xp = np.zeros(stride, np.float32)
            xp[:n_in] = x
            peak = np.float32(np.abs(xp).max())
            step = np.float32(peak / INPUT_STEPS) if peak > 0 else np.float32(1.0)
            v = (xp / step).astype(np.float32)
            xq = np.where(v >= 0, np.floor(v + np.float32(0.5)), -np.floor(np.float32(0.5) - v)).astype(np.int64)
            sums = (q.astype(np.int64).reshape(q.shape[0], -1, g) * xq.reshape(-1, g)).sum(axis=2)
            y = np.zeros(q.shape[0])
            for r in range(q.shape[0]):
                acc = 0.0
                for c in range(sums.shape[1]):
                    acc += float(sums[r, c]) * float(scale[r, c])
                y[r] = acc * float(step) + float(b[r])
                if k + 1 < len(quantized) and y[r] < 0:
                    y[r] = expm1_det(y[r])
            x = y.astype(np.float32)
        result.append(y)
    return np.array(result)


def reference(obs, mean, div, layers):
    """float64 forward pass with half-float weights: what the board should compute."""
    x = (obs.astype(np.float64) - mean) / div
    for k, (w, b) in enumerate(layers):
        x = x @ w.astype(np.float16).astype(np.float64).T + b.astype(np.float64)
        if k + 1 < len(layers):
            x = np.where(x >= 0, x, np.expm1(x))
    return x


def pad16(raw):
    return raw + bytes(-len(raw) % 16)


def image(args, sha, mean, div, layers, quantized, obs, expected, code, group):
    """The model file: header, then each array 16-byte aligned with zero padding,
    in policy_copy()'s order (src/control/policy.c), then the self-test vectors."""
    payload = pad16(mean.astype('<f4').tobytes()) + pad16(div.astype('<f4').tobytes())
    shapes = []
    for k, (w, b) in enumerate(layers):
        if group is None:
            stride = stride_for(w.shape[1], None)
            padded = np.zeros((w.shape[0], stride), np.float16)
            padded[:, :w.shape[1]] = w.astype(np.float16)
            payload += pad16(padded.astype('<f2').tobytes())
            shapes.append((w.shape[1], w.shape[0], stride, 0))
        else:
            q, scale, g, _, _, stride = quantized[k]
            payload += pad16(interleave(q).tobytes()) + pad16(scale.astype('<f4').tobytes())
            shapes.append((w.shape[1], w.shape[0], stride, g))
        payload += pad16(b.astype('<f4').tobytes())
    payload += pad16(obs.astype('<f4').tobytes()) + pad16(expected.astype('<f4').tobytes())
    label = (args.label or f'{args.name} {args.weights}').encode()
    if len(label) > NAME_BYTES:
        raise SystemExit(f'--label is {len(label)} bytes, at most {NAME_BYTES}')
    p = params(args)
    header = IMAGE_MAGIC + struct.pack('<HHBBHIII', IMAGE_VERSION, HEADER_BYTES, COMMANDS[p['command']], code, len(obs),
                                       len(payload), zlib.crc32(payload), int(sha[:8], 16))
    header += b''.join(struct.pack('<4H', *shape) for shape in shapes) + label.ljust(NAME_BYTES, b'\0')
    header += struct.pack('<BBBBHHHHff', TRIGGERS[p['trigger']], p['flags'], p['tilt'], 0, p['steps'], p['min'],
                          p['phase'], p['mouth'], p['leg'], p['head'])
    header = header.ljust(HEADER_BYTES - 4, b'\0')
    header += struct.pack('<I', zlib.crc32(header))
    assert len(header) == HEADER_BYTES
    return header + payload


PARAM_DEFAULTS = dict(trigger='hand', flags=0, tilt=0, steps=0, min=0, phase=0, mouth=0)


def params(args):
    """The action's parameters: its preset, then the single ones given."""
    p = {**PARAM_DEFAULTS, **ACTIONS[args.action]}
    for key in ('command', 'trigger', 'flags', 'tilt', 'steps', 'min', 'phase', 'mouth', 'leg', 'head'):
        value = getattr(args, f'p_{key}')
        if value is not None:
            p[key] = value
    return p


def f32(v):
    return float(np.float32(v)).hex() + 'f'


def rows(values, per_line, fmt):
    items = [fmt(v) for v in values]
    return ',\n'.join('    ' + ', '.join(items[i:i + per_line]) for i in range(0, len(items), per_line))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('onnx', type=Path)
    out_group = parser.add_mutually_exclusive_group(required=True)
    out_group.add_argument('--out', type=Path, help='C source')
    out_group.add_argument('--image', type=Path, help='model file for the external flash')
    parser.add_argument('--selftest', type=int, default=8, help='number of self-test vectors')
    parser.add_argument('--weights', choices=sorted(WEIGHTS), default='fp16')
    parser.add_argument('--name', default='walk', help='C symbols <name>_model and <name>_selftest')
    parser.add_argument('--label', help='--image: the name shown for the model (default "<name> <weights>")')
    parser.add_argument('--action', choices=sorted(ACTIONS), help='--image: how the walker runs it (default --name)')
    parser.add_argument('--command', dest='p_command', choices=sorted(COMMANDS))
    parser.add_argument('--trigger', dest='p_trigger', choices=sorted(TRIGGERS))
    parser.add_argument('--flags', dest='p_flags', type=int, help='ends when stood 1, knees 2, fall rule 4')
    parser.add_argument('--tilt', dest='p_tilt', type=int, help='limp past this many degrees; 0 no limit')
    parser.add_argument('--steps', dest='p_steps', type=int, help='cycles at 50 Hz; 0 until stood')
    parser.add_argument('--min-steps', dest='p_min', type=int)
    parser.add_argument('--phase-steps', dest='p_phase', type=int)
    parser.add_argument('--mouth-steps', dest='p_mouth', type=int)
    parser.add_argument('--leg-alpha', dest='p_leg', type=float)
    parser.add_argument('--head-alpha', dest='p_head', type=float)
    args = parser.parse_args()
    if args.action is None and args.name in ACTIONS:
        args.action = args.name
    raw = args.onnx.read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
    mean, div, layers = load(raw)

    obs = selftest_inputs(mean, div, args.selftest)
    code, group = WEIGHTS[args.weights]
    quantized = []
    if group is not None:
        for w, b in layers:
            stride = stride_for(w.shape[1], group)
            q, scale, g = quantize(w, stride, group)
            quantized.append((q, scale, g, b, w.shape[1], stride))
        expected = reference_int8(obs, mean, div, quantized).astype(np.float32)
    else:
        expected = reference(obs, mean, div, layers).astype(np.float32)

    if args.image:
        if args.action is None:
            raise SystemExit(f'--image needs --action {" or ".join(ACTIONS)}')
        data = image(args, sha, mean, div, layers, quantized, obs, expected, code, group)
        args.image.parent.mkdir(parents=True, exist_ok=True)
        args.image.write_bytes(data)
        print(f'wrote {args.image}: {len(data)} bytes ({args.name}, {args.weights}), payload crc32 '
              f'{zlib.crc32(data[HEADER_BYTES:]):08x}')
        return

    out = [
        f'/* Generated by tools/export_model.py from {args.onnx.name}; do not edit.',
        f' * sha256 {sha}. Weights: {args.weights}. */',
        '#include "policy.h"', '',
        f'static const float obs_mean[{mean.size}] = {{\n{rows(mean, 4, f32)}\n}};',
        f'static const float obs_div[{div.size}] = {{\n{rows(div, 4, f32)}\n}};',
    ]
    entries = []
    for k, (w, b) in enumerate(layers):
        # Zero weights pad each row to the stride (policy.h); the board zeroes
        # the matching inputs, so the sums do not change.
        shape = f'.bias = bias{k}, .in = {w.shape[1]}u, .out = {w.shape[0]}u'
        if group is None:
            stride = stride_for(w.shape[1], None)
            padded = np.zeros((w.shape[0], stride), np.float16)
            padded[:, :w.shape[1]] = w.astype(np.float16)
            half = padded.view(np.uint16).reshape(-1)
            out.append(f'static const _Alignas(16) uint16_t weight{k}[{half.size}] = {{\n'
                       f'{rows(half, 12, lambda v: f"0x{int(v):04x}")}\n}};')
            entries.append(f'{{.weight = weight{k}, {shape}, .stride = {stride}u}}')
        else:
            q, scale, g, _, _, stride = quantized[k]
            out.append(f'static const _Alignas(16) int8_t weight_q{k}[{q.size}] = {{\n'
                       f'{rows(interleave(q).reshape(-1), 16, lambda v: str(int(v)))}\n}};')
            out.append(f'static const float scale{k}[{scale.size}] = {{\n{rows(scale.reshape(-1), 4, f32)}\n}};')
            entries.append(f'{{.weight_q = weight_q{k}, .scale = scale{k}, {shape}, .stride = {stride}u, .group = {g}u}}')
        out.append(f'static const float bias{k}[{b.size}] = {{\n{rows(b, 4, f32)}\n}};')
    out.append(f'const policy_model_t {args.name}_model = {{')
    out.append('    .obs_mean = obs_mean, .obs_div = obs_div,')
    out.append('    .layer = {\n        ' + ',\n        '.join(entries) + '\n    },')
    out.append(f'    .onnx_sha_prefix = 0x{sha[:8]}u, .weights = {code}u')
    out.append('};')
    out.append('')
    out.append(f'static const float selftest_obs[{len(obs)}][{mean.size}] = {{')
    out.extend(f'  {{\n{rows(v, 4, f32)}\n  }},' for v in obs)
    out.append('};')
    out.append(f'static const float selftest_action[{len(obs)}][{expected.shape[1]}] = {{')
    out.extend(f'  {{\n{rows(v, 4, f32)}\n  }},' for v in expected)
    out.append('};')
    out.append(f'const policy_selftest_t {args.name}_selftest = {{{len(obs)}u, selftest_obs, selftest_action}};')
    out.append('')
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text('\n'.join(out))

    params = sum(w.size + b.size for w, b in layers)
    fp32_ref = obs.astype(np.float64)
    x = (fp32_ref - mean) / div
    for k, (w, b) in enumerate(layers):
        x = x @ w.astype(np.float64).T + b
        if k + 1 < len(layers):
            x = np.where(x >= 0, x, np.expm1(x))
    if group is None:
        weight_bytes = sum(stride_for(w.shape[1], None) * w.shape[0] for w, _ in layers) * 2
    else:
        weight_bytes = sum(q.size + scale.size * 4 for q, scale, *_ in quantized)
    print(f'wrote {args.out}: {params} parameters, {args.weights} weights {weight_bytes} bytes; '
          f'vs float32 weights on the self-test inputs: max {np.abs(expected - x).max():.2e} rad')


if __name__ == '__main__':
    main()
