import { valueFor, type CaseGenerator } from '../context.ts';

export const auth: CaseGenerator = {
  id: 'auth',
  title: 'Access without permission',
  *generate({ endpoint, baseline, fields, set, options }) {
    if (endpoint.auth === 'required') {
      yield { name: 'no credentials', request: { ...baseline, credentials: 'none' }, expect: 'unauthorized' };
      yield { name: 'expired or invalid credentials', request: { ...baseline, credentials: 'invalid' }, expect: 'unauthorized' };
    }
    if (endpoint.method !== 'GET') return;
    for (const field of fields) {
      const id = field.in === 'path' ? valueFor(options.otherIds, endpoint.path, field.label) : undefined;
      if (id !== undefined) yield { name: `${field.label}: another user's record`, field, request: set(field, id), expect: 'forbidden' };
    }
  },
};
