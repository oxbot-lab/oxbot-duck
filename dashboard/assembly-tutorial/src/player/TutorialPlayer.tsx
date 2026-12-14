import { useLayoutEffect } from 'react';
import { loadAudioManifest } from '../data/load';
import { usePlayer } from '../store';
import { Tutorial } from './Tutorial';

function openStepFromAddress() {
  const player = usePlayer.getState();
  const step = player.timeline.steps.find((item) => item.id === location.hash.slice(1));
  if (step) player.goStep(step.index);
}

void loadAudioManifest().then((manifest) => {
  const player = usePlayer.getState();
  if (manifest) player.setAudio(manifest);
  player.set({ audioChecked: true });
});

export default function TutorialPlayer() {
  useLayoutEffect(() => {
    openStepFromAddress();
    window.addEventListener('hashchange', openStepFromAddress);
    const unsubscribe = usePlayer.subscribe((state, previous) => {
      if (state.stepIndex !== previous.stepIndex) {
        history.replaceState(null, '', `#${state.timeline.steps[state.stepIndex].id}`);
      }
    });
    return () => {
      window.removeEventListener('hashchange', openStepFromAddress);
      unsubscribe();
    };
  }, []);

  return <Tutorial />;
}
