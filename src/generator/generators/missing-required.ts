import type { CaseGenerator } from '../context.ts';

export const missingRequired: CaseGenerator = {
  id: 'missing-required',
  title: 'Missing required fields',
  *generate({ fields, remove }) {
    for (const field of fields) {
      // Without a path parameter the URL would belong to a different endpoint. A missing body has its own generator.
      if (!field.required || field.in === 'path' || (field.in === 'body' && !field.pointer)) continue;
      yield { name: `${field.label}: missing`, field, request: remove(field) };
    }
  },
};
