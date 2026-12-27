import type { Finding } from '../../src/types.ts';

export type Tone = 'high' | 'medium' | 'low' | 'review';
export const TONES: [tone: Tone, title: string][] = [['high', 'High'], ['medium', 'Medium'], ['low', 'Low'], ['review', 'Needs review']];
export const NONE: Record<Tone, number> = { high: 0, medium: 0, low: 0, review: 0 };
export const toneOf = (finding: Pick<Finding, 'status' | 'severity'>): Tone => (finding.status === 'needs-review' ? 'review' : finding.severity);

/** The four counts. With `onPick` they filter the findings. */
export function Tally({ counts, picked, onPick }: { counts: Record<Tone, number>; picked?: Tone | undefined; onPick?: (tone: Tone | undefined) => void }) {
  return (
    <ul className="tally">
      {TONES.map(([tone, title]) => {
        const content = <><b className={counts[tone] ? `count ${tone}` : 'count none'}>{counts[tone].toLocaleString('en-US')}</b> <span>{title}</span></>;
        return <li key={tone}>{onPick && counts[tone] ? <button type="button" aria-pressed={picked === tone} onClick={() => onPick(picked === tone ? undefined : tone)}>{content}</button> : <div>{content}</div>}</li>;
      })}
    </ul>
  );
}
