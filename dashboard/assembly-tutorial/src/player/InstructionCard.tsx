import { partInfo, partLabel, text } from '../data/load';
import { MODE_LABEL, NOTE_LABEL, STATUS_LABEL, t } from '../i18n';
import { usePlayer } from '../store';
import { IconAlert, IconClock } from './icons';
import { ServoIdTool } from '../servoid/ServoIdTool';
import { Workbench } from './HandsOn';

const MAX_PARTS = 9;

export function InstructionCard() {
  const timeline = usePlayer((s) => s.timeline);
  const stepIndex = usePlayer((s) => s.stepIndex);
  const lang = usePlayer((s) => s.lang);
  const step = timeline.steps[stepIndex];
  const chapter = timeline.chapters[step.chapterIndex];
  const { spec } = step;
  const shown = step.listed.slice(0, MAX_PARTS);

  return (
    <aside className="panel" aria-label={t('toggleDetails', lang)}>
      <article className="card">
        <p className="eyebrow">
          {t('chapter', lang, { n: chapter.index + 1 })} · {text(chapter.spec.title, lang)}
        </p>
        <div className="card-heading">
          <span className="step-badge">{chapter.index + 1}.{step.sectionIndex + 1}</span>
          <h1>{text(step.sectionTitle, lang)}</h1>
        </div>
        <div className="tags">
          <span className="tag">{MODE_LABEL[spec.mode][lang]}</span>
          <span className={`tag tag-${spec.status}`}>{STATUS_LABEL[spec.status][lang]}</span>
        </div>
        {/* Steps with the servo ID tool keep the panel for doing, not reading: the spoken text is not repeated here. */}
        {!spec.servoIds && !spec.handsOn && <p className="description">{text(spec.description, lang)}</p>}
      </article>

      {spec.handsOn ? <Workbench /> : <ServoIdTool />}

      {shown.length > 0 && !spec.handsOn && (
        <section className="card">
          <h2 className="eyebrow">{t('parts', lang)}</h2>
          <ul className="part-list">
            {shown.map((id) => (
              <li key={id}>
                <span className="swatch" style={{ background: partInfo(id)?.color }} />
                <span>{partLabel(id, lang)}</span>
              </li>
            ))}
          </ul>
          {step.listed.length > shown.length && (
            <p className="more">{t('morePartsSuffix', lang, { n: step.listed.length - shown.length })}</p>
          )}
        </section>
      )}

      {spec.notes && spec.notes.length > 0 && (
        <section className="notes" aria-label={t('notes', lang)}>
          {spec.notes.map((note, i) => (
            <div key={i} className={`note note-${note.type}`}>
              <span className="note-icon">{note.type === 'placeholder' ? <IconClock /> : <IconAlert />}</span>
              <p><strong>{NOTE_LABEL[note.type][lang]}</strong>{text(note.text, lang)}</p>
            </div>
          ))}
        </section>
      )}
    </aside>
  );
}
