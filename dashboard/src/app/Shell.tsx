// 页面的外壳。用哪个外壳由网址定（router.tsx），连接变了不换外壳：
// - Shell：菜单里的页（#/<id>），顶栏、左侧菜单、页面内容；要连着机器鸭；
// - ToolFrame：从连接页入口进的页（#/tool/<id>），只有一个简单的顶栏，连没连着机器鸭都一样；
// - Root：两种外壳和连接页外面的那一层，跳不跳都由它定。
// 谁占着屏幕、跳去哪、菜单和按钮锁不锁，规矩都在 screenHold.ts（开头有一张表）。外壳不点名具体模块。

import { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Navigate, NavLink, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import type { Blocker } from '../capabilities/capabilities';
import { locksPage, pageBlocker } from '../capabilities/capabilities';
import type { Lang, MessageKey } from '../i18n';
import { translateIn, useT } from '../i18n';
import type { DuckModule } from '../modules/types';
import { isLimp, LIMP_STATES } from '../protocol/status';
import { useFacts } from '../services/facts';
import { isStale, useDuck } from '../store/duck';
import { currentSession, disconnect } from '../store/connect';
import { Ambient } from '../ui/Ambient';
import { LockIcon } from '../ui/icons';
import { Brand, LangButton, ThemeButton } from './BarParts';
import { BuildStamp } from './BuildStamp';
import { moduleById, NAV_GROUPS, pagesIn, toolModule } from './pages';
import { BlockLeaving, cameFromOf, holdRules, releaseHolders, useConnected, useHold, usePinnedPath, useScreenHolder } from './screenHold';
import { UpdateOffers } from './UpdateOffers';

/** 菜单和页面标题上的名字：模块词条里的 nav */
const labelOf = (m: DuckModule, lang: Lang): string => translateIn(m.id, 'nav', lang);

/**
 * 换页：浏览器标签页的标题写上这一页的名字（开着好几个标签页时分得清），页面回到顶上
 * （外壳不换，不回顶的话会停在上一页滚到的地方）
 */
function usePageChange(pathname: string): void {
  const { t, lang } = useT();
  useEffect(() => {
    const m = moduleById(pathname.replace(/^\/(tool\/)?/, ''));
    document.title = m ? `${labelOf(m, lang)} · ${t('app.title')}` : t('app.title');
  }, [pathname, t, lang]);
  useLayoutEffect(() => {
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }, [pathname]);
}

/** 菜单、断开、回连接页锁着时为什么：正在刷时说在做什么（模块词条里的 hold.label），刷完没连着时说没连着 */
function useLockReason(): string {
  const { t, lang } = useT();
  const { holder } = useHold();
  return holder?.busy ? t('bar.navLocked', { job: translateIn(holder.module.id, 'hold.label', lang) }) : t('bar.navOffline');
}

/** 顶栏"松力"按钮：idle 平时；done 刚松力；already 本来就松着；failed 没收到板子的确认 */
type StopResult = 'idle' | 'stopping' | 'done' | 'already' | 'failed';

const STOP_LABEL: Record<StopResult, MessageKey> = {
  idle: 'bar.stop',
  stopping: 'bar.stopping',
  done: 'bar.stopped',
  already: 'bar.alreadyLimp',
  failed: 'bar.stopFailed',
};

function TopBar() {
  const { t, lang } = useT();
  const port = useDuck((s) => s.port);
  const simulated = useDuck((s) => s.simulated);
  const name = useDuck((s) => s.deviceName);
  const failures = useDuck((s) => s.failures);
  const phase = useDuck((s) => s.phase);
  const online = phase === 'online';
  const reconnecting = phase === 'reconnecting';
  // 松着力（开机、待命、已停下）时"松力"是浅灰的，平时不抢眼，位置不变；上着力、还没读到状态、连接不稳时是红的。
  // 自动起身卡住等重试（状态 7）不算：它可能自己再站起来
  const limp = useDuck((s) => s.status !== null && isLimp(s.status));
  // 谁占着屏幕；正在刷时断开、回连接页都是灰的（规矩在 screenHold.ts）
  const { holder, leaveLocked } = useHold();
  const lockReason = useLockReason();
  const [stop, setStop] = useState<StopResult>('idle');
  const stale = isStale(failures);
  const navigate = useNavigate();

  // 没连着板子、有模块占着屏幕（刷完板子还没回来）：放开，回连接页。正在刷时按钮是灰的
  const backToConnect = () => {
    releaseHolders();
    void navigate('/connect');
  };
  // 点了断开：不用这只机器鸭了。放开占着屏幕的页（刷写的结果），菜单的页没连着就去连接页（Root 按 screenHold.ts 跳）。
  // 正在刷时按钮是灰的
  const leave = () => {
    releaseHolders();
    void disconnect();
  };

  // 松力的结果在按钮上留几秒：板子几毫秒就回了，只闪一下"松力中…"看不出按到没有。
  // 本来就松着（待命、已停止、倒地）时机器鸭不会动，也要说出来
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(resetTimer.current), []);
  const goLimp = async () => {
    clearTimeout(resetTimer.current);
    const status = useDuck.getState().status;
    const wasLimp = status !== null && LIMP_STATES.has(status.state);
    setStop('stopping');
    let result: StopResult;
    try {
      await currentSession()?.stop();
      result = wasLimp ? 'already' : 'done';
    } catch {
      result = 'failed';
    }
    setStop(result);
    resetTimer.current = setTimeout(() => setStop('idle'), result === 'failed' ? 6000 : 2500);
  };

  return (
    <header className="topbar liquid">
      <Brand />
      <span className="topbar-spacer" />
      {online ? (
        <span className="link-chip" title={stale ? t('link.stale', { n: failures }) : (name ?? '')}>
          <span className={`dot${stale ? ' warn' : simulated ? ' demo' : ''}`} />
          <strong>{simulated ? `${t('port.demo')} · ` : ''}{port ? t(`port.${port}`) : ''}</strong>
          <span className="name">{name}</span>
        </span>
      ) : (
        // 没连着板子：更新固件途中板子在 DFU 里、刷完板子没回来
        <span className="link-chip">
          <span className="dot warn" />
          <strong>{reconnecting ? t('link.lanRetry') : holder ? translateIn(holder.module.id, 'hold.label', lang) : ''}</strong>
        </span>
      )}
      <ThemeButton className="hide-narrow" />
      <LangButton className="hide-narrow" />
      {online ? (
        <>
          <button className="btn btn-quiet" onClick={leave} disabled={leaveLocked} title={leaveLocked ? lockReason : undefined}>
            {t('bar.disconnect')}
          </button>
          <button
            className={`btn btn-stop${stop === 'failed' ? ' failed' : limp && !stale ? ' calm' : ''}`}
            onClick={() => void goLimp()}
            disabled={stop === 'stopping'}
            title={stop === 'failed' ? t('bar.stopFailedHint') : stop === 'already' ? t('bar.alreadyLimpHint') : undefined}
          >
            <span className="stop-square" />
            {t(STOP_LABEL[stop])}
          </button>
        </>
      ) : (
        // 没连着板子就没有可断开、可松力的：只留回连接页。刷写途中置灰而不是藏起来，按钮不会忽隐忽现
        <button
          className="btn btn-quiet"
          onClick={reconnecting ? leave : backToConnect}
          disabled={leaveLocked}
          title={leaveLocked ? lockReason : undefined}
        >
          {t(reconnecting ? 'bar.disconnect' : 'bar.backToConnect')}
        </button>
      )}
    </header>
  );
}

/** 菜单上一项旁边的数（模块的 useNavBadge）：0 不标 */
function NavBadge({ ns, useCount }: { ns: string; useCount: () => number }) {
  const { t } = useT<'navBadge'>(ns);
  const n = useCount();
  if (n <= 0) {
    return null;
  }
  return (
    <span className="nav-badge" title={t('navBadge', { n })} aria-label={t('navBadge', { n })}>
      {n}
    </span>
  );
}

function NavRail() {
  const { t, lang } = useT();
  const facts = useFacts();
  const { pathname } = useLocation();
  // 正在刷、或者板子不在（还在 DFU 里），别的页都没有意义
  const frozen = useHold().navLocked;
  const lockReason = useLockReason();
  const renderGroup = (group: (typeof NAV_GROUPS)[number]) => (
    <div className="nav-group" key={group} role="group" aria-label={t(`navGroup.${group}` as MessageKey)}>
      <p className="nav-group-title">{t(`navGroup.${group}` as MessageKey)}</p>
      {pagesIn(group).map((m) => {
        const blocker: Blocker | null = m.rule && facts ? pageBlocker(m.rule, facts) : null;
        const locked = locksPage(blocker);
        const content = (
          <>
            <span className="nav-label">
              {locked && (
                <span className="lock">
                  <LockIcon />
                </span>
              )}
              {labelOf(m, lang)}
            </span>
            {m.useNavBadge && <NavBadge ns={m.id} useCount={m.useNavBadge} />}
            {/* 锁着的页直接写原因，不用把鼠标悬停上去才知道 */}
            {locked && <span className="nav-why">{t(`blocker.${blocker}` as MessageKey)}</span>}
          </>
        );
        const className = `nav-item${locked ? ' locked' : ''}`;
        if (frozen && pathname !== `/${m.id}`) {
          return (
            <span key={m.id} className={`${className} disabled`} aria-disabled title={lockReason}>
              {content}
            </span>
          );
        }
        return (
          <NavLink key={m.id} to={`/${m.id}`} className={className} title={blocker ? t(`blocker.${blocker}` as MessageKey) : undefined}>
            {content}
          </NavLink>
        );
      })}
    </div>
  );
  return (
    <nav className="nav-rail" aria-label={t('bar.pages')}>
      <div className="nav-panel">
        {NAV_GROUPS.filter((group) => group !== 'developer').map(renderGroup)}
        <BuildStamp />
      </div>
      <div className="nav-panel nav-docs">
        {renderGroup('developer')}
      </div>
    </nav>
  );
}

/** 一页的内容：这个端点、这个固件用不了就说明原因，否则显示页面 */
export function PageGate({ module: m }: { module: DuckModule }) {
  const { t, lang } = useT();
  const facts = useFacts();
  const blocker = m.rule && facts ? pageBlocker(m.rule, facts) : null;
  if (locksPage(blocker)) {
    return (
      <section className="liquid glass-card card">
        <h2>{labelOf(m, lang)}</h2>
        <p className="lead">{t(`blocker.${blocker}` as MessageKey)}</p>
      </section>
    );
  }
  return (
    <Suspense fallback={<p className="empty">{t('loading')}</p>}>
      <m.Page />
    </Suspense>
  );
}

/** 菜单里的页的外壳。没连着机器鸭时去哪（连接页、占着屏幕的那一页）由 Root 按 screenHold.ts 跳；连上以后有新版本就弹框（UpdateOffers.tsx） */
export function Shell() {
  const { t } = useT();
  const reconnecting = useDuck((s) => s.phase === 'reconnecting');
  const holder = useScreenHolder();
  const failures = useDuck((s) => s.failures);
  return (
    <>
      <TopBar />
      <div className="page-wrap shell-body">
        <NavRail />
        <main>
          {!reconnecting && isStale(failures) && (
            <p className="banner warn" role="status">
              {t('link.stale', { n: failures })}
            </p>
          )}
          {reconnecting && !holder ? <p className="banner warn" role="status">{t('link.lanRetry')}</p> : <Outlet />}
        </main>
      </div>
      {/* 连上以后有新版本就弹框 */}
      {!reconnecting && <UpdateOffers />}
    </>
  );
}

/** 从连接页入口进的页（#/tool/<id>）：顶栏只有品牌、主题、语言、回连接页，没有菜单和松力；连没连着机器鸭都一样 */
export function ToolFrame() {
  const { t } = useT();
  const navigate = useNavigate();
  const m = toolModule(useParams().id);
  // 这一页正在做不能打断的事（写音频板、用 USB 刷主控）：先不让回连接页
  const { leaveLocked } = useHold();
  const lockReason = useLockReason();
  if (!m) {
    return <Navigate to="/connect" replace />;
  }
  const back = () => {
    releaseHolders();
    void navigate('/connect');
  };
  return (
    <>
      <header className="topbar tool-bar liquid">
        <Brand />
        <span className="topbar-spacer" />
        <ThemeButton className="hide-narrow" />
        <LangButton className="hide-narrow" />
        <button className="btn btn-quiet" disabled={leaveLocked} title={leaveLocked ? lockReason : undefined} onClick={back}>
          {t('bar.backToConnect')}
        </button>
      </header>
      <div className="page-wrap shell-body tool-body">
        <main>
          <PageGate module={m} />
        </main>
      </div>
    </>
  );
}

/**
 * 路由的根：背景色块，加上网址对应的外壳（router.tsx）。跳不跳都在这里定（screenHold.ts 的状态表）：
 * 正在刷时拦住换页（拦不住的拉回来）；菜单的页没连着机器鸭时去连接页，或者留在占着屏幕的那一页
 */
export function Root() {
  const reconnecting = useDuck((s) => s.phase === 'reconnecting');
  const holder = useScreenHolder();
  const connected = useConnected();
  const { pathname, state } = useLocation();
  usePageChange(pathname);
  const pinned = usePinnedPath(holder?.busy ?? false, pathname);
  // 页面什么时候自动跳，规矩都在 screenHold.ts 的 holdRules（开头一张表）；只有这里照着跳
  const { redirect, from } = holdRules({ holder, connected, reconnecting, pathname, pinned, cameFrom: cameFromOf(state) });
  return (
    <>
      <Ambient />
      {pinned && <BlockLeaving pinned={pinned} />}
      {redirect ? <Navigate to={redirect} replace state={from ? { from } : null} /> : <Outlet />}
    </>
  );
}
