import { useState } from 'react';
import { text } from '../data/load';
import { STATUS_LABEL, formatTime, t } from '../i18n';
import { usePlayer } from '../store';
import { IconChevron } from './icons';

export function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const timeline = usePlayer((s) => s.timeline);
  const stepIndex = usePlayer((s) => s.stepIndex);
  const lang = usePlayer((s) => s.lang);
  const goStep = usePlayer((s) => s.goStep);
  const activeChapter = timeline.steps[stepIndex].chapterIndex;
  const [open, setOpen] = useState<Set<number>>(new Set([activeChapter]));

  // 播到新章节时自动展开，保留手动展开的其他章节。
  const [lastChapter, setLastChapter] = useState(activeChapter);
  if (activeChapter !== lastChapter) {
    setLastChapter(activeChapter);
    if (!open.has(activeChapter)) setOpen(new Set([...open, activeChapter]));
  }

  const toggle = (index: number) => setOpen((previous) => {
    const next = new Set(previous);
    if (next.has(index)) next.delete(index); else next.add(index);
    return next;
  });

  return (
    <nav className="sidebar" aria-label={t('chapters', lang)}>
      <h2 className="eyebrow">{t('chapters', lang)}</h2>
      <ol className="chapter-list">
        {timeline.chapters.map((chapter) => {
          const expanded = open.has(chapter.index);
          const isActive = chapter.index === activeChapter;
          return (
            <li key={chapter.id} className={`chapter${isActive ? ' is-active' : ''}`}>
              <button type="button" className="chapter-head" aria-expanded={expanded} onClick={() => toggle(chapter.index)}>
                <span className="chapter-number">{chapter.index + 1}</span>
                <span className="chapter-title">{text(chapter.spec.title, lang)}</span>
                <span className={`chevron${expanded ? ' is-open' : ''}`}><IconChevron /></span>
              </button>
              {expanded && (
                <ol className="step-list">
                  {timeline.steps.slice(chapter.firstStep, chapter.lastStep + 1).filter((s) => s.partInSection === 0).map((step) => {
                    const members = timeline.steps.slice(step.index, step.index + step.sectionSize);
                    const last = members[members.length - 1];
                    const current = stepIndex >= step.index && stepIndex <= last.index;
                    const status = members.find((m) => m.spec.status !== 'verified')?.spec.status;
                    return (
                      <li key={step.id}>
                        <button type="button" className={`step-item${current ? ' is-current' : ''}${last.index < stepIndex ? ' is-done' : ''}`}
                          aria-current={current ? 'step' : undefined}
                          onClick={() => { goStep(step.index); onNavigate?.(); }}>
                          <span className="step-index">{chapter.index + 1}.{step.sectionIndex + 1}</span>
                          <span className="step-text">
                            <span className="step-title">{text(step.sectionTitle, lang)}</span>
                            <span className="step-meta">
                              {formatTime(last.end - step.start)}
                              {status && <span className={`dot dot-${status}`} title={STATUS_LABEL[status][lang]} />}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ol>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
