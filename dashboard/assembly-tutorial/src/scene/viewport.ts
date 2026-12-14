// 主画面与进度预览共用一份解码后的 GLB，各视图独立持有节点与需要修改的材质。
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { asset } from '../data/load';

let sharedModel: Promise<THREE.Group> | null = null;
let views = 0;

function disposeModel(root: THREE.Group) {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  root.traverse((child) => {
    if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
      geometries.add(child.geometry);
      for (const mat of [child.material].flat()) materials.add(mat);
    }
  });
  for (const mat of materials) {
    for (const value of Object.values(mat)) if (value instanceof THREE.Texture) textures.add(value);
    mat.dispose();
  }
  for (const texture of textures) {
    texture.dispose();
    const image = texture.source.data;
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close();
  }
  for (const geometry of geometries) geometry.dispose();
}

export interface TutorialView {
  camera: THREE.PerspectiveCamera;
  scene: THREE.Scene;
  // 返回 false 可以跳过这一帧的绘制（进度预览隐藏或没有变化）。
  update(size: { width: number; height: number }): boolean;
  dispose(): void;
}
type SetupView = (model: THREE.Group, renderer: THREE.WebGLRenderer) => TutorialView;

export function useViewport(setup: SetupView, onError: (err: unknown) => void) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const model = sharedModel ??= new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)
      .loadAsync(asset('models/oxbot-duck.glb')).then((gltf) => gltf.scene);
    views++;
    let mounted = true;
    let renderer: THREE.WebGLRenderer | undefined;
    let view: TutorialView | undefined;
    let observer: ResizeObserver | undefined;
    const size = { width: 0, height: 0 };
    void model.then((root) => {
      if (!mounted) return;
      const gl = renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      gl.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      const canvas = gl.domElement;
      canvas.style.cssText = 'display:block;width:100%;height:100%';
      element.appendChild(canvas);
      const active = view = setup(root, gl);
      const resize = () => {
        size.width = canvas.clientWidth;
        size.height = canvas.clientHeight;
        if (!size.width || !size.height) return;
        gl.setSize(size.width, size.height, false);
        active.camera.aspect = size.width / size.height;
        active.camera.updateProjectionMatrix();
      };
      observer = new ResizeObserver(resize);
      observer.observe(canvas);
      resize();
      gl.setAnimationLoop(() => {
        if (size.width && size.height && active.update(size)) gl.render(active.scene, active.camera);
      });
    }).catch((error: unknown) => { if (mounted) onError(error); });
    return () => {
      mounted = false;
      observer?.disconnect();
      if (renderer) {
        renderer.setAnimationLoop(null);
        view?.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
      }
      views--;
      // 等两个画面都卸载再释放共用的几何体与贴图。等待中的加载也走这条回收路径。
      if (!views) void model.then((root) => {
        if (!views && sharedModel === model) {
          sharedModel = null;
          disposeModel(root);
        }
      }, () => {
        if (!views && sharedModel === model) sharedModel = null;
      });
    };
  }, [setup, onError]);
  return host;
}
