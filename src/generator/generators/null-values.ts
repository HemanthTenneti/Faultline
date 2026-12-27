import { isText, type CaseGenerator } from '../context.ts';

export const nullValues: CaseGenerator = {
  id: 'null-values',
  title: 'Null values',
  *generate({ fields, set, baseline }) {
    for (const field of fields) if (!isText(field, baseline)) yield { name: `${field.label}: null`, field, request: set(field, null) };
  },
};
