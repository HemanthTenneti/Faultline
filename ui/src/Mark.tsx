import { MARK } from '../../src/reporter/brand.ts';

export const Mark = () => (
  <svg className="mark" viewBox="0 0 32 32" aria-hidden="true">
    {MARK.map(({ d, fill }) => <path key={d} d={d} fill={`var(--${fill})`} />)}
  </svg>
);
