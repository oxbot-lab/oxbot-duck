// 实况页更新读数，三维画面逐帧使用。关节为 ID 对应的角度，机身姿态来自重力方向和相对航向角。
export const liveImu: {
  grav: [number, number, number] | null;
  joints: Readonly<Record<number, number>> | null;
  at: number;
  yaw: number;
} = { grav: null, joints: null, at: 0, yaw: 0 };
