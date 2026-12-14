// @vitest-environment jsdom
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

vi.hoisted(() => {
  localStorage.setItem('oxduck-configurator.lang', 'zh');
  history.replaceState(null, '', '/?demo#/drive');
});

import { App } from '../../src/app/App';
import { createDemoHandlers, registerModuleStrings } from '../../src/app/pages';
import { zh } from '../../src/i18n/zh';
import { ACTION_PARAMS, entriesOf, LIBRARY_ACTIONS } from '../../src/modules/models/library';
import { byHand } from '../../src/modules/models/protocol';
import { FakeModels } from '../../src/modules/models/sim';
import { configureModules, disconnect } from '../../src/store/connect';

test('模型库的手动动作显示专属封面和预览，自定义动作和加载失败的封面使用默认图', async () => {
  const handlers = createDemoHandlers();
  const models = handlers.find((handler): handler is FakeModels => handler instanceof FakeModels)!;
  const slots = models.store.slots;
  const pick = slots[1]!;
  const actions = LIBRARY_ACTIONS.filter((action) => byHand(ACTION_PARAMS[action]));
  actions.forEach((action, index) => {
    const entry = entriesOf(action)[0]!;
    slots[index + 1] = { ...pick, header: { ...pick.header!, params: ACTION_PARAMS[action], sha: entry.sha, payloadCrc: entry.payloadCrc, name: entry.name } };
  });
  slots[13] = { ...pick, header: { ...pick.header!, sha: 0, name: '' } };
  slots[14] = { ...pick, header: { ...pick.header!, sha: 0, name: 'custom 自定义动作' } };

  registerModuleStrings();
  configureModules({ demoHandlers: handlers });
  render(<App />);
  try {
    const custom = await screen.findByRole('button', { name: '自定义动作' }, { timeout: 8000 });
    for (const action of actions) {
      const tile = screen.getByRole('button', { name: zh[`action.${action}`] });
      const img = tile.querySelector('img');
      const path = `actions/${action}`;
      expect(img?.getAttribute('src')).toBe(`${import.meta.env.BASE_URL}${path}.jpg`);
      expect(img?.parentElement?.style.getPropertyValue('--motion-clip')).toBe(`url("${import.meta.env.BASE_URL}${path}.webp")`);
      for (const ext of ['jpg', 'webp']) {
        expect(existsSync(join('public', `${path}.${ext}`)), `${path}.${ext}`).toBe(true);
      }
    }
    const pickTile = screen.getByRole('button', { name: zh['action.pick'] });
    fireEvent.error(pickTile.querySelector('img')!);
    const unnamed = screen.getByRole('button', { name: '位置 13' });
    for (const tile of [custom, unnamed, pickTile]) {
      expect(tile.querySelector('img')?.getAttribute('src')).toBe(`${import.meta.env.BASE_URL}actions/default.jpg`);
      expect(tile.querySelector('.motion-art')).toBeNull();
    }
    expect(existsSync(join('public', 'actions', 'default.jpg'))).toBe(true);
  } finally {
    cleanup();
    await disconnect();
  }
});
