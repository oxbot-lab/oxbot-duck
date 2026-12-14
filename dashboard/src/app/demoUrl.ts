// 网址前面的 ?demo：打开页面时自动连演示用的模拟板子。?demo=ble 假装蓝牙口，&walk 让它在走路，
// &dfufail 演示"重启进不了 DFU"。只在打开页面时用一次：读完就从网址上去掉（forgetDemoUrl），
// 之后的历史记录都不带它，断开以后刷新、后退都不会又连上演示。再看演示从连接页的"看演示"进。
// 部署出去的网页不认这几个参数（照样从网址上去掉），只有 npm run dev 里能进演示。

const DEMO_PARAMS = ['demo', 'walk', 'dfufail'];

export interface DemoRequest {
  port: 'usb' | 'ble' | 'lan';
  walking: boolean;
  /** 下一次进 DFU 失败 */
  dfuFail: boolean;
}

let taken: { demo: DemoRequest | null } | null = null;

/** 网址的查询部分要不要连演示；dev 是不是 npm run dev，部署出去的网页一律不连 */
export function demoRequestOf(search: string, dev: boolean): DemoRequest | null {
  const params = new URLSearchParams(search);
  if (!dev || !params.has('demo')) {
    return null;
  }
  const kind = params.get('demo');
  const port = kind === 'ble' ? 'ble' : kind === 'lan' ? 'lan' : 'usb';
  return { port, walking: params.has('walk'), dfuFail: params.has('dfufail') };
}

/**
 * 打开页面时网址要不要连演示；读完就从网址上去掉。第一次读的结果记住，之后再读还是它：
 * 开发时 React 的严格模式把启动的 effect 跑两遍，第二遍不能当成没有 ?demo（那样会去自动连 USB，把演示顶掉）
 */
export function takeDemoFromUrl(): DemoRequest | null {
  if (!taken) {
    taken = { demo: demoRequestOf(location.search, import.meta.env.DEV) };
    forgetDemoUrl();
  }
  return taken.demo;
}

/** 去掉网址里演示用的参数，井号后面的（现在在哪一页）和历史记录的附带数据不动，不加一条历史记录 */
function forgetDemoUrl(): void {
  const params = new URLSearchParams(location.search);
  if (!DEMO_PARAMS.some((p) => params.has(p))) {
    return;
  }
  for (const p of DEMO_PARAMS) {
    params.delete(p);
  }
  const search = params.toString();
  history.replaceState(history.state, '', `${location.pathname}${search ? `?${search}` : ''}${location.hash}`);
}
