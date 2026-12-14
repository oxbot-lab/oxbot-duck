import { lazy, Suspense, useState } from 'react';
import type { Port } from '../../../src/transport/transport';
import { AccessGate } from './AccessGate';
import { readDeviceSerial } from './device';
import { hasDeviceHash, rememberDevice } from '../../../src/store/tutorialAccess';

const TutorialPlayer = lazy(() => import('../player/TutorialPlayer'));

export function TutorialEntry() {
  const [unlocked, setUnlocked] = useState(hasDeviceHash);

  async function verify(port: Port) {
    const serial = await readDeviceSerial(port);
    await rememberDevice(serial);
    setUnlocked(true);
  }

  if (!unlocked) return <AccessGate verify={verify} />;
  return (
    <Suspense fallback={<p className="tutorial-loading" role="status">正在打开装配教程…</p>}>
      <TutorialPlayer />
    </Suspense>
  );
}
