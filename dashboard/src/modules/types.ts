// 功能模块的约定。菜单上的每一页都是一个模块：一个功能一个文件夹（src/modules/<id>/）；
// 开发文档例外：整本手册一个文件夹，每章是菜单上的一页、登记成一个 DuckModule，页面各是一个文件（developerDocs/index.ts），
// 对外只经它的 index.ts 暴露一个 DuckModule 描述和少量公开接口；app/pages.ts 把模块注册进来，
// 菜单、路由、词条命名空间、演示用的模拟板子都由注册表生成。
//
// 一个模块里的文件，按角色起名（用不到的就不要）：
//   index.ts      对外的唯一出口：DuckModule 描述，加上别的模块或外壳要用的几样
//   rule.ts       这一页什么时候能用（FeatureRule：端点、要板子有哪条命令、松力）
//   protocol.ts   这个功能的命令：请求怎么编、回复怎么解、板子会拒绝的选择。纯函数，不碰浏览器
//   queries.ts    读板上的数据：直接发命令的函数，加上包着它们的 TanStack Query 钩子（缓存的键里带 sessionId，换了连接、板子重启过就重读）
//   logic.ts      页面上的判断：读到的数据、出的错怎么变成提示，按钮能不能按……纯函数，Node 里能测
//   flow.ts       多步的流程（采样、安装、刷写……）：普通的类或函数，不用 React，Node 里能测
//   store.ts      多步流程的进度和结果、要跨页面保留的状态：zustand 仓库，加上改它的动作
//   sim.ts        模拟板子怎么回答这个功能的命令（SimHandler），和演示用的假数据
//   strings.ts    中英文词条（i18next 命名空间 = id），菜单上的名字是其中的 nav
//   releases.ts   跟网页一起发布的固件版本，每一版更新了什么
//   update.ts     有新版本时连上就弹框（useUpdateOffer）
//   XxxPage.tsx   页面：连接和板子的数据只经 services 拿（useSession、useDuckState、useServices）
// 另外可以有放数据表的文件（比如声音的曲目表、模型库）。
//
// 状态和逻辑放哪（照 React 的通常做法）：
// 1. 判断写成纯函数，不用 React：放 logic.ts；只和 store 的状态有关的，可以放 store.ts
// 2. 读板子用 TanStack Query（queries.ts），包括打开页面自动读一次（enabled）
// 3. 多步流程的进度和结果、切页也要留着的状态，放 store.ts；动作显式接收这次连接，不把连接存成全局变量
// 4. 只属于这一页的简单状态（输入框、勾选、没保存的草稿）留在页面的 useState；
//    能由别的值算出来的就算出来，不用 useEffect 去同步（React 文档《You Might Not Need an Effect》）
// 5. 打开、关闭页面时连外部系统（登记要读遥控通道、离开时停下扫描）：useEffect 加清理函数
//
// 规矩（test/architecture.test.ts 检查）：模块只引用核心的几层（protocol、capabilities、services、i18n、ui，
// sim 只在 sim.ts 里，transport 只有固件）和本文件，不直接引用 store/、session/、link/：
// 连接经 services 拿，只露出 DuckConnection（services/connection.ts），要新东西就加在那里。
// 别的模块只能经它的 index.ts；核心的几层不能引用模块；protocol.ts、logic.ts、flow.ts、sim.ts、rule.ts、store.ts 不用 React。
//
// 核心只管连接本身要的命令：INFO（什么固件、有哪些命令）、STATUS、关节表（CALIBRATE 的"读正在用的"，好几页要用）、RC（好几页要用）、松力、重启进 DFU。
// 只有一个功能用的命令和它的编解码、模拟、流程，都放在那个模块里。

import type { ComponentType, LazyExoticComponent } from 'react';
import type { FeatureRule } from '../capabilities/capabilities';
import type { Lang, ModuleStrings } from '../i18n';
import type { SimChip, SimHandler } from '../sim/handler';

/** 左侧菜单的分组：看状态、调整、模型和固件 */
export type NavGroup = 'status' | 'tune' | 'maintain' | 'developer';

/** 占住屏幕时的样子：busy 是正在刷，连着板子也不能切到别的页 */
export interface ScreenHoldState {
  busy: boolean;
}

/**
 * 没连着板子也要占住屏幕的模块：更新固件时板子重启进 DFU、USB 断开。
 * 外壳从登记表里挨个问，不点名具体模块：有模块占着，就一直显示它那一页（busy 时连着板子也不能切走），
 * 没连着板子时顶栏显示它词条里的 hold.label，"返回连接页"、"断开"、到了连接页调 release。
 * 外壳的规矩都在 app/screenHold.ts（开头有一张状态表）。
 */
export interface ScreenHold {
  /** 现在占不占：null 是不占 */
  get(): ScreenHoldState | null;
  /** 占不占可能变了的时候通知外壳（模块仓库的 subscribe） */
  subscribe(listener: () => void): () => void;
  /** 用户点"返回连接页"：不再占。正在刷（busy）时外壳不会调 */
  release(): void;
}

/**
 * 没连机器鸭时，从连接页进这个模块（写入音频板、用 USB 救回主控）。
 * 点了打开 #/tool/<id>（简单外壳，连没连着机器鸭都一样）。这样的页面不能假定有连接
 */
export interface ConnectEntry {
  /** false：不在连接页列出，部署出去的网页用网址 #/tool/<id> 也打不开，只有 npm run dev 里能打开（同一本手册只列第一章；开发文档先不列） */
  listed?: boolean;
  /** 这个浏览器能不能用（用 USB 救回主控要 WebUSB）；不填就是能 */
  available?: () => boolean;
}

/** 一个版本更新了什么：每种语言几条，条数一样（test/i18n.test.ts 和别的词条一起查叫法、标点） */
export type ReleaseNotes = Readonly<Record<Lang, readonly string[]>>;

/**
 * 有新版本（模块的 useUpdateOffer）：外壳连上以后弹框，标题是模块词条里的 update.title，
 * 列出比板上新的每一份更新了什么，"立即更新"去这个模块的页面。规矩在 app/UpdateOffers.tsx
 */
export interface UpdateOffer {
  /** "稍后更新"记住的是它（最新那一份）：出了更新的版本，它变了，才再弹 */
  id: string;
  /** 比板上新的每一份，新的在前 */
  releases: readonly { name: string; notes: ReleaseNotes }[];
}

export interface DuckModule {
  /** 网址里的名字（#/switches），也是这个模块词条的命名空间 */
  id: string;
  /** 在菜单的哪一组；不写就不进菜单，只从连接页的入口（entry）进（用 USB 救回主控） */
  group?: NavGroup;
  /** 组里的顺序，小的在前 */
  order?: number;
  /** 这一页要什么才能用（端点、板子有没有它的命令、松力）；null 是不受限制 */
  rule: FeatureRule | null;
  /** 模块自己的词条；菜单上的名字是其中的 nav */
  strings: ModuleStrings;
  /** 页面组件；用 React.lazy 包起来就单独打包，打开这一页才下载 */
  Page: ComponentType | LazyExoticComponent<ComponentType>;
  /** 连接页"不连 Oxbot Duck 也能用"那一排里的入口。标题、说明是模块词条里的 entry.title、entry.desc */
  entry?: ConnectEntry;
  /** 没连着板子也要占住屏幕（更新固件、写音频板）；外壳的规矩见 ScreenHold。词条里要有 hold.label */
  hold?: ScreenHold;
  /**
   * 菜单上这一项旁边标的数（模型页：几个动作能装上更新的模型），0 不标。是个钩子，连着板子时外壳画菜单就调。
   * 鼠标悬停时的说明是模块词条里的 navBadge（{n} 是这个数）
   */
  useNavBadge?: () => number;
  /** 有没有新版本：是个钩子，连着板子、没有页面占着屏幕时外壳调；没有是 null。外壳怎么弹见 UpdateOffer */
  useUpdateOffer?: () => UpdateOffer | null;
  /** 演示用的模拟板子怎么回答这个模块的命令；整页共用一份（"更新固件"以后还在） */
  createSim?: () => SimHandler[];
  /** 演示的蓝牙板子上，板上蓝牙芯片自己的命令（ABF3/ABF4）怎么回答；整页共用一份 */
  createChip?: () => SimChip;
}
