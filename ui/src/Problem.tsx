import { useEffect, useRef } from 'react';
import { ApiError } from './api.ts';

/** An error with its next step. Takes the focus, so that keyboard and screen reader users notice it. */
export function Problem({ error }: { error: unknown }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), [error]);
  if (!error) return null;
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="alert" role="alert" tabIndex={-1} ref={box}>
      <p><strong>{message}</strong></p>
      {error instanceof ApiError && error.suggestion ? <p>{error.suggestion}</p> : null}
    </div>
  );
}
