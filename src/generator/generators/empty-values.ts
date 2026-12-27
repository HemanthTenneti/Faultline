import { typeOf, type CaseGenerator } from '../context.ts';

const EMPTY: Record<string, [value: unknown, description: string]> = { string: ['', 'empty text'], array: [[], 'empty list'], object: [{}, 'empty object'] };

export const emptyValues: CaseGenerator = {
  id: 'empty-values',
  title: 'Empty values',
  *generate({ fields, set }) {
    for (const field of fields) {
      const empty = EMPTY[typeOf(field) ?? ''];
      if (empty && field.in !== 'path') yield { name: `${field.label}: ${empty[1]}`, field, request: set(field, empty[0]) };
    }
  },
};
