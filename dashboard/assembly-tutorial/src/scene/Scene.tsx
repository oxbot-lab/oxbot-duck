import { useCallback, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { PARTS } from '../data/load';
import { t } from '../i18n';
import type { StepSpec, Vec3 } from '../data/types';
import { calProgress } from '../calib/session';
import { liveImu } from '../calib/live';
import { poseSegments, segmentOf } from '../calib/kinematics';
import { currentStage, hiddenByStage, litBy, stageTargets, unrevealed } from '../handsOn';
import { useBench } from '../servoid/bench';
import { usePlayer } from '../store';
import { stateAt } from '../timeline/timeline';
import { registry, type PartHandle } from './registry';
import { useViewport, type TutorialView } from './viewport';

/** 场景单位为毫米。CAD 的 Z 轴朝上，坐标 (x, y, z) 在 three 中为 (x, z, −y)。 */
const cadToThree = (v: Readonly<Vec3>, out: THREE.Vector3) => out.set(v[0], v[2], -v[1]);
const EDGE_OPACITY = 0.55;
const DETECTED_GREEN = '#16A34A';
const DETECTED_GLOW = 0.55;
const HIGHLIGHT_GLOW = 0.22;
/** 画面上移的比例，为字幕留出空间。 */
const SUBTITLE_SHIFT = 0.07;

const LIVE_PIVOT: Vec3 = [0, 0, 110];
/** 实时检查完成后，镜头移到机器鸭正前方。 */
const FACE_TARGET: Vec3 = [10, 0, 158];
const FACE_FROM: Vec3 = [860, 0, 210];
const liveScratch = { g: new THREE.Vector3(), down: new THREE.Vector3(0, -1, 0), want: new THREE.Quaternion(), turn: new THREE.Quaternion(), up: new THREE.Vector3(0, 1, 0), pivot: new THREE.Vector3(), moved: new THREE.Vector3() };

// 每个视图有自己的节点。主画面会按零件改变透明度、描边和发光，材质也要单独复制。
function addParts(model: THREE.Group, segments: Map<string, number>) {
  const root = model.clone(true);
  for (const node of root.children) {
    const id = node.userData?.id as string | undefined;
    if (!id) continue;
    const info = PARTS.find((part) => part.id === id);
    if (info) segments.set(id, segmentOf(info));
    const handle: PartHandle = { node, base: node.position.clone(), meshMaterials: [], lineMaterials: [], lineColor: new THREE.Color(), baseOpacity: [] };
    node.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        const mesh = child;
        const material = (mesh.material as THREE.MeshStandardMaterial).clone();
        mesh.material = material;
        // 保留漫反射并加强环境反射，让抛光轴承与钢制螺丝可辨。
        if (material.metalness > 0.95) {
          material.metalness = 0.5;
          material.roughness = Math.min(material.roughness, 0.16);
          material.envMapIntensity = 5.5;
        } else if (material.metalness > 0.8) {
          material.envMapIntensity = 3.0;
        }
        handle.meshMaterials.push(material);
        handle.baseOpacity.push(material.opacity);
      } else if (child instanceof THREE.LineSegments) {
        const line = child;
        const material = (line.material as THREE.LineBasicMaterial).clone();
        material.transparent = true;
        material.opacity = EDGE_OPACITY;
        line.material = material;
        handle.lineColor.copy(material.color);
        handle.lineMaterials.push(material);
      }
    });
    node.visible = false;
    registry.parts.set(id, handle);
  }
  root.scale.setScalar(1000);
  return root;
}

function addAnnotations(group: THREE.Group, step: StepSpec, accent: THREE.Color) {
  for (const wire of step.wires ?? []) {
    const segments = 160;
    const radial = 8;
    const color = wire.color ?? '#2563EB';
    const curve = new THREE.CatmullRomCurve3(wire.points.map((point) => cadToThree(point, new THREE.Vector3())), false, 'catmullrom', 0.15);
    const mesh = new THREE.Mesh(new THREE.TubeGeometry(curve, segments, wire.radius ?? 0.9, radial, false), new THREE.MeshStandardMaterial({ color, roughness: 0.5 }));
    registry.wires.set(wire.id, { mesh, segments, radial, color });
    group.add(mesh);
  }
  for (const [i, marker] of (step.markers ?? []).entries()) {
    const [x0, y0, z0, x1, y1, z1] = marker.box;
    const pad = 0.8;
    const box = new THREE.BoxGeometry(x1 - x0 + 2 * pad, z1 - z0 + 2 * pad, y1 - y0 + 2 * pad);
    const fill = new THREE.Mesh(box, new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.22, depthTest: false, depthWrite: false }));
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color: accent, transparent: true, depthTest: false }));
    fill.renderOrder = 9;
    edges.renderOrder = 10;
    const markerGroup = new THREE.Group();
    markerGroup.add(fill, edges);
    markerGroup.visible = false;
    group.add(markerGroup);
    registry.markers.set(i, markerGroup);
  }
}

function clearAnnotations(group: THREE.Group) {
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
      obj.geometry.dispose();
      obj.material.dispose();
    }
  });
  group.clear();
  registry.wires.clear();
  registry.markers.clear();
}

function createScene(model: THREE.Group, gl: THREE.WebGLRenderer): TutorialView {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 2, 8000);
  camera.position.set(320, 220, 320);
  gl.toneMapping = THREE.NeutralToneMapping;
  gl.toneMappingExposure = 1;
  const environment = new RoomEnvironment();
  const generator = new THREE.PMREMGenerator(gl);
  const reflections = generator.fromScene(environment, 0.03);
  scene.environment = reflections.texture;
  scene.environmentIntensity = 0.5;
  environment.dispose();
  generator.dispose();
  const key = new THREE.DirectionalLight('#ffffff', 1.7);
  key.position.set(260, 420, 340);
  const fill = new THREE.DirectionalLight('#ffffff', 0.45);
  fill.position.set(-300, 160, -260);
  const segments = new Map<string, number>();
  const modelRoot = addParts(model, segments);
  const annotations = new THREE.Group();
  scene.add(modelRoot, annotations, new THREE.HemisphereLight('#ffffff', '#9aa3ad', 0.5), key, fill);
  const controls = new OrbitControls(camera, gl.domElement);
  controls.minDistance = 30;
  controls.maxDistance = 2500;
  controls.addEventListener('start', () => usePlayer.getState().set({ userCamera: true }));
  let previousStep: StepSpec | undefined;
  const liveJoints: { shown: Record<number, number>; poses: Map<number, { q: THREE.Quaternion; t: THREE.Vector3 }> | null } = { shown: {}, poses: null };
  const scratch = {
    v: new THREE.Vector3(), target: new THREE.Vector3(), position: new THREE.Vector3(), pivot: new THREE.Vector3(),
    axis: new THREE.Vector3(), q: new THREE.Quaternion(), accent: new THREE.Color(getComputedStyle(gl.domElement).getPropertyValue('--color-accent').trim() || '#D6001C'), color: new THREE.Color(),
    green: new THREE.Color(DETECTED_GREEN),
  };

  function update(size: { width: number; height: number }) {
    const player = usePlayer.getState();
    const { timeline, time, userCamera } = player;
    const frame = stateAt(timeline, time);
    const { v, target, position, pivot, axis, q, accent, color, green } = scratch;
    // 操作区已检测到的部件显示为绿色。
    const step = timeline.steps[frame.stepIndex]!;
    if (previousStep !== step.spec) {
      clearAnnotations(annotations);
      addAnnotations(annotations, step.spec, accent);
      previousStep = step.spec;
    }
    const spec = step.spec.handsOn;
    const bench = useBench.getState();
    const stagesDone = !spec ? 0 : currentStage(spec, { connected: bench.link !== null, scanned: bench.found !== null, found: bench.found ?? [], cal: calProgress() },
        [], player.handsOnReached[step.id] ?? 0);
    const lit = litBy(spec, stagesDone);
    // 按当前实际操作阶段显示接线，手动跳过时显示完整结果。
    const waitingParts = player.handsOnDone[step.id] ? null : unrevealed(spec, stagesDone);

    // 当前需要接入的舵机闪烁，未轮到的舵机保持原色。
    const asked = stageTargets(spec, stagesDone);
    const pulse = 0.75 + 0.45 * Math.sin(performance.now() / 260);

    // 实时关节检查用实机关节角度摆放每个部件，缓动滤除读数抖动。
    const liveAngles = liveImu.joints && performance.now() - liveImu.at < 1500 ? liveImu.joints : null;
    if (liveAngles) {
      for (const [key, value] of Object.entries(liveAngles)) {
        const id = Number(key);
        const shown = liveJoints.shown[id] ?? value;
        liveJoints.shown[id] = shown + 0.4 * (value - shown);
      }
      liveJoints.poses = new Map([...poseSegments(liveJoints.shown)].map(([segment, pose]) => [segment, {
        q: new THREE.Quaternion(pose.q.x, pose.q.z, -pose.q.y, pose.q.w),
        t: cadToThree(pose.t, new THREE.Vector3()).multiplyScalar(0.001),
      }]));
    } else {
      liveJoints.poses = null;
      liveJoints.shown = {};
    }

    for (const [id, state] of frame.parts) {
      const handle = registry.parts.get(id);
      if (!handle) continue;
      const { node } = handle;
      node.visible = state.visible && state.opacity > 0.01 && !waitingParts?.hidden.has(id) && !(spec && hiddenByStage(spec, stagesDone, id));
      if (!node.visible) continue;

      // 以装好时的位置为原点叠加平移和转动。节点坐标的单位为米。
      cadToThree(state.offset, v).multiplyScalar(0.001);
      node.position.copy(handle.base);
      node.quaternion.identity();
      // 先算零件自身的旋转，再算整个子装配的朝向。
      for (const turn of [state.rotation, state.pose]) {
        if (!turn) continue;
        cadToThree(turn.axis, axis).normalize();
        q.setFromAxisAngle(axis, (turn.angle * Math.PI) / 180);
        cadToThree(turn.pivot, pivot).multiplyScalar(0.001);
        node.position.sub(pivot).applyQuaternion(q).add(pivot);
        node.quaternion.premultiply(q);
      }
      node.position.add(v);
      const segmentPose = liveJoints.poses?.get(segments.get(id) ?? 0);
      if (segmentPose) {
        node.position.applyQuaternion(segmentPose.q).add(segmentPose.t);
        node.quaternion.premultiply(segmentPose.q);
      }

      handle.meshMaterials.forEach((material, i) => {
        const guide = waitingParts?.guide.has(id) ?? false;      // 待接线缆用半透明显示
        const opacity = state.opacity * handle.baseOpacity[i]! * (guide ? 0.4 : 1);
        const translucent = opacity < 0.999;
        if (material.transparent !== translucent) {
          material.transparent = translucent;
          material.needsUpdate = true;
        }
        material.opacity = opacity;
        material.depthWrite = opacity > 0.5;
        const detected = lit.parts.has(id);
        const glow = asked.wanted.has(id) ? pulse : asked.others.has(id) ? 0 : state.highlight;
        material.emissive.copy(detected ? green : accent);
        material.emissiveIntensity = detected ? DETECTED_GLOW : guide ? 0.9 : HIGHLIGHT_GLOW * glow;
      });
      for (const material of handle.lineMaterials) {
        material.opacity = EDGE_OPACITY * state.opacity + (1 - EDGE_OPACITY) * state.highlight * state.opacity;
        material.color.copy(lit.parts.has(id) ? green : color.copy(handle.lineColor).lerp(accent, state.highlight));
      }
    }

    // IMU 实时检查将机身测得的重力向量转到画面正下方。
    {
      const { g, down, want, pivot: lp, moved } = liveScratch;
      const live = liveImu.grav && performance.now() - liveImu.at < 1500 ? liveImu.grav : null;
      // 重力确定倾斜，再叠加陀螺仪给出的相对航向。
      if (live) {
        want.setFromUnitVectors(cadToThree(live, g).normalize(), down);
        want.premultiply(liveScratch.turn.setFromAxisAngle(liveScratch.up, (liveImu.yaw * Math.PI) / 180));
      } else {
        want.identity();
      }
      modelRoot.quaternion.slerp(want, live ? 0.35 : 1);
      cadToThree(LIVE_PIVOT, lp);
      modelRoot.position.copy(lp).sub(moved.copy(lp).applyQuaternion(modelRoot.quaternion));
    }

    const facing = !userCamera && player.faceUser;
    if (facing) {
      // 实时检查通过后，平滑转为正面视角。
      cadToThree(FACE_TARGET, target);
      cadToThree(FACE_FROM, position);
      const aspect = size.width / Math.max(size.height, 1);
      if (aspect < 1) position.sub(target).multiplyScalar(1 / aspect).add(target);
      camera.position.lerp(position, 0.08);
      controls.target.lerp(target, 0.08);
      controls.update();
    } else if (!userCamera) {
      cadToThree(frame.camera.target, target);
      cadToThree(frame.camera.position, position);
      // 镜头按竖直视角取景，窄屏适当退远。
      const aspect = size.width / Math.max(size.height, 1);
      if (aspect < 1) position.sub(target).multiplyScalar(1 / aspect).add(target);
      camera.position.copy(position);
      if (camera.fov !== frame.camera.fov) {
        camera.fov = frame.camera.fov;
        camera.updateProjectionMatrix();
      }
      controls.target.copy(target);
      controls.update();
    }
    // 向上移一点，避免字幕遮住零件。
    if (camera.view?.fullWidth !== size.width || camera.view?.fullHeight !== size.height) {
      camera.setViewOffset(size.width, size.height, 0, size.height * SUBTITLE_SHIFT, size.width, size.height);
    }
    camera.updateMatrixWorld();

    // 标签跟随所属零件。
    for (const callout of step.spec.callouts ?? []) {
      const element = registry.callouts.get(callout.part);
      const info = timeline.parts.get(callout.part);
      const state = frame.parts.get(callout.part);
      if (!element || !info || !state) continue;
      const shift = callout.offset ?? [0, 0, 0];
      cadToThree([info.center[0] + state.offset[0] + shift[0], info.center[1] + state.offset[1] + shift[1], info.center[2] + state.offset[2] + shift[2]], v).project(camera);
      const shown = state.visible && v.z < 1 && frame.localTime >= (callout.start ?? 0) && frame.localTime < (callout.end ?? Infinity);
      element.style.opacity = shown ? '1' : '0';
      if (callout.counter) {
        const { from, to, start, end } = callout.counter;
        const u = Math.min(Math.max((frame.localTime - start) / (end - start), 0), 1);
        const label = (typeof callout.text === 'string' ? callout.text : callout.text[timeline.lang]).replace('{n}', String(Math.round(from + (to - from) * u)));
        if (element.textContent !== label) element.textContent = label;
      }
      element.style.transform = `translate(-50%, -50%) translate(${((v.x + 1) / 2) * size.width}px, ${((1 - v.y) / 2) * size.height}px)`;
    }

    // 高亮框跟随零件，只在本步骤指定的时间区间显示。
    (step.spec.markers ?? []).forEach((marker, i) => {
      const line = registry.markers.get(i);
      const label = registry.markerLabels.get(i);
      const shift = marker.part ? frame.parts.get(marker.part)?.offset ?? [0, 0, 0] : [0, 0, 0];
      const shown = frame.localTime >= (marker.start ?? 0) && frame.localTime < (marker.end ?? step.duration);
      const [x0, y0, z0, x1, y1, z1] = marker.box;
      if (line) {
        line.visible = shown;
        cadToThree([(x0 + x1) / 2 + shift[0], (y0 + y1) / 2 + shift[1], (z0 + z1) / 2 + shift[2]], line.position);
        const pulse = 0.5 + 0.5 * Math.sin(frame.localTime * 7);
        ((line.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = 0.14 + 0.16 * pulse;
      }
      if (label) {
        cadToThree([(x0 + x1) / 2 + shift[0], (y0 + y1) / 2 + shift[1], z1 + shift[2] + 5], v).project(camera);
        label.style.opacity = shown && v.z < 1 ? '1' : '0';
        label.style.transform = `translate(-50%, -100%) translate(${((v.x + 1) / 2) * size.width}px, ${((1 - v.y) / 2) * size.height}px)`;
      }
    });

    for (const [id, progress] of frame.wires) {
      const wire = registry.wires.get(id);
      if (!wire) continue;
      wire.mesh.geometry.setDrawRange(0, Math.round(progress * wire.segments) * wire.radial * 6);
      (wire.mesh.material as THREE.MeshStandardMaterial).color.set(lit.wires.has(id) ? DETECTED_GREEN : wire.color);
    }
    return true;
  }

  usePlayer.getState().set({ modelReady: true });
  return {
    camera, scene, update,
    dispose() {
      controls.dispose();
      clearAnnotations(annotations);
      for (const handle of registry.parts.values()) {
        for (const material of handle.meshMaterials) material.dispose();
        for (const material of handle.lineMaterials) material.dispose();
      }
      registry.parts.clear();
      reflections.dispose();
      usePlayer.getState().set({ modelReady: false });
    },
  };
}

export function Scene() {
  const lang = usePlayer((s) => s.lang);
  const ready = usePlayer((s) => s.modelReady);
  const [failed, setFailed] = useState(false);
  const onError = useCallback(() => setFailed(true), []);
  const host = useViewport(createScene, onError);
  return <>
    <div ref={host} style={{ position: 'absolute', inset: 0 }} />
    {failed ? <div className="viewport-status" role="status">三维模型未能显示。你仍可查看步骤、播放旁白和字幕。</div>
      : !ready && <div className="viewport-status" role="status">{t('loading', lang)}</div>}
  </>;
}
