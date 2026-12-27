import type { CaseDraft, Field, Schema } from '../../types.ts';
import { MAX_ITEMS, MAX_STRING, sample } from '../../schema/sample.ts';
import { typeOf, type CaseGenerator, type GeneratorContext } from '../context.ts';

type Json = Record<string, unknown>;
type Limit = { at: number; edge: 'minimum' | 'maximum'; inclusive: boolean };
const LONG_TEXT = 10_000;

export const boundaries: CaseGenerator = {
  id: 'boundaries',
  title: 'Values on and around the limits',
  *generate(context) {
    for (const field of context.fields) {
      const schema = field.schema as Json;
      if ((field.in === 'path' && context.endpoint.method !== 'GET') || schema.enum || 'const' in schema) continue;
      const type = typeOf(field);
      if (type === 'integer' || type === 'number') yield* numbers(context, field, type === 'integer' ? 1 : 0.01);
      if (type === 'string') yield* sizes(context, field, 'Length', 'character', MAX_STRING);
      if (type === 'array') yield* sizes(context, field, 'Items', 'item', MAX_ITEMS);
    }
  },
};

const limitsOf = (schema: Json, keys: [string, Limit['edge'], boolean][]): Limit[] => keys.flatMap(([key, edge, inclusive]) => (typeof schema[key] === 'number' ? [{ at: schema[key] as number, edge, inclusive }] : []));

const place = (offset: number, { edge, at }: Limit) => (offset === 0 ? `the ${edge}` : `just ${offset < 0 ? 'below' : 'above'} the ${edge} of ${at.toLocaleString('en-US', { maximumFractionDigits: 10 })}`);

function* numbers({ set }: GeneratorContext, field: Field, unit: number): Iterable<CaseDraft> {
  const schema = field.schema as Json;
  const step = typeof schema.multipleOf === 'number' ? schema.multipleOf : unit;
  const limits = limitsOf(schema, [['minimum', 'minimum', true], ['exclusiveMinimum', 'minimum', false], ['maximum', 'maximum', true], ['exclusiveMaximum', 'maximum', false]]);
  for (const limit of limits) {
    for (const offset of [-1, 0, 1]) {
      const value = Number((limit.at + offset * step).toPrecision(15));
      yield { name: `${field.label}: ${value}, ${place(offset, limit)}`, field, request: set(field, value), ...(offset === 0 && limit.inclusive ? { expect: 'accept' } : {}) };
    }
  }
  const extremes: [number, string][] = [];
  if (!limits.some((l) => l.edge === 'minimum')) extremes.push([0, 'zero'], [-1, 'a negative number']);
  if (!limits.some((l) => l.edge === 'maximum')) extremes.push([2 ** 53, 'a very large number'], [1e308, 'an enormous number']);
  for (const [value, description] of extremes) yield { name: `${field.label}: ${value}, ${description}`, field, request: set(field, value) };
}

function* sizes(context: GeneratorContext, field: Field, keyword: 'Length' | 'Items', noun: string, largest: number): Iterable<CaseDraft> {
  const schema = field.schema as Json;
  const [minKey, maxKey] = [`min${keyword}`, `max${keyword}`];
  const limits = limitsOf(schema, [[minKey, 'minimum', true], [maxKey, 'maximum', true]]);
  for (const limit of limits) {
    for (const offset of [-1, 0, 1]) {
      const size = limit.at + offset;
      if (size < 0 || (size === 0 && field.in === 'path')) continue;
      if (size > largest) {
        context.omit();
        continue;
      }
      // Everything but the size stays valid, so the size is the only possible reason to refuse it.
      const built = size === 0 ? { value: keyword === 'Length' ? '' : [] } : sample({ ...schema, [minKey]: size, [maxKey]: size } as Schema, context.options.registry, { name: field.label });
      if ('reason' in built) continue;
      yield { name: `${field.label}: ${size.toLocaleString('en-US')} ${noun}${size === 1 ? '' : 's'}, ${place(offset, limit)}`, field, request: context.set(field, built.value), ...(offset === 0 ? { expect: 'accept' } : {}) };
    }
  }
  if (keyword === 'Length' && schema.maxLength === undefined && !schema.format && !schema.pattern) {
    yield { name: `${field.label}: ${LONG_TEXT.toLocaleString('en-US')} characters`, field, request: context.set(field, 'a'.repeat(LONG_TEXT)) };
  }
}
