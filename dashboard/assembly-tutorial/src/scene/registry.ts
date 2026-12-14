// WebGL 场景和文字层共用的对象。每帧直接更新位置与样式。
import type { Color, LineBasicMaterial, Mesh, MeshStandardMaterial, Object3D, Vector3 } from 'three';

export interface PartHandle {
  node: Object3D;
  /** 装好时节点在 GLB 坐标系中的位置，单位为米。 */
  base: Vector3;
  meshMaterials: MeshStandardMaterial[];
  lineMaterials: LineBasicMaterial[];
  lineColor: Color;
  /** 每种材质原始的不透明度，包装袋本身是半透明的。 */
  baseOpacity: number[];
}

export const registry = {
  parts: new Map<string, PartHandle>(),
  callouts: new Map<string, HTMLElement>(),
  wires: new Map<string, { mesh: Mesh; segments: number; radial: number; color: string }>(),
  markers: new Map<number, Object3D>(),
  markerLabels: new Map<number, HTMLElement>(),
};
