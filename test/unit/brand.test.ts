import { describe, expect, test } from 'vitest';
import { PALETTES } from '../../src/reporter/brand.ts';
import { BLOCK, blocks, DROP, type TracePoint } from '../../src/reporter/trace.ts';

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string): number => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
};

describe.each(Object.entries(PALETTES))('the %s colours', (_name, colours) => {
  test.each(['ink', 'quiet', 'high', 'medium', 'low', 'review'] as const)('%s text can be read', (name) => {
    for (const under of ['ground', 'surface'] as const) expect(contrast(colours[name], colours[under]), under).toBeGreaterThanOrEqual(4.5);
  });
  test('buttons can be read, and fields and blocks can be told from what is behind them', () => {
    expect(contrast(colours['on-brand'], colours.brand)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(colours['on-brand'], colours['brand-hover'])).toBeGreaterThanOrEqual(4.5);
    for (const name of ['edge', 'bed1', 'bed2', 'bed3'] as const) expect(contrast(colours[name], colours.ground), name).toBeGreaterThanOrEqual(3);
  });
});

describe('the cross-section', () => {
  const calm: TracePoint = { level: 0, tone: 'pass' };
  test('a block drops further the worse the finding, and the layer stops there', () => {
    const { width, solid, drops } = blocks([calm, calm, { level: 3, tone: 'high' }, calm, { level: 1, tone: 'low' }]);
    expect(width).toBe(5 * BLOCK);
    expect(solid).toBe(`M0 0h${2 * BLOCK}v${BLOCK}h-${2 * BLOCK}zM${3 * BLOCK} 0h${BLOCK}v${BLOCK}h-${BLOCK}z`);
    expect(drops.map(({ tone, d }) => [tone, d.slice(0, d.indexOf('h'))])).toEqual([['high', `M${2 * BLOCK} ${3 * DROP}`], ['low', `M${4 * BLOCK} ${DROP}`]]);
  });
  test('what a person must check is hollow, so that it does not depend on colour', () => {
    const [review] = blocks([{ level: 2, tone: 'review' }]).drops;
    expect(review!.d.match(/M/g)).toHaveLength(2);
  });
  test('an unclear case leaves a gap', () => {
    const { solid, gaps } = blocks([calm, { level: 0, tone: 'unclear' }, calm]);
    expect(solid.match(/M/g)).toHaveLength(2);
    expect(gaps).not.toBe('');
  });
  test('no cases draw nothing', () => expect(blocks([])).toMatchObject({ solid: '', gaps: '', drops: [] }));
});
