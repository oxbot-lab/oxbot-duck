// 连上以后有新版本就弹框（主控固件：模块登记的 useUpdateOffer），框里列出比板上新的每一份更新了什么：
// - 稍后更新：记住这一份（存在这个浏览器里），以后不再弹，出了更新的版本才再弹。Esc、点框外面也是它；
// - 立即更新：去那个模块的页面。这次打开网页不再弹别的；没更新的话，下次打开网页再弹。
// 一次只弹一个，按登记表的顺序：稍后更新了一个，接着问下一个（排在后面的，等前面的答完才去读版本）。
// 只在菜单的页里、连着板子、没有页面占着屏幕（正在刷、看刷完的结果）时弹。外壳不点名具体模块。

import { useLocation, useNavigate } from 'react-router';
import { create } from 'zustand';
import { translateIn, useT } from '../i18n';
import type { DuckModule, UpdateOffer } from '../modules/types';
import { useDuck } from '../store/duck';
import { Dialog } from '../ui/Dialog';
import { MODULES } from './pages';
import { useHold } from './screenHold';

const LATER_KEY = 'oxduck-configurator.updateLater';

/** 每个模块"稍后更新"记住的是哪一份（UpdateOffer.id）。读不了就当没记过 */
function readLater(): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(globalThis.localStorage?.getItem(LATER_KEY) ?? '{}');
    if (!saved || typeof saved !== 'object') {
      return {};
    }
    return Object.fromEntries(Object.entries(saved).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

/** later：每个模块稍后更新的是哪一份；went：这次打开网页点过"立即更新" */
const useOffers = create<{ later: Record<string, string>; went: boolean }>()(() => ({ later: readLater(), went: false }));

function updateLater(moduleId: string, id: string): void {
  const later = { ...useOffers.getState().later, [moduleId]: id };
  useOffers.setState({ later });
  try {
    globalThis.localStorage?.setItem(LATER_KEY, JSON.stringify(later));
  } catch {
    /* 存不了：这次打开网页不再弹，下次还会 */
  }
}

type Offering = DuckModule & { useUpdateOffer: () => UpdateOffer | null };
const OFFERING: readonly Offering[] = MODULES.filter((m): m is Offering => !!m.useUpdateOffer);

export function UpdateOffers() {
  const online = useDuck((s) => s.phase === 'online');
  const { holder } = useHold();
  const went = useOffers((s) => s.went);
  return online && !holder && !went ? <OfferFrom at={0} /> : null;
}

/** 从第 at 个模块问起：每个模块的钩子在自己的组件里调 */
function OfferFrom({ at }: { at: number }) {
  const m = OFFERING[at];
  return m ? <Offer key={m.id} module={m} useOffer={m.useUpdateOffer} at={at} /> : null;
}

function Offer({ module: m, useOffer, at }: { module: DuckModule; useOffer: () => UpdateOffer | null; at: number }) {
  const offer = useOffer();
  const later = useOffers((s) => s.later[m.id]);
  if (!offer || later === offer.id) {
    return <OfferFrom at={at + 1} />;
  }
  return <OfferDialog module={m} offer={offer} />;
}

function OfferDialog({ module: m, offer }: { module: DuckModule; offer: UpdateOffer }) {
  const { t, lang } = useT();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const later = () => updateLater(m.id, offer.id);
  const now = () => {
    useOffers.setState({ went: true });
    if (pathname !== `/${m.id}`) {
      void navigate(`/${m.id}`);
    }
  };
  return (
    <Dialog
      title={translateIn(m.id, 'update.title', lang)}
      onDismiss={later}
      actions={
        <>
          <button className="btn btn-glass" onClick={later}>
            {t('update.later')}
          </button>
          <button className="btn btn-primary" onClick={now}>
            {t('update.now')}
          </button>
        </>
      }
    >
      <div className="release-notes">
        {offer.releases.map((r) => (
          <section key={r.name}>
            <h3>{r.name}</h3>
            <ul>
              {r.notes[lang].map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
