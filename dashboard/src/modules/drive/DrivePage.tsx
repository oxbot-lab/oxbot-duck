// 控制页：网页当遥控器（duck-onboard DRIVE）：站起、松力、走、转向、张嘴，和板上装着的每个手动的动作。
// 页面开着、标签页看得见时一直发 DRIVE（store.ts 的循环）；离开这一页或切走就不发，机器鸭 1 秒后松力，和遥控器丢了一样。
// 所以上着力时换页（点菜单、浏览器后退）先拦住问一声（React Router 的 useBlocker）；切走标签页、关掉网页拦不住。
// 两个摇杆照遥控器 Mode 2 摆：左边转向，右边走；键盘也行。按钮能不能按在 logic.ts。

import type { CSSProperties, PointerEvent } from 'react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useBlocker } from 'react-router';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n';
import { jointById, JOINTS } from '../../protocol/joints';
import type { DuckStatus } from '../../protocol/status';
import { BusUser, LIMP_STATES } from '../../protocol/status';
import { useDuckState, useSession } from '../../services';
import { usePageBlocker } from '../../services/facts';
import type { ModelInfo, SlotName } from '../models';
import { ACTION_SLOTS, byHand, Command, slotName, SlotState, Trigger, useModelInfos } from '../models';
import { PerceptionPage } from '../perception';
import type { ActionButton, DriveButton } from './logic';
import { actionEnabled, clampPad, driverKey, enabled, leavingLimps, mergeSticks, standChecks, sticksFromKeys } from './logic';
import { driveRule } from './rule';
import { goLimp, pressAction, setKeys, setPad, standUp, startDriving, toggleHoldAction, toggleMouth, useDrive, viewOf } from './store';
import type { DriveKey } from './strings';
import { Dialog } from '../../ui/Dialog';
import { pageZoom } from '../../ui/zoom';

const useDriveT = () => useT<DriveKey>('drive');

const subscribeVisibility = (onChange: () => void) => {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
};
const usePageVisible = () => useSyncExternalStore(subscribeVisibility, () => document.visibilityState === 'visible');

const KEYS = new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

/**
 * 键盘当摇杆：按着的键交给 store；输入框里打字不算，窗口失去焦点就全松开。
 * 只在这里控制着机器鸭时接管这几个键，别的时候方向键照常滚动页面
 */
function useKeyboardSticks(active: boolean): void {
  useEffect(() => {
    if (!active) {
      return;
    }
    const down = new Set<string>();
    const update = () => setKeys(sticksFromKeys(down));
    const typing = (e: KeyboardEvent) => e.target instanceof HTMLElement && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);
    const onDown = (e: KeyboardEvent) => {
      if (KEYS.has(e.code) && !typing(e) && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        down.add(e.code);
        update();
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (down.delete(e.code)) {
        update();
      }
    };
    const onBlur = () => {
      down.clear();
      update();
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
      onBlur();
    };
  }, [active]);
}

/** 屏幕上的摇杆：按住拖，松手回中。xy 是圆盘（走），x 只有左右（转向） */
function Pad({ axes, label, disabled, onMove }: { axes: 'xy' | 'x'; label: string; disabled: boolean; onMove: (x: number, y: number) => void }) {
  const area = useRef<HTMLDivElement>(null);
  const [knob, setKnob] = useState<[number, number]>([0, 0]);
  // 把手中心能走多远（像素），和 app.css 的 .pad-area 尺寸对应
  const travel = axes === 'xy' ? [43, 43] : [58, 0];
  const move = (e: PointerEvent<HTMLDivElement>) => {
    // 鼠标和 getBoundingClientRect 是放大后的像素，travel 是 CSS 像素
    const zoom = pageZoom();
    const r = area.current!.getBoundingClientRect();
    const x = (e.clientX - (r.left + r.width / 2)) / (travel[0]! * zoom);
    const y = axes === 'xy' ? -(e.clientY - (r.top + r.height / 2)) / (travel[1]! * zoom) : 0;
    const [cx, cy] = axes === 'xy' ? clampPad(x, y) : [Math.max(-1, Math.min(1, x)), 0];
    setKnob([cx, cy]);
    onMove(cx, cy);
  };
  const release = () => {
    setKnob([0, 0]);
    onMove(0, 0);
  };
  return (
    <div className="pad">
      <div
        ref={area}
        className={`pad-area ${axes}`}
        aria-label={label}
        aria-disabled={disabled}
        onPointerDown={(e) => {
          if (!disabled) {
            e.currentTarget.setPointerCapture(e.pointerId);
            move(e);
          }
        }}
        onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && move(e)}
        onPointerUp={release}
        onPointerCancel={release}
        onLostPointerCapture={release}
      >
        <span className="pad-knob" style={{ transform: `translate(${knob[0] * travel[0]!}px, ${-knob[1] * travel[1]!}px)` }} />
      </div>
      <span className="sub">{label}</span>
    </div>
  );
}

/** 站起前检查：松力时显示，照固件站起的规矩看现在的读数（logic.ts 的 standChecks）。status 是控制循环松力时读的 */
function StandChecks({ status, limp }: { status: DuckStatus | null; limp: boolean }) {
  const { t, lang } = useDriveT();
  const calibration = useDuckState((st) => st.calibration);
  const infos = useModelInfos().data?.infos ?? {};
  if (!status || !limp) {
    return null;
  }
  // 有能用的"摔倒以后"的动作（固件用位置号最小的那个）
  const getupReady = ACTION_SLOTS.some(
    (slot) => infos[slot]?.slot_state === SlotState.HAS_MODEL && infos[slot].trigger === Trigger.FALL && status.model_status[slot] === 1,
  );
  const checks = standChecks({
    ready: status.ready,
    tilt_deg: status.tilt_deg,
    position: status.position,
    ids: JOINTS.map((j) => j.id),
    windows: calibration?.joints ?? null,
    getupReady,
  });
  const names = (ids: number[] = []) =>
    ids
      .map((id) => {
        const name = t(`joint.${jointById(id)?.name ?? ''}` as MessageKey);
        return lang === 'zh' ? `${name}（${id}）` : `${name} (${id})`;
      })
      .join(lang === 'zh' ? '、' : ', ');
  return (
    <section className="liquid glass-card card">
      <h2>{t('check.title')}</h2>
      <p className="lead">{t('check.lead')}</p>
      <ul className="stand-checks">
        {checks.map((c) => (
          <li key={c.key} className={`stand-check ${c.level}`}>
            <span className="stand-dot" aria-hidden />
            <span>{t(c.key, { deg: c.deg?.toFixed(1) ?? '', names: names(c.ids) })}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 板上装着的手动的动作，按位置号（模型页读到的参数，加上 STATUS 里就绪没有） */
function actionButtons(infos: Partial<Record<number, ModelInfo>>, status: DuckStatus | null): (ActionButton & { info: ModelInfo })[] {
  return ACTION_SLOTS.flatMap((slot) => {
    const info = infos[slot];
    if (info?.slot_state !== SlotState.HAS_MODEL || !byHand(info)) {
      return [];
    }
    return [{ slot, info, hold: info.command === Command.HOLD, ready: status?.model_status[slot] === 1 }];
  });
}

/** 模型库里有配图的动作。public/actions/ 里 <pose>.jpg 是卡片图片，<pose>.webp 是动作预览。 */
const POSES: ReadonlySet<string> = new Set(['pick', 'roll', 'sit', 'expressive', 'shy', 'giggle', 'sassy', 'proud', 'hmph', 'dance']);

function MotionArt({ pose }: { pose: string | null }) {
  const [failed, setFailed] = useState(false);
  if (!pose || failed) {
    return <img src={`${import.meta.env.BASE_URL}actions/default.jpg`} alt="" />;
  }
  return (
    <span className="motion-art" style={{ '--motion-clip': `url("${import.meta.env.BASE_URL}actions/${pose}.webp")` } as CSSProperties}>
      <img src={`${import.meta.env.BASE_URL}actions/${pose}.jpg`} alt="" onError={() => setFailed(true)} />
    </span>
  );
}

/** 上着力时要换页：问一声。留下就当没点（Esc、点外面也是）；松力并离开先松力再走，不等它 1 秒后自己松 */
function LeaveDialog({ onStay, onLeave }: { onStay: () => void; onLeave: () => void }) {
  const { t } = useDriveT();
  return (
    <Dialog
      alert
      title={t('leave.title')}
      onDismiss={onStay}
      actions={
        <>
          <button className="btn btn-glass" onClick={onStay}>
            {t('leave.stay')}
          </button>
          <button className="btn btn-stop" onClick={onLeave}>
            <span className="stop-square" />
            {t('leave.limp')}
          </button>
        </>
      }
    >
      <p className="lead">{t('leave.lead')}</p>
    </Dialog>
  );
}

export function DrivePage() {
  const { t, tc, failure } = useDriveT();
  const { t: tAll } = useT();
  const infos = useModelInfos().data?.infos ?? {};
  const nameText = (name: SlotName) =>
    name.kind === 'action' ? tAll(`action.${name.action}` as MessageKey) : name.kind === 'name' ? name.name : t('drive.slot', { n: name.slot });
  const blocker = usePageBlocker(driveRule);
  const { session, sessionId } = useSession();
  const visible = usePageVisible();
  useEffect(() => {
    if (!session || blocker || !visible) {
      return;
    }
    return startDriving(session, sessionId);
  }, [session, sessionId, blocker, visible]);

  const s = viewOf(useDrive(), sessionId);
  const sticks = mergeSticks(s.pad, s.keys);
  const can = (button: DriveButton) => !blocker && s.running && enabled(button, s.reply, s.intent, sticks);
  const mine = !blocker && s.reply?.bus_user === BusUser.THIS_DRIVES;
  useKeyboardSticks(mine);
  const reply = s.reply;
  // 点了站起、主控板还没接手（最多等 STAND_WAIT_MS，没站起来的原因写在"上次停下"那一行）
  const standing = s.intent.on && s.intent.standAt !== null;
  // 换到别的页（同一页只是网址后面变了不算）：上着力时拦住，弹框问
  const holding = !!session && s.running && leavingLimps(reply);
  const leaving = useBlocker(({ currentLocation, nextLocation }) => holding && nextLocation.pathname !== currentLocation.pathname);

  return (
    <div className="grid">
      {blocker && blocker !== 'checking' && <p className="banner warn">{t(`blocker.${blocker}` as MessageKey)}</p>}
      {s.error && <p className="banner error" role="alert">{t('drive.error', { error: failure(s.error) })}</p>}
      {s.misses >= 3 && <p className="banner warn">{t('drive.unstable', { n: s.misses })}</p>}

      {session?.companion && <PerceptionPage key={sessionId} visible={visible} />}

      <section className="liquid glass-card card">
        <div className="card-head">
          <div>
            <p className="value">
              {reply ? tc('state', reply.state, 'state.unknown') : '—'}
              {/* 在做哪个动作（STATUS 偏移 5） */}
              {reply && reply.action_slot !== 0 && t('drive.doing', { action: nameText(slotName(infos[reply.action_slot], reply.action_slot)) })}
            </p>
            <p className="sub">{t(driverKey(reply, s.busy))}</p>
            {reply && reply.last_stop !== 0 && <p className="sub">{t('drive.lastStop', { reason: tc('stop', reply.last_stop, 'stop.unknown') })}</p>}
            {/* DRIVE 的回复就是 STATUS：上着力时倾斜多少、舵机有没有丢包 */}
            {reply && !LIMP_STATES.has(reply.state) && (
              <p className="sub">
                {t('drive.live', {
                  tilt: reply.tilt_deg === null ? '—' : reply.tilt_deg.toFixed(0),
                  lost: reply.lost_replies,
                  failed: reply.write_errors,
                })}
              </p>
            )}
          </div>
          {/* 松力在顶栏，一直都在；这里只放站起。点了以后等主控板接手，等的时候转圈 */}
          <button className="btn btn-primary" disabled={!can('stand')} onClick={() => standUp()}>
            {standing && <span className="spinner" />}
            {t(standing ? 'drive.standing' : 'drive.stand')}
          </button>
        </div>
        <div className="drive-instrument">
          <div className="drive-motion">
            <h2>{t('drive.moves')}</h2>
            <div className="motion-tiles">
              <button className="motion-tile" disabled={!can('mouth')} aria-pressed={s.intent.mouth} onClick={toggleMouth}>
                <MotionArt pose="mouth" />
                <strong>{t('drive.mouth')}</strong>
              </button>
              {actionButtons(infos, reply).map((button) => {
                const name = slotName(button.info, button.slot);
                const on = button.hold && s.intent.hold === button.slot;
                // 坐着时显示“站起来”，没有专属配图的动作共用默认封面。
                const pose = name.kind === 'action' && POSES.has(name.action) ? (name.action === 'sit' && on ? 'sitUp' : name.action) : null;
                return (
                  <button
                    key={button.slot}
                    className="motion-tile"
                    aria-pressed={button.hold ? on : undefined}
                    disabled={!!blocker || !s.running || !actionEnabled(button, reply, s.intent, sticks)}
                    onClick={() => (button.hold ? toggleHoldAction(button.slot) : pressAction(button.slot))}
                  >
                    <MotionArt key={pose} pose={pose} />
                    <strong>{pose === 'sitUp' ? t('drive.sitUp') : nameText(name)}</strong>
                    {reply && !button.ready && <small>{t('drive.modelUnavailable')}</small>}
                  </button>
                );
              })}
            </div>
            <p className="sub">{t('drive.movesHint')}</p>
          </div>
          <div className="drive-direction">
            <h2>{t('drive.direction')}</h2>
            <div className="pads">
              <Pad axes="x" label={t('drive.turn')} disabled={!mine} onMove={(x) => setPad({ turn: -x })} />
              <Pad axes="xy" label={t('drive.walk')} disabled={!mine} onMove={(x, y) => setPad({ forward: y, left: -x })} />
            </div>
            <p className="sub">{t('drive.keys')}</p>
          </div>
        </div>
      </section>

      {/* DRIVE 的回复就是 STATUS：站起前检查看它 */}
      <StandChecks status={reply} limp={reply !== null && LIMP_STATES.has(reply.state)} />

      {leaving.state === 'blocked' && (
        <LeaveDialog
          onStay={() => leaving.reset()}
          onLeave={() => {
            if (session) {
              void goLimp(session);
            }
            leaving.proceed();
          }}
        />
      )}
    </div>
  );
}
