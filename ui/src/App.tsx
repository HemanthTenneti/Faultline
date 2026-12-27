import { useCallback, useEffect, useRef, useState } from 'react';
import type { SlimResult } from '../../src/reporter/json.ts';
import type { DocsInput, ScanOptions } from '../../src/types.ts';
import { Mark } from './Mark.tsx';
import { firstSettings, type Settings } from './settings.ts';
import { DocsStep } from './steps/Docs.tsx';
import { ProgressStep } from './steps/Progress.tsx';
import { ResultsStep } from './steps/Results.tsx';
import { SetupStep } from './steps/Setup.tsx';
import type { Inspected, Sample } from './types.ts';

const STEPS = ['Docs', 'Settings', 'Scan', 'Results'] as const;
type Step = 0 | 1 | 2 | 3;

export function App() {
  const [step, setStep] = useState<Step>(0);
  const [read, setRead] = useState<{ docs: DocsInput; api: Inspected; isSample: boolean }>();
  const [settings, setSettings] = useState<Settings>();
  const [scan, setScan] = useState<{ options: ScanOptions; confirmed: boolean; retest: boolean }>();
  const [result, setResult] = useState<SlimResult>();
  const [failure, setFailure] = useState<unknown>();
  const page = useRef<HTMLElement>(null);
  const first = useRef(true);

  // A new step is a new page: start at its heading.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    window.scrollTo(0, 0);
    page.current?.querySelector('h1')?.focus();
  }, [step]);

  const onRead = (docs: DocsInput, api: Inspected, sample?: Sample) => {
    setRead({ docs, api, isSample: Boolean(sample) });
    setSettings(firstSettings(api, sample));
    setResult(undefined);
    setFailure(undefined);
    setStep(1);
  };
  const onDone = useCallback((finished: SlimResult) => {
    setResult(finished);
    setStep(3);
  }, []);
  const onFailed = useCallback((error: unknown) => {
    setFailure(error);
    setStep(1);
  }, []);

  const canOpen = [true, Boolean(read), false, Boolean(result)];
  return (
    <>
      <header className={step > 1 ? 'deep' : undefined}>
        <div className="top wide">
          <p className="name"><Mark />Faultline</p>
          <nav aria-label="Steps">
            <ol>
              {STEPS.map((name, i) => (
                <li key={name}>
                  {i === step ? <span aria-current="step">{name}</span> : canOpen[i] && step !== 2 ? <button type="button" onClick={() => setStep(i as Step)}>{name}</button> : <span>{name}</span>}
                </li>
              ))}
            </ol>
          </nav>
        </div>
      </header>
      <main ref={page}>
        {step === 0 ? <DocsStep onRead={onRead} /> : null}
        {step === 1 && read && settings ? (
          <SetupStep
            {...read}
            settings={settings}
            onChange={setSettings}
            failure={failure}
            onStart={(options) => {
              setFailure(undefined);
              setScan({ options, confirmed: settings.confirmed, retest: false });
              setStep(2);
            }}
          />
        ) : null}
        {step === 2 && read && scan ? <ProgressStep title={read.api.title} {...scan} onDone={onDone} onFailed={onFailed} /> : null}
        {step === 3 && result ? <ResultsStep
            result={result}
            onAgain={() => setStep(1)}
            onRetest={() => {
              setFailure(undefined);
              setScan((last) => last && { ...last, retest: true });
              setStep(2);
            }}
          /> : null}
      </main>
    </>
  );
}
