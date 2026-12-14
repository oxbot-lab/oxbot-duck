// 三维模型里的十五个关节：每个关节带着哪些零件转、转轴在哪。引导标定最后的"整机检查"用它让画面里的模型跟着真机动。
//
// 转轴和轴心取自整机模型（舵机输出轴、轴承中心），模型坐标系：x 向前、y 向左、z 向上，毫米；模型摆的就是零点姿势。
// dir 是固件角度为正时绕 axis 转的方向（右手定则；−1 就是反过来转）。它照 duck-onboard 用的机器人模型来：
// 固件的关节角度就是走路网络看到的角度，网络是在那份模型（duck-onboard external/ 里的 robot_walk.xml）上练的，
// 模型里每个关节的转轴指向哪边，正角度就往哪边转。那份模型的坐标系和这里一样（x 向前、y 向左、z 向上），
// 关节的位置和这里只差一个平移，所以只要把它的转轴和这里的 axis 比一下正负。
// 两条腿不是简单的镜像：髋偏航、髋横滚两边同号，髋俯仰、膝、踝两边反号，膝又和髋俯仰、踝反号。
// 嘴在那份模型里没有（它只有十四个关节），方向还是推定的。真机上还没有逐个核对。

export type Vec3 = readonly [number, number, number];

export interface JointDef {
  /** 舵机编号，同 protocol/joints.ts */
  id: number;
  /** 上一级关节的编号；0 是机身 */
  parent: number;
  axis: Vec3;
  pivot: Vec3;
  dir: 1 | -1;
}

/** side：左腿 1、右腿 -1（y 向左）。俯仰方向的三个关节左右反号 */
const leg = (base: number, side: 1 | -1): JointDef[] => {
  const mirrored = (sign: 1 | -1): 1 | -1 => (sign * side) as 1 | -1;
  return [
    { id: base, parent: 0, axis: [0, 0, 1], pivot: [6.0, 17.5 * side, 116.8], dir: -1 },
    { id: base + 1, parent: base, axis: [1, 0, 0], pivot: [21.1, 17.5 * side, 102.5], dir: 1 },
    { id: base + 2, parent: base + 1, axis: [0, 1, 0], pivot: [4.0, 40.8 * side, 102.5], dir: mirrored(1) },
    { id: base + 3, parent: base + 2, axis: [0, 1, 0], pivot: [-31.8, 40.8 * side, 80.5], dir: mirrored(-1) },
    { id: base + 4, parent: base + 3, axis: [0, 1, 0], pivot: [-31.8, 33.3 * side, 38.5], dir: mirrored(1) },
  ];
};

export const JOINT_DEFS: readonly JointDef[] = [
  ...leg(20, 1),
  ...leg(10, -1),
  { id: 30, parent: 0, axis: [0, 1, 0], pivot: [27.0, 0, 157.7], dir: -1 },
  { id: 31, parent: 30, axis: [0, 1, 0], pivot: [27.0, 0, 207.7], dir: 1 },
  { id: 32, parent: 31, axis: [0, 0, 1], pivot: [27.0, 0, 226.4], dir: 1 },
  { id: 33, parent: 32, axis: [1, 0, 0], pivot: [26.0, 0, 243.4], dir: -1 },
  // 嘴：模型里没有这个关节，方向是推定的
  { id: 34, parent: 33, axis: [0, 1, 0], pivot: [27.1, 0, 246.9], dir: 1 },
];

/** 腿上的零件名（去掉 left / right 以后）跟着这条腿的第几个关节（0 是髋偏航，4 是踝） */
const LEG_RULES: [RegExp, number][] = [
  [/^(Foot|Sole|Cap|AnkleBearing(Inner|Outer)|(Sole|FootHorn)PT2?_?\d*|CapCenterScrew)$/, 4],
  [/^(Adapter|KneeDisc|KneeDiscScrew|Shank|AnkleServo|KneeBearingInner|(ShankBody|KneeHorn)PT2?_?\d*)$/, 3],
  [/^(HipServo|Plate|LegCover|KneeServo|HipBearingOuter|KneeBearingOuter|Cover(Knee|Hip)CenterScrew|Plate(Hip|Knee)PT2?_?\d*)$/, 2],
  [/^(HipFrame|RollBearing(Inner|Outer)|HipAdapter|HipBearingInner|(HipHorn|RollHorn)PT2?_?\d*)$/, 1],
  [/^(HipYawSeat|HipSpacer|RollServo|RollCenterScrew|YawBearingInner|(YawHorn|SeatRoll|SpacerSeat|SpacerBody)PT2?_?\d*)$/, 0],
];
const HEAD_RULES: [RegExp, number][] = [
  [/^(Servo30|Servo31|Part12|Part13|NeckPlatePT2_[LR]\d*)$/, 30],
  [/^(Part44|Bearing32Yaw|ForkPT2_[LR]\d*|ForkYawPT2?_?\d*)$/, 31],
  [/^(Part43|Servo32|Servo32CenterScrew|Bearing33(Near|Far)|Bracket(Yaw|Pitch)PT2?_?\d*)$/, 32],
  [/^(Part40|LowerTPU|ID34JawPT2?_?\d*)$/, 34],
];

/** 这个零件跟着哪个关节动（0：固定在机身上）。id、module 是模型文件里每个零件带的名字和所在的部分 */
export function segmentOf(id: string, module: string): number {
  if (module === 'legs') {
    const m = /^(right|left)(.+)$/i.exec(id);
    if (!m) {
      return 0;
    }
    const base = m[1]!.toLowerCase() === 'right' ? 10 : 20;
    const rule = LEG_RULES.find(([re]) => re.test(m[2]!));
    // 髋偏航舵机和它外圈的轴承装在机身里
    return rule ? base + rule[1] : 0;
  }
  if (module === 'head') {
    const name = id.replace(/^head\//, '');
    // 其余的都是头本身
    return HEAD_RULES.find(([re]) => re.test(name))?.[1] ?? 33;
  }
  return 0;
}

export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface SegmentPose {
  q: Quat;
  t: Vec3;
}

const mul = (a: Quat, b: Quat): Quat => ({
  x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
  y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
  z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
});

export const rotate = (q: Quat, v: Vec3): Vec3 => {
  const p = mul(mul(q, { x: v[0], y: v[1], z: v[2], w: 0 }), { x: -q.x, y: -q.y, z: -q.z, w: q.w });
  return [p.x, p.y, p.z];
};

/** 给定各关节的角度（度，按舵机编号），每一段在模型坐标系里的位姿：这一段上的点 p 到 q·p + t */
export function poseSegments(angles: Readonly<Record<number, number>>): Map<number, SegmentPose> {
  const out = new Map<number, SegmentPose>([[0, { q: { x: 0, y: 0, z: 0, w: 1 }, t: [0, 0, 0] }]]);
  const solve = (def: JointDef): SegmentPose => {
    const done = out.get(def.id);
    if (done) {
      return done;
    }
    const parent = def.parent === 0 ? out.get(0)! : solve(JOINT_DEFS.find((j) => j.id === def.parent)!);
    const half = ((angles[def.id] ?? 0) * def.dir * Math.PI) / 360;
    const s = Math.sin(half);
    const r: Quat = { x: def.axis[0] * s, y: def.axis[1] * s, z: def.axis[2] * s, w: Math.cos(half) };
    const rc = rotate(r, def.pivot);
    const local: Vec3 = [def.pivot[0] - rc[0], def.pivot[1] - rc[1], def.pivot[2] - rc[2]];
    const moved = rotate(parent.q, local);
    const pose: SegmentPose = { q: mul(parent.q, r), t: [moved[0] + parent.t[0], moved[1] + parent.t[1], moved[2] + parent.t[2]] };
    out.set(def.id, pose);
    return pose;
  };
  JOINT_DEFS.forEach(solve);
  return out;
}
