// 架构规则：核心按层、功能按模块（src/modules/types.ts 是模块的约定）。
//
// 核心的几层，下层不能引用上层：protocol ← link ← capabilities ← session ← store；transport 只搬字节；sim 是模拟板子；
// services 是依赖注入（React Context）。菜单上的每一页都是一个功能模块（src/modules/<id>/）：模块只能引用核心
// （不含 store、session、link：连接和板子的数据经 services 拿，连接只露出 services/connection.ts 的 DuckConnection）
// 和 modules/types.ts，别的模块只能经它的 index.ts；模块里只有 sim.ts 能用 sim/，只有固件能用 transport/；
// 仓库里只有 store/connect.ts（连接的流程）能用 transport/、sim/ 的代码，store/duck.ts 只放状态；
// 核心的几层不能引用模块。app 是外壳，把模块和核心接起来。
// 界面层、services、模块和 i18n（react-i18next）能用 React；模块里的 protocol、logic、flow、sim、rule、store 不能。

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** import x from '…'、import '…'、export … from '…'、import('…')；单引号双引号都算 */
const importsOf = (text: string): string[] => [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*(['"])([^'"]+)\1/g)].map((m) => m[2]!);

/** 只算会留到运行时的 import：import type、export type 编译后就没了，不算 */
const valueImportsOf = (text: string): string[] =>
  [...text.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^'"]*?\bfrom\s*(['"])([^'"]+)\1/gm)].map((m) => m[2]!);

const parts = (path: string) => relative(SRC, path).split('/');
const layerOf = (path: string) => parts(path)[0]!;
/** modules/receiver/x.ts → receiver；modules/types.ts → types */
const moduleOf = (path: string) => (layerOf(path) === 'modules' ? parts(path)[1]!.replace(/\.tsx?$/, '') : null);
const isReact = (spec: string) => spec === 'react' || spec.startsWith('react-') || spec === '@tanstack/react-query';

const CORE = ['protocol', 'transport', 'link', 'capabilities', 'session', 'sim', 'store', 'services', 'i18n', 'ui'];

/** 每一层能引用哪些层（同层总可以） */
const ALLOWED: Record<string, string[]> = {
  protocol: [],
  transport: [],
  link: ['protocol'],
  capabilities: ['protocol', 'transport'],
  session: ['protocol', 'link', 'transport', 'capabilities'],
  sim: ['protocol', 'capabilities', 'transport'],
  i18n: [],
  store: ['protocol', 'capabilities', 'session', 'transport', 'sim', 'link'],
  services: ['protocol', 'capabilities', 'session', 'transport', 'link', 'store'],
  ui: [],
  modules: CORE.filter((layer) => !['store', 'session', 'link'].includes(layer)),
  app: ['*'],
  'main.tsx': ['*'],
};
const REACT_LAYERS = new Set(['app', 'ui', 'services', 'modules', 'i18n', 'main.tsx']);
/** 模块里这几种文件不用 React：Node 里能直接测 */
const PLAIN_ROLES = new Set(['protocol', 'logic', 'flow', 'sim', 'rule', 'store']);

test('src 下只有这几层，没有别的目录（页面都在 modules 里）', () => {
  const layers = new Set(files(SRC).map(layerOf));
  expect([...layers].filter((layer) => !(layer in ALLOWED) && layer !== 'vite-env.d.ts')).toEqual([]);
});

test('下层不引用上层，核心不引用模块，模块不直接碰 store，界面以外不用 React', () => {
  const problems: string[] = [];
  for (const path of files(SRC)) {
    const layer = layerOf(path);
    const role = moduleOf(path) && parts(path).length === 3 ? parts(path)[2]!.replace(/\.tsx?$/, '') : null;
    for (const spec of importsOf(readFileSync(path, 'utf8'))) {
      if (spec.startsWith('.')) {
        const target = layerOf(join(path, '..', spec));
        const allowed = ALLOWED[layer] ?? [];
        if (target !== layer && !allowed.includes('*') && !allowed.includes(target)) {
          problems.push(`${relative(SRC, path)} → ${spec}`);
        }
      } else if (isReact(spec) && (!REACT_LAYERS.has(layer) || (role && PLAIN_ROLES.has(role)))) {
        problems.push(`${relative(SRC, path)} uses React`);
      }
    }
  }
  expect(problems).toEqual([]);
});

test('模块之间只经对方的 index.ts；模块外面也只能用 index.ts 和 types.ts', () => {
  const problems: string[] = [];
  for (const path of files(SRC)) {
    const from = moduleOf(path);
    for (const spec of importsOf(readFileSync(path, 'utf8')).filter((s) => s.startsWith('.'))) {
      const targetPath = join(path, '..', spec);
      const to = moduleOf(targetPath);
      if (to === null || to === 'types' || to === from) {
        continue;
      }
      const rest = parts(targetPath).slice(2).join('/');
      if (rest !== '' && rest !== 'index' && rest !== 'index.ts') {
        problems.push(`${relative(SRC, path)} → ${spec}（要经 modules/${to}/index.ts）`);
      }
    }
  }
  expect(problems).toEqual([]);
});

/** 模块里能用 transport/ 的：它们自己驱动另一条通道（固件的 DFU 和蓝牙芯片通道） */
const TRANSPORT_MODULES = new Set(['firmware']);

test('模块里只有 sim.ts 能用 sim/，只有固件模块能用 transport/', () => {
  const problems: string[] = [];
  for (const path of files(join(SRC, 'modules'))) {
    const id = moduleOf(path)!;
    const file = parts(path).at(-1)!;
    for (const spec of importsOf(readFileSync(path, 'utf8')).filter((s) => s.startsWith('.'))) {
      const target = layerOf(join(path, '..', spec));
      // modules/types.ts 是模块的约定，里面要写 createSim 交出去的类型
      if (target === 'sim' && file !== 'sim.ts' && id !== 'types') {
        problems.push(`${relative(SRC, path)} → ${spec}（只有 sim.ts 能用 sim/）`);
      }
      if (target === 'transport' && !TRANSPORT_MODULES.has(id)) {
        problems.push(`${relative(SRC, path)} → ${spec}（连接经 services 拿）`);
      }
    }
  }
  expect(problems).toEqual([]);
});

test('仓库里只有 connect.ts 能用 transport/ 和 sim/ 的代码（只引用类型不算）', () => {
  const problems: string[] = [];
  for (const path of files(join(SRC, 'store')).filter((p) => parts(p).at(-1) !== 'connect.ts')) {
    for (const spec of valueImportsOf(readFileSync(path, 'utf8')).filter((s) => s.startsWith('.'))) {
      const target = layerOf(join(path, '..', spec));
      if (target === 'transport' || target === 'sim') {
        problems.push(`${relative(SRC, path)} → ${spec}（连接的流程放 store/connect.ts）`);
      }
    }
  }
  expect(problems).toEqual([]);
});

test('外壳不点名具体模块：只有登记表 pages.ts能引用模块，别的只能用 modules/types', () => {
  const allowed = new Set(['pages.ts']);
  const problems: string[] = [];
  for (const path of files(join(SRC, 'app')).filter((p) => !allowed.has(parts(p).at(-1)!))) {
    for (const spec of importsOf(readFileSync(path, 'utf8')).filter((s) => s.startsWith('.'))) {
      const target = moduleOf(join(path, '..', spec));
      if (target !== null && target !== 'types') {
        problems.push(`${relative(SRC, path)} → ${spec}（经 app/pages.ts 的登记表）`);
      }
    }
  }
  expect(problems).toEqual([]);
});

test('每个模块都有 index.ts 和 strings.ts', () => {
  const dir = join(SRC, 'modules');
  for (const id of readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory())) {
    const own = readdirSync(join(dir, id));
    expect(own, id).toContain('index.ts');
    expect(own, id).toContain('strings.ts');
  }
});
