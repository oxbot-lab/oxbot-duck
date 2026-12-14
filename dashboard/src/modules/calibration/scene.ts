// 引导标定旁边的三维整机模型：演示每一步怎么摆，最后一步跟着真机一起动。只用 three.js，不用 React，页面经 RobotStage.tsx 用它。
//
// 模型文件（robot/oxbot-duck.glb）的单位是米，这里放大成毫米；每个零件是根下面的一个节点，带着名字 id 和所在的部分 module。
// 模型坐标系是 x 向前、y 向左、z 向上，three.js 是 y 向上：模型的 (x, y, z) 对应 three 的 (x, z, −y)。
// 每一帧只按"现在是哪一步、真机的读数"算出该是什么样，再平滑地靠过去，不积累状态。

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Vec3 } from './kinematics';
import { poseSegments, segmentOf } from './kinematics';
import { pageZoom } from '../../ui/zoom';

/** zero 设零点（支架和夹具亮着）；level 放平；nose 向前低头 30°；live 跟着真机 */
export type SceneMode = 'zero' | 'level' | 'nose' | 'live';

/** 真机现在的样子：重力方向（机身坐标系，单位向量）、相对转向（度）、各关节角度（度，按舵机编号） */
export interface LivePose {
  grav: readonly [number, number, number] | null;
  yaw: number;
  deg: Readonly<Record<number, number>> | null;
}

const cadToThree = (v: Vec3, out: THREE.Vector3) => out.set(v[0], v[2], -v[1]);

const FOV = 32;
const EDGE_OPACITY = 0.55;
const GLOW = 0.3;
/** 站姿支架和颈部夹具：模型文件里算在道具里，标定时要显示 */
const JIG_IDS = new Set(['aux/StanceStand', 'aux/NeckJig']);
/** 头里这几样不属于这台机器人的标准配置，不显示 */
const HIDDEN = /^head\/Imported_(VerticalRK3566|DirectCPUFan|VerticalPM2Front|FanM2Hardware|FrontCamera|CameraScrew|FrontToF|TOF)/;
/** 低头：整机连同支架绕支架前沿这条横轴向前倾 */
const NOSE_PIVOT: Vec3 = [28, 0, 14.4];
const NOSE_DEG = 30;
/** 低头到位时镜头的目标往前挪多少毫米 */
const NOSE_SHIFT = 55;
/** 跟着真机倾的时候绕机身中间转 */
const LIVE_PIVOT: Vec3 = [0, 0, 110];
/** 放平那一步在支架底座上闪的框（模型坐标，毫米）：x0 y0 z0 x1 y1 z1 */
const LEVEL_BOX = [-60, -56, 10, 32, 56, 18] as const;
/**
 * 低头那一步立在前面的盒子：说明"用硬而直立的东西顶住，不要用手扶"。
 * 位置和高度在模型加载以后量出来（measureProp）。从侧面看，倾斜以后头的下沿和颈部支架的前沿在脖子上方合成一个倒 V 的豁口；
 * 盒子不正好塞在豁口里，而是再往前一点，只顶着头的下沿，和颈部支架之间留出空。
 * 盒子（前后 PROP_DEPTH、左右各 PROP_HALF_WIDTH 的直立长方体，比头还宽一点，所以从侧面看它在最前面、不会被别的零件挡住）就立在这个豁口正下方、能顶得最高的地方，
 * 顶面的两条棱一边挨着头、一边挨着颈部支架，哪边都不穿进去。
 * 在颈部支架前端往后 PROP_SEARCH_BACK、往前 PROP_SEARCH_AHEAD 毫米之间找。
 */
const NECK_BRACKET = /^head\/Part1[23]$/;
const PROP_SEARCH_BACK = 10;
const PROP_SEARCH_AHEAD = 60;
const PROP_DEPTH = 28;
const PROP_HALF_WIDTH = 56;
/** 盒子前后两条棱和机器人之间留的空，毫米：画面不是正侧面看，留一点才不会看着像蹭上了 */
const PROP_CLEAR = 3;
/** 盒子比"能顶得最高的地方"再往前挪多少毫米，离开颈部支架 */
const PROP_OFF_BRACKET = 8;
const PROP_COLOR = '#c9a27c';
/** 每一步从哪个方向看（模型坐标）和留多少边 */
const VIEWS: Record<Exclude<SceneMode, 'live'>, { direction: Vec3; margin: number }> = {
  zero: { direction: [1, -0.6, 0.3], margin: 1.05 },
  // 标定 IMU 的两小步从机器人的左侧看：画面里它脸朝左，低头时向左倾
  // 几乎是正侧面：盒子和机器人碰在哪、碰没碰上，从正侧面才看得准（斜着看，一前一后的两样东西会叠在一起）
  level: { direction: [0.06, 1, 0.14], margin: 1.25 },
  nose: { direction: [0.06, 1, 0.14], margin: 1.25 },
};
/** 跟着真机时正对着机器人看 */
const FACE_TARGET: Vec3 = [10, 0, 158];
// 镜头离目标约 640 mm（原来 850）：站着的机器鸭占画面高度八成左右
const FACE_FROM: Vec3 = [649, 0, 197];

/** 一个网格：顶点（x y z 连着排）和三角形的顶点序号；没有序号就是每三个顶点一个三角形 */
interface Cloud {
  /** 这个网格是哪个零件的 */
  id: string;
  points: Float32Array;
  index: ArrayLike<number> | null;
}

interface Part {
  node: THREE.Object3D;
  basePosition: THREE.Vector3;
  baseQuaternion: THREE.Quaternion;
  /** 跟着哪个关节动；0 是机身 */
  segment: number;
  jig: boolean;
  meshes: { material: THREE.MeshStandardMaterial; opacity: number }[];
  lines: THREE.LineBasicMaterial[];
}

export class RobotScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 2, 8000);
  private readonly controls: OrbitControls;
  private readonly observer: ResizeObserver;
  private readonly accent: THREE.Color;
  private readonly marker = new THREE.Group();
  private readonly prop = new THREE.Group();
  private readonly environment: THREE.Texture;
  private root: THREE.Object3D | null = null;
  private parts: Part[] = [];
  /** 机器人（不算支架）在 three 坐标里的中心和半径，毫米 */
  private readonly center = new THREE.Vector3(0, 130, 0);
  private radius = 160;
  private mode: SceneMode = 'zero';
  private live: (() => LivePose | null) | null = null;
  private userCamera = false;
  private snapCamera = true;
  private frame = 0;
  private last = 0;
  private disposed = false;
  // 现在显示成什么样（每帧向目标靠）
  private jigOpacity = 1;
  private glow = 1;
  private noseDeg = 0;
  private shownDeg: Record<number, number> = {};
  private readonly rootQuat = new THREE.Quaternion();
  private readonly tmp = {
    v: new THREE.Vector3(),
    target: new THREE.Vector3(),
    position: new THREE.Vector3(),
    pivot: new THREE.Vector3(),
    moved: new THREE.Vector3(),
    axis: new THREE.Vector3(),
    down: new THREE.Vector3(0, -1, 0),
    up: new THREE.Vector3(0, 1, 0),
    want: new THREE.Quaternion(),
    turn: new THREE.Quaternion(),
    q: new THREE.Quaternion(),
  };

  constructor(
    private readonly host: HTMLElement,
    accent: string,
  ) {
    this.accent = new THREE.Color(accent);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    // 画布按 CSS 像素定大小，整页放大以后实际显示得更大：像素比跟着乘上放大倍数，不然会糊
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2) * pageZoom());
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.renderer.domElement.style.display = 'block';
    host.appendChild(this.renderer.domElement);

    // 程序生成的摄影棚环境：白色外壳有柔和的明暗，轴承有东西可反射，不用下载贴图
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.environment = pmrem.fromScene(new RoomEnvironment(), 0.03).texture;
    pmrem.dispose();
    this.scene.environment = this.environment;
    this.scene.environmentIntensity = 0.5;
    this.scene.add(new THREE.HemisphereLight('#ffffff', '#9aa3ad', 0.5));
    const key = new THREE.DirectionalLight('#ffffff', 1.7);
    key.position.set(260, 420, 340);
    const fill = new THREE.DirectionalLight('#ffffff', 0.45);
    fill.position.set(-300, 160, -260);
    this.scene.add(key, fill);

    this.buildMarker();

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false;
    this.controls.minDistance = 30;
    this.controls.maxDistance = 2500;
    this.controls.addEventListener('start', () => {
      this.userCamera = true;
    });

    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(host);
    this.resize();
    this.frame = requestAnimationFrame(this.tick);
  }

  /** 读模型文件；读不到（文件没放）就抛错，页面显示说明 */
  async load(url: string): Promise<void> {
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const gltf = await loader.loadAsync(url);
    if (this.disposed) {
      return;
    }
    const root = gltf.scene;
    root.scale.setScalar(1000);
    const box = new THREE.Box3();
    const partBox = new THREE.Box3();
    /** 机器人（不算支架和夹具）每个网格的顶点（画面坐标、毫米）和三角形：量低头那一步的盒子用 */
    const clouds: Cloud[] = [];
    const vertex = new THREE.Vector3();
    root.updateMatrixWorld(true);
    for (const node of root.children) {
      const id = typeof node.userData.id === 'string' ? node.userData.id : null;
      const module = typeof node.userData.module === 'string' ? node.userData.module : '';
      const jig = id !== null && JIG_IDS.has(id);
      if (id === null || (!jig && (module === 'props' || HIDDEN.test(id)))) {
        node.visible = false;
        continue;
      }
      const part: Part = { node, basePosition: node.position.clone(), baseQuaternion: node.quaternion.clone(), segment: jig ? 0 : segmentOf(id, module), jig, meshes: [], lines: [] };
      node.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          // 每个零件用自己的材质，才能单独变透明、单独发亮
          const mesh = child as THREE.Mesh;
          const material = (mesh.material as THREE.MeshStandardMaterial).clone();
          mesh.material = material;
          // 抛光的金属（轴承、不锈钢螺丝）要有明显的反射才像钢：留一点漫反射的白，加强反射
          if (material.metalness > 0.95) {
            material.metalness = 0.5;
            material.roughness = Math.min(material.roughness, 0.16);
            material.envMapIntensity = 5.5;
          } else if (material.metalness > 0.8) {
            material.envMapIntensity = 3.0;
          }
          part.meshes.push({ material, opacity: material.opacity });
          if (!jig) {
            const positions = mesh.geometry.getAttribute('position');
            const cloud = new Float32Array(positions.count * 3);
            for (let i = 0; i < positions.count; i += 1) {
              vertex.fromBufferAttribute(positions, i).applyMatrix4(mesh.matrixWorld).toArray(cloud, 3 * i);
            }
            clouds.push({ id, points: cloud, index: mesh.geometry.getIndex()?.array ?? null });
          }
        } else if ((child as THREE.LineSegments).isLineSegments) {
          const line = child as THREE.LineSegments;
          const material = (line.material as THREE.LineBasicMaterial).clone();
          material.transparent = true;
          material.opacity = EDGE_OPACITY;
          line.material = material;
          part.lines.push(material);
        }
      });
      if (!jig) {
        box.union(partBox.setFromObject(node));
      }
      this.parts.push(part);
    }
    if (!box.isEmpty()) {
      const sphere = box.getBoundingSphere(new THREE.Sphere());
      this.center.copy(sphere.center);
      this.radius = sphere.radius;
    }
    this.measureProp(clouds);
    this.root = root;
    this.scene.add(root);
    this.snapCamera = true;
  }

  setMode(mode: SceneMode): void {
    if (mode !== this.mode) {
      this.mode = mode;
      this.userCamera = false;
    }
  }

  /** 跟着真机时每帧问一次现在的读数；null 是不跟 */
  setLive(source: (() => LivePose | null) | null): void {
    this.live = source;
  }

  /** 回到这一步默认的视角 */
  resetView(): void {
    this.userCamera = false;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.observer.disconnect();
    this.controls.dispose();
    this.scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      mesh.geometry?.dispose();
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
      for (const m of Array.isArray(material) ? material : material ? [material] : []) {
        m.dispose();
      }
    });
    this.environment.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  /**
   * 量出低头那一步盒子该立在哪、多高。clouds 是机器人各个网格，画面坐标（毫米，Y 向上）、还没倾斜。
   * 先照低头的角度绕支架前沿转过去，再从侧面看：每往前 1 毫米，机器人最低到哪（不管左右，画面上看着碰到就算碰到）。
   * 这条下沿在三角形的面上量，不能只看顶点：外壳上大块的平面只有角上有顶点，光看顶点盒子会戳进壳里。
   * 然后在脖子前面找一段 PROP_DEPTH 宽的地方，让盒子能顶得最高：那就是头和颈部支架之间的豁口。
   */
  private measureProp(clouds: readonly Cloud[]): void {
    const angle = (NOSE_DEG * Math.PI) / 180;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const [px, , pz] = NOSE_PIVOT;
    // 倾斜以后的坐标：每个顶点依次是向前、向上、向侧面
    const tilted = clouds.map(({ id, points, index }) => {
      const out = new Float32Array(points.length);
      for (let i = 0; i < points.length; i += 3) {
        const dx = points[i]! - px;
        const dz = points[i + 1]! - pz;
        out[i] = px + dx * cos + dz * sin;
        out[i + 1] = pz - dx * sin + dz * cos;
        out[i + 2] = points[i + 2]!;
      }
      return { id, points: out, index };
    });
    // 颈部支架（脖子两侧的两块板）倾斜以后最靠前到哪
    let neck = -Infinity;
    for (const { id, points } of tilted) {
      if (NECK_BRACKET.test(id)) {
        for (let i = 0; i < points.length; i += 3) {
          neck = Math.max(neck, points[i]!);
        }
      }
    }
    if (!Number.isFinite(neck)) {
      return;
    }
    // 下沿：从 from 起每 1 毫米一格，记这一格上方机器人最低的高度
    const from = Math.floor(neck - PROP_SEARCH_BACK - PROP_DEPTH);
    const bins = PROP_SEARCH_BACK + PROP_SEARCH_AHEAD + PROP_DEPTH + 1;
    const lowest = new Float32Array(bins).fill(Infinity);
    const to = from + bins;
    /** 面上每隔这么多毫米取一个点 */
    const STEP = 0.5;
    for (const { points, index } of tilted) {
      const corners = index ? index.length : points.length / 3;
      for (let t = 0; t + 2 < corners; t += 3) {
        const a = 3 * (index ? index[t]! : t);
        const b = 3 * (index ? index[t + 1]! : t + 1);
        const c = 3 * (index ? index[t + 2]! : t + 2);
        const af = points[a]!, ah = points[a + 1]!;
        const bf = points[b]!, bh = points[b + 1]!;
        const cf = points[c]!, ch = points[c + 1]!;
        // 整个三角形都在要看的这一段以外：不用看
        if (Math.max(af, bf, cf) < from || Math.min(af, bf, cf) >= to) {
          continue;
        }
        // 从侧面看只要向前、向上两个方向：按这两个方向上的大小取点
        const longest = Math.max(Math.hypot(bf - af, bh - ah), Math.hypot(cf - af, ch - ah), Math.hypot(cf - bf, ch - bh));
        const n = Math.min(600, Math.max(1, Math.ceil(longest / STEP)));
        for (let i = 0; i <= n; i += 1) {
          for (let k = 0; k <= n - i; k += 1) {
            const u = i / n;
            const v = k / n;
            const w = 1 - u - v;
            const bin = Math.floor(w * af + u * bf + v * cf) - from;
            if (bin >= 0 && bin < bins) {
              const h = w * ah + u * bh + v * ch;
              if (h < lowest[bin]!) {
                lowest[bin] = h;
              }
            }
          }
        }
      }
    }
    // 这一段上方机器人最低到哪（两头各多看 PROP_CLEAR 毫米：棱不蹭到）
    const lowOver = (start: number): number => {
      let low = Infinity;
      for (let k = Math.max(0, start - PROP_CLEAR); k <= Math.min(bins - 1, start + PROP_DEPTH + PROP_CLEAR - 1); k += 1) {
        low = Math.min(low, lowest[k]!);
      }
      return low;
    };
    // 先找豁口的顶：盒子放在哪一段能顶得最高
    const last = bins - PROP_DEPTH - 1;
    let peak = -1;
    let top = -Infinity;
    for (let start = 0; start <= last; start += 1) {
      const low = lowOver(start);
      if (Number.isFinite(low) && low > top) {
        top = low;
        peak = start;
      }
    }
    if (peak < 0) {
      return;
    }
    // 再从豁口的顶往前挪 PROP_OFF_BRACKET 毫米：盒子顶在头的下沿上，后面那条棱离颈部支架斜着的前沿远一点。
    // 正好放在豁口里的话，支架斜着悬在盒子后上角的上方，换个角度看就像插进了盒子里
    const start = Math.min(last, peak + PROP_OFF_BRACKET);
    top = lowOver(start);
    if (Number.isFinite(top) && top > pz + 20) {
      this.buildProp(from + start, from + start + PROP_DEPTH, pz, top - 0.5);
    }
  }

  private buildProp(x0: number, x1: number, table: number, top: number): void {
    const solid = new THREE.BoxGeometry(x1 - x0, top - table, 2 * PROP_HALF_WIDTH);
    const body = new THREE.Mesh(solid, new THREE.MeshStandardMaterial({ color: PROP_COLOR, roughness: 0.85, metalness: 0, transparent: true }));
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(solid),
      new THREE.LineBasicMaterial({ color: new THREE.Color(PROP_COLOR).multiplyScalar(0.55), transparent: true }),
    );
    this.prop.add(body, edges);
    cadToThree([(x0 + x1) / 2, 0, (table + top) / 2], this.prop.position);
    this.prop.visible = false;
    this.scene.add(this.prop);
  }

  private buildMarker(): void {
    const [x0, y0, z0, x1, y1, z1] = LEVEL_BOX;
    const pad = 0.8;
    const solid = new THREE.BoxGeometry(x1 - x0 + 2 * pad, z1 - z0 + 2 * pad, y1 - y0 + 2 * pad);
    const fill = new THREE.Mesh(solid, new THREE.MeshBasicMaterial({ color: this.accent, transparent: true, opacity: 0.22, depthTest: false, depthWrite: false }));
    fill.renderOrder = 9;
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(solid), new THREE.LineBasicMaterial({ color: this.accent, transparent: true, depthTest: false }));
    edges.renderOrder = 10;
    this.marker.add(fill, edges);
    cadToThree([(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], this.marker.position);
    this.marker.visible = false;
    this.scene.add(this.marker);
  }

  private resize(): void {
    const width = this.host.clientWidth;
    const height = this.host.clientHeight;
    if (width < 2 || height < 2) {
      return;
    }
    this.renderer.setSize(width, height, false);
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private readonly tick = (now: number): void => {
    if (this.disposed) {
      return;
    }
    this.frame = requestAnimationFrame(this.tick);
    const dt = Math.min((now - this.last) / 1000 || 0, 0.1);
    this.last = now;
    // 每秒靠近目标的比例：和帧率无关
    const ease = 1 - Math.exp(-dt * 6);
    const live = this.mode === 'live' ? (this.live?.() ?? null) : null;
    this.poseModel(live, ease, now);
    this.poseCamera(ease);
    this.renderer.render(this.scene, this.camera);
  };

  private poseModel(live: LivePose | null, ease: number, now: number): void {
    const { tmp } = this;
    const root = this.root;
    if (!root) {
      return;
    }
    this.jigOpacity += ((this.mode === 'live' ? 0 : 1) - this.jigOpacity) * ease;
    this.glow += ((this.mode === 'zero' ? 1 : 0) - this.glow) * ease;
    this.noseDeg += ((this.mode === 'nose' ? NOSE_DEG : 0) - this.noseDeg) * ease;

    // 各关节：跟着真机时按读到的角度摆（稍微平滑一下），否则回到零点姿势
    for (const key of Object.keys({ ...this.shownDeg, ...live?.deg })) {
      const id = Number(key);
      const shown = this.shownDeg[id] ?? 0;
      this.shownDeg[id] = shown + ((live?.deg?.[id] ?? 0) - shown) * Math.min(1, ease * 2.5);
    }
    const poses = poseSegments(this.shownDeg);
    const pulse = 0.75 + 0.25 * Math.sin(now / 320);
    for (const part of this.parts) {
      const { node } = part;
      node.position.copy(part.basePosition);
      node.quaternion.copy(part.baseQuaternion);
      const pose = part.segment ? poses.get(part.segment) : undefined;
      if (pose) {
        // 节点的位置是米，位姿是毫米
        tmp.q.set(pose.q.x, pose.q.z, -pose.q.y, pose.q.w);
        node.position.applyQuaternion(tmp.q).add(cadToThree(pose.t, tmp.v).multiplyScalar(0.001));
        node.quaternion.premultiply(tmp.q);
      }
      if (part.jig) {
        node.visible = this.jigOpacity > 0.01;
        for (const { material, opacity } of part.meshes) {
          const value = opacity * this.jigOpacity;
          const translucent = value < 0.999;
          if (material.transparent !== translucent) {
            material.transparent = translucent;
            material.needsUpdate = true;
          }
          material.opacity = value;
          material.depthWrite = value > 0.5;
          material.emissive.copy(this.accent);
          material.emissiveIntensity = GLOW * this.glow * pulse;
        }
        for (const material of part.lines) {
          material.opacity = EDGE_OPACITY * this.jigOpacity;
        }
      }
    }

    // 整机：跟着真机时让机身坐标系里的重力方向转到画面的"下"，再加上相对转向；低头那一步向前倾 30°
    let pivot = NOSE_PIVOT;
    if (live?.grav) {
      pivot = LIVE_PIVOT;
      tmp.want.setFromUnitVectors(cadToThree(live.grav, tmp.v).normalize(), tmp.down);
      tmp.want.premultiply(tmp.turn.setFromAxisAngle(tmp.up, (live.yaw * Math.PI) / 180));
      this.rootQuat.slerp(tmp.want, Math.min(1, ease * 3));
    } else {
      tmp.want.setFromAxisAngle(cadToThree([0, 1, 0], tmp.axis).normalize(), (this.noseDeg * Math.PI) / 180);
      this.rootQuat.slerp(tmp.want, this.mode === 'live' ? ease : 1);
    }
    root.quaternion.copy(this.rootQuat);
    cadToThree(pivot, tmp.pivot);
    root.position.copy(tmp.pivot).sub(tmp.moved.copy(tmp.pivot).applyQuaternion(this.rootQuat));

    // 盒子等机器人差不多倾到位了才出现，放平时收起来
    const propOpacity = Math.min(1, Math.max(0, (this.noseDeg - NOSE_DEG * 0.55) / (NOSE_DEG * 0.4)));
    this.prop.visible = propOpacity > 0.01 && this.prop.children.length > 0;
    if (this.prop.visible) {
      ((this.prop.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial).opacity = propOpacity;
      ((this.prop.children[1] as THREE.LineSegments).material as THREE.LineBasicMaterial).opacity = 0.7 * propOpacity;
    }

    this.marker.visible = this.mode === 'level';
    if (this.marker.visible) {
      ((this.marker.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = 0.14 + 0.16 * (0.5 + 0.5 * Math.sin(now / 140));
    }
  }

  private poseCamera(ease: number): void {
    if (this.userCamera) {
      return;
    }
    const { target, position } = this.tmp;
    const aspect = this.camera.aspect;
    if (this.mode === 'live') {
      cadToThree(FACE_TARGET, target);
      cadToThree(FACE_FROM, position);
    } else {
      const view = VIEWS[this.mode];
      target.copy(this.center);
      // 低头时整机往前倒、前面还立着盒子：镜头跟着往前挪，机器人和盒子才都在画面中间
      target.x += NOSE_SHIFT * (this.noseDeg / NOSE_DEG);
      const distance = (this.radius * view.margin) / Math.sin((FOV * Math.PI) / 360);
      cadToThree(view.direction, position).normalize().multiplyScalar(distance).add(target);
    }
    // 取景按竖直方向的视角算；竖着的窗口要退远一点
    if (aspect < 1) {
      position.sub(target).multiplyScalar(1 / aspect).add(target);
    }
    const k = this.snapCamera && this.root ? 1 : Math.min(1, ease * 0.9);
    if (this.root) {
      this.snapCamera = false;
    }
    this.camera.position.lerp(position, k);
    this.controls.target.lerp(target, k);
    this.camera.lookAt(this.controls.target);
    this.controls.update();
  }
}
