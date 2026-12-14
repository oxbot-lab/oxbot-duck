import { asset, text } from '../data/load';
import { registry } from '../scene/registry';
import { usePlayer } from '../store';

/** Current subtitle line. Re-renders only when the line changes. */
export function Subtitle({ className = 'subtitle' }: { className?: string }) {
  const cue = usePlayer((s) => {
    const step = s.timeline.steps[s.stepIndex];
    return step.cues.find((c) => s.time >= c.start && s.time < c.end)?.text ?? null;
  });
  if (!cue) return null;
  return <div className={className} aria-live="off"><span>{cue}</span></div>;
}

/** Labels pinned to parts; the scene driver positions them every frame. */
export function Callouts() {
  const callouts = usePlayer((s) => s.timeline.steps[s.stepIndex].spec.callouts);
  const markers = usePlayer((s) => s.timeline.steps[s.stepIndex].spec.markers);
  const stepId = usePlayer((s) => s.timeline.steps[s.stepIndex].id);
  const lang = usePlayer((s) => s.lang);
  if (!callouts?.length && !markers?.length) return null;
  return (
    <div className="callouts" aria-hidden="true">
      {(markers ?? []).map((m, i) => m.label && (
        <span key={`${stepId}-marker-${i}`} className="callout callout-marker" style={{ opacity: 0 }}
          ref={(el) => { if (el) registry.markerLabels.set(i, el); else registry.markerLabels.delete(i); }}>
          {text(m.label, lang)}
        </span>
      ))}
      {(callouts ?? []).map((c) => (
        <span key={c.part} className="callout" style={{ opacity: 0 }}
          ref={(el) => { if (el) registry.callouts.set(c.part, el); else registry.callouts.delete(c.part); }}>
          {text(c.text, lang)}
        </span>
      ))}
    </div>
  );
}

/** Optional illustration for guide steps (UI screenshots, diagrams). */
export function Illustration() {
  const illustration = usePlayer((s) => s.timeline.steps[s.stepIndex].spec.illustration);
  const lang = usePlayer((s) => s.lang);
  if (!illustration) return null;
  return (
    <figure className={illustration.layout === 'full' ? 'illustration is-full' : 'illustration'}>
      <img src={asset(illustration.src)} alt={text(illustration.alt, lang)} />
    </figure>
  );
}
