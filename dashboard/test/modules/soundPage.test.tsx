// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

vi.hoisted(() => {
  localStorage.setItem('oxduck-configurator.lang', 'zh');
  history.replaceState(null, '', '/?demo#/sound');
});

import { App } from '../../src/app/App';
import { createDemoHandlers, registerModuleStrings } from '../../src/app/pages';
import { TRACKS } from '../../src/modules/sound';
import { FakeSound } from '../../src/modules/sound/sim';
import { configureModules, disconnect } from '../../src/store/connect';

test('在声音页的出厂音库里选一首，调音量、让机器鸭放、停止', async () => {
  // jsdom 不会放音频：电脑试听的 play() 换成什么都不做
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const handlers = createDemoHandlers();
  const sound = handlers.find((handler): handler is FakeSound => handler instanceof FakeSound)!;
  registerModuleStrings();
  configureModules({ demoHandlers: handlers });
  render(<App />);
  try {
    const play = await screen.findByRole('button', { name: '在 Oxbot Duck 上播放' }, { timeout: 8000 });
    await waitFor(() => expect((play as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByRole('slider', { name: /点播音量/ }), { target: { value: '5' } });
    await waitFor(() => expect(sound.board.volume).toBe(5));
    const track = TRACKS.find((item) => item.track === 15)!;
    fireEvent.click(screen.getByRole('button', { name: `#15 · ${track.seconds} s`, hidden: true }));
    fireEvent.click(play);
    await waitFor(() => expect(sound.board.playing?.track).toBe(15));
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() => expect(sound.board.playing).toBeNull());
  } finally {
    cleanup();
    await disconnect();
    vi.restoreAllMocks();
  }
});
