import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { decodeCalibrate } from '../src/modules/calibration/protocol';
import { fromHex } from '../src/protocol/bytes';

export const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as T;

export interface Vector<D = Record<string, unknown>> {
  bytes: string;
  decoded: D;
}

export const bytesOf = (v: { bytes: string }) => fromHex(v.bytes);

/** 等微任务和已经到点的定时器都跑完 */
export const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** CALIBRATE：配置器的解码和 duck-onboard onboard.py decode_calib() 逐字段一致（两边的结构不同，按含义对应） */
export type PyCalib = Record<string, unknown> & { joints?: Record<string, number>[]; report?: Record<string, number>[] };

export function expectCalibrateLikePython(bytes: Uint8Array, py: PyCalib): void {
  const { header: h, block, report } = decodeCalibrate(bytes);
  const close = (a: number[], b: number[]) => a.forEach((x, i) => expect(Math.abs(x - b[i]!)).toBeLessThan(1e-12));
    // 进度和 servo_bridge.decode_progress() 的键一样
    expect(h.progress).toEqual(py.progress);
    expect([h.version, h.storage, h.joints_source, h.imu_source, h.preview_kinds, h.imu_poses, h.sample_count, h.stored_joints]).toEqual([
      py.version, py.storage, py.src_joints, py.src_imu, py.preview, py.imu_done, py.samples, py.stored_joints]);
    if (py.joints) {
      expect(block).toBeDefined();
      expect([block!.kinds, block!.joint_date]).toEqual([py.present, py.date]);
      expect(block!.imu_id).toEqual((py.imu_id as number).toString(16).padStart(8, '0'));
      expect(block!.joints).toEqual(py.joints);
      close(block!.mount, (py.rotation as number[][]).flat());
      close(block!.gyro_bias_dps, py.gyro_bias_dps as number[]);
    }
    if (py.report) {
      expect(report).toBeDefined();
      expect([report!.joints_state, report!.joints_result, report!.joints_pose, report!.joints_mask]).toEqual([py.joint_state, py.joint_result, py.joint_pose, py.joint_mask]);
      expect(report!.joints).toEqual(py.report);
      for (const name of ['level', 'nose'] as const) {
        const want = py[name] as { samples: number; state: number; result: number; accel_g: number[]; gyro_dps: number[]; std_accel_g: number; std_gyro_dps: number; max_angle_deg: number };
        const got = report![name];
        expect([got.samples, got.state, got.result]).toEqual([want.samples, want.state, want.result]);
        close(got.accel_g, want.accel_g);
        close(got.gyro_dps, want.gyro_dps);
        close([got.accel_std_g, got.gyro_std_dps, got.max_angle_deg], [want.std_accel_g, want.std_gyro_dps, want.max_angle_deg]);
      }
      expect([report!.compute_state, report!.compute_result]).toEqual([py.solve_state, py.solve_result]);
      close([report!.nose_angle_deg, report!.gyro_diff_dps], [py.tilt_deg as number, py.gyro_diff_dps as number]);
    }
}

/**
 * The smallest ONNX the board takes (src/modules/models/onnx.ts readOnnx, duck-onboard export_model.py): Sub (mean), Div,
 * then four Gemm (transB) with an Elu between each; 61 in, 14 out, `width` in each hidden layer. Made-up weights.
 */
export function makeOnnx(width = 8): Uint8Array {
  const varint = (n: number) => {
    const out: number[] = [];
    do {
      out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
      n >>>= 7;
    } while (n > 0);
    return out;
  };
  const bytesField = (no: number, body: number[]) => [...varint((no << 3) | 2), ...varint(body.length), ...body];
  const intField = (no: number, n: number) => [...varint(no << 3), ...varint(n)];
  const str = (s: string) => [...new TextEncoder().encode(s)];
  // TensorProto: dims 1, data_type 2 (1 = float), name 8, raw_data 9
  const tensor = (name: string, dims: number[], value: (i: number) => number) => {
    const raw = new Uint8Array(4 * dims.reduce((a, b) => a * b, 1));
    const v = new DataView(raw.buffer);
    for (let i = 0; i < raw.length / 4; ++i) {
      v.setFloat32(4 * i, value(i), true);
    }
    return [...dims.flatMap((d) => intField(1, d)), ...intField(2, 1), ...bytesField(8, str(name)), ...bytesField(9, [...raw])];
  };
  // NodeProto: input 1, output 2, op_type 4, attribute 5 (AttributeProto: name 1, i 3)
  const node = (op: string, inputs: string[], output: string, attrs: [string, number][] = []) => [
    ...inputs.flatMap((i) => bytesField(1, str(i))),
    ...bytesField(2, str(output)),
    ...bytesField(4, str(op)),
    ...attrs.flatMap(([name, value]) => bytesField(5, [...bytesField(1, str(name)), ...intField(3, value)])),
  ];
  const sizes = [61, width, width, width, 14];
  const nodes = [node('Sub', ['obs', 'mean'], 'centred'), node('Div', ['centred', 'div'], 'x0')];
  const inits = [tensor('mean', [61], () => 0), tensor('div', [61], () => 1)];
  for (let l = 0; l < 4; ++l) {
    nodes.push(node('Gemm', [`x${l}`, `w${l}`, `b${l}`], `g${l}`, [['transB', 1]]));
    inits.push(tensor(`w${l}`, [sizes[l + 1]!, sizes[l]!], (i) => (((i * 37) % 17) - 8) / 64), tensor(`b${l}`, [sizes[l + 1]!], (i) => i / 100));
    if (l < 3) {
      nodes.push(node('Elu', [`g${l}`], `x${l + 1}`));
    }
  }
  // ModelProto.graph 7; GraphProto: node 1, initializer 5
  return Uint8Array.from(bytesField(7, [...nodes.flatMap((n) => bytesField(1, n)), ...inits.flatMap((t) => bytesField(5, t))]));
}
