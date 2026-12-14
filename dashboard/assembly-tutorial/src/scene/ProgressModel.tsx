import { useCallback, useMemo, useState } from 'react';
import * as THREE from 'three';
import { t } from '../i18n';
import { usePlayer } from '../store';
import { installedAt, type Timeline } from '../timeline/timeline';
import { useViewport, type TutorialView } from './viewport';

const VIEW = new THREE.Vector3(1, 0.3, 0.85).normalize();
const FOV = 24;

interface PreviewMesh {
  mesh: THREE.Mesh;
  original: THREE.Material;
}

/** 本章装入的机器鸭零件，排除包装等道具。 */
function chapterParts(timeline: Timeline, chapterIndex: number) {
  const chapter = timeline.chapters[chapterIndex]!;
  const ids = new Set<string>();
  for (const [id, part] of timeline.parts) {
    const appear = timeline.appearAt.get(id);
    if (part.module !== 'props' && appear !== undefined && appear >= chapter.start && appear < chapter.end) ids.add(id);
  }
  return ids;
}

function createPreview(model: THREE.Group, gl: THREE.WebGLRenderer): TutorialView {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, 1, 10, 4000);
  const root = new THREE.Group();
  root.scale.setScalar(1000);
  const light = new THREE.DirectionalLight('#fff', 1.6);
  light.position.set(300, 500, 400);
  scene.add(root, light, new THREE.HemisphereLight('#fff', '#9aa3ad', 1.4));
  gl.toneMapping = THREE.ACESFilmicToneMapping;
  const ghost = new THREE.MeshBasicMaterial({ color: '#8b95a1', transparent: true, opacity: 0.3, depthWrite: false });
  const accent = getComputedStyle(gl.domElement).getPropertyValue('--color-accent').trim() || '#D6001C';
  const active = new THREE.MeshStandardMaterial({ color: accent, roughness: 0.5 });
  const items = new Map<string, { node: THREE.Object3D; meshes: PreviewMesh[] }>();
  for (const node of model.children) {
    if (node.userData.module === 'props' || !node.userData.id) continue;
    const copy = node.clone(true);
    const meshes: PreviewMesh[] = [];
    copy.traverse((child) => {
      if (child instanceof THREE.LineSegments) child.visible = false;
      if (child instanceof THREE.Mesh) {
        const original = (child.material as THREE.Material).clone();
        original.transparent = false;
        original.opacity = 1;
        child.material = original;
        meshes.push({ mesh: child, original });
      }
    });
    items.set(node.userData.id as string, { node: copy, meshes });
    root.add(copy);
  }
  let currentChapter: Timeline['chapters'][number] | undefined;
  let ids = new Set<string>();
  let lastTime = -1;
  let width = -1;
  let height = -1;
  return {
    scene, camera,
    update(size) {
      const { timeline, stepIndex, time } = usePlayer.getState();
      const step = timeline.steps[stepIndex]!;
      if (!step.chapterIndex || step.preview.size) return false;
      const chapter = timeline.chapters[step.chapterIndex]!;
      if (chapter !== currentChapter) {
        currentChapter = chapter;
        ids = chapterParts(timeline, step.chapterIndex);
        const box = new THREE.Box3();
        for (const [id, { node }] of items) {
          node.visible = ids.has(id);
          if (!node.visible) continue;
          const [x0, y0, z0, x1, y1, z1] = timeline.parts.get(id)!.bbox;
          box.expandByPoint(new THREE.Vector3(x0, z0, -y0));
          box.expandByPoint(new THREE.Vector3(x1, z1, -y1));
        }
        const sphere = box.isEmpty() ? new THREE.Sphere(new THREE.Vector3(22, 152, 0), 170) : box.getBoundingSphere(new THREE.Sphere());
        const distance = (sphere.radius * 1.08) / Math.sin((FOV * Math.PI) / 360);
        camera.position.copy(VIEW).multiplyScalar(distance).add(sphere.center);
        camera.lookAt(sphere.center);
        lastTime = -1;
      }
      if (time === lastTime && width === size.width && height === size.height) return false;
      lastTime = time;
      width = size.width;
      height = size.height;
      for (const id of ids) {
        const state = installedAt(timeline, id, time);
        for (const { mesh, original } of items.get(id)?.meshes ?? []) {
          mesh.material = state === 'done' ? original : state === 'moving' ? active : ghost;
        }
      }
      return true;
    },
    dispose() {
      ghost.dispose();
      active.dispose();
      for (const item of items.values()) {
        for (const { original } of item.meshes) original.dispose();
      }
    },
  };
}

export function ProgressModel() {
  const timeline = usePlayer((s) => s.timeline);
  const chapterIndex = usePlayer((s) => s.timeline.steps[s.stepIndex]!.chapterIndex);
  const assembling = usePlayer((s) => s.timeline.steps[s.stepIndex]!.chapterIndex > 0 && !s.timeline.steps[s.stepIndex]!.preview.size);
  const lang = usePlayer((s) => s.lang);
  const ids = useMemo(() => chapterParts(timeline, chapterIndex), [timeline, chapterIndex]);
  const percent = usePlayer((s) => {
    let done = 0;
    for (const id of ids) if (installedAt(s.timeline, id, s.time) === 'done') done++;
    return ids.size ? Math.round(done * 100 / ids.size) : 0;
  });
  const title = timeline.chapters[chapterIndex]!.spec.title[lang];
  const [failed, setFailed] = useState(false);
  const onError = useCallback(() => setFailed(true), []);
  const host = useViewport(createPreview, onError);
  return (
    <div className={assembling ? 'progress-model' : 'progress-model is-hidden'} aria-label={`${title} ${t('overall', lang)} ${percent}%`}>
      <div ref={host} hidden={failed} />
      <div className="progress-caption"><span>{title} · {t('overall', lang)}</span><strong>{percent}%</strong></div>
      <div className="progress-track"><div style={{ width: `${percent}%` }} /></div>
    </div>
  );
}
