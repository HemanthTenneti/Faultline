import type { Schema } from '../../types.ts';
import { typesOf } from '../../schema/registry.ts';
import { isText, typeOf, type CaseGenerator } from '../context.ts';

const WRONG: Record<string, [value: unknown, description: string][]> = {
  string: [[12345, 'a number instead of text'], [{}, 'an object instead of text']],
  number: [['not-a-number', 'text instead of a number']],
  integer: [['not-a-number', 'text instead of a number'], [1.5, 'a decimal instead of a whole number']],
  boolean: [['not-a-boolean', 'text instead of true or false']],
  array: [[{}, 'an object instead of a list']],
  object: [[[], 'a list instead of an object']],
};

export const wrongTypes: CaseGenerator = {
  id: 'wrong-types',
  title: 'Values of the wrong type',
  *generate({ fields, set, baseline, options }) {
    for (const field of fields) {
      const type = typeOf(field) ?? '';
      if (!isText(field, baseline)) {
        for (const [value, description] of WRONG[type] ?? []) yield { name: `${field.label}: ${description}`, field, request: set(field, value) };
      } else if (type === 'array') {
        const items = typesOf(options.registry.resolve((field.schema as Record<string, unknown>).items as Schema | undefined))[0] ?? '';
        for (const [value, description] of isPlain(items) ? WRONG[items]! : []) yield { name: `${field.label}: ${description} in the list`, field, request: set(field, [value]) };
      } else if (isPlain(type)) {
        for (const [value, description] of WRONG[type]!) yield { name: `${field.label}: ${description}`, field, request: set(field, value) };
      }
    }
  },
};

/** Types that can be told apart from text in a URL or form. */
const isPlain = (type: string) => type === 'number' || type === 'integer' || type === 'boolean';
