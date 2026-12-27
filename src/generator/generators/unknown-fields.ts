import type { Field } from '../../types.ts';
import { typeOf, type CaseGenerator } from '../context.ts';

export const unknownFields: CaseGenerator = {
  id: 'unknown-fields',
  title: 'Fields the docs do not mention',
  *generate({ fields, set }) {
    const present = new Set(fields.map((field) => field.pointer));
    for (const parent of fields) {
      if (parent.in !== 'body' || typeOf(parent) !== 'object') continue;
      // An optional object that is not part of the valid request has nothing to add to.
      const properties = Object.keys(((parent.schema as Record<string, unknown>).properties as object | undefined) ?? {});
      if (parent.pointer && properties.length && !properties.some((name) => present.has(`${parent.pointer}/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`))) continue;
      const field: Field = { in: 'body', pointer: `${parent.pointer}/faultlineUnexpected`, label: parent.label, schema: {}, required: false };
      yield { name: `${parent.label}: an extra field the docs do not mention`, field, request: set(field, 'unexpected') };
    }
  },
};
