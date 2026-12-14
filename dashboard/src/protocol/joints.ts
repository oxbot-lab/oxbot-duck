// 关节的总线顺序（duck-onboard src/joints.c joint_ids，舵机编号同官方 microduck）：STATUS 的关节位置、SERVO_INFO、CALIBRATE 都按这个顺序。

export interface JointInfo {
  id: number;
  name: string;
}

export const JOINTS: readonly JointInfo[] = [
  { id: 20, name: 'left_hip_yaw' },
  { id: 21, name: 'left_hip_roll' },
  { id: 22, name: 'left_hip_pitch' },
  { id: 23, name: 'left_knee' },
  { id: 24, name: 'left_ankle' },
  { id: 10, name: 'right_hip_yaw' },
  { id: 11, name: 'right_hip_roll' },
  { id: 12, name: 'right_hip_pitch' },
  { id: 13, name: 'right_knee' },
  { id: 14, name: 'right_ankle' },
  { id: 30, name: 'neck_pitch' },
  { id: 31, name: 'head_pitch' },
  { id: 32, name: 'head_yaw' },
  { id: 33, name: 'head_roll' },
  { id: 34, name: 'mouth' },
];

export const jointById = (id: number): JointInfo | undefined => JOINTS.find((j) => j.id === id);
