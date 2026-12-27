import { looksLikeId, missingId, type CaseGenerator } from '../context.ts';

export const missingResource: CaseGenerator = {
  id: 'missing-resource',
  title: 'Records that do not exist',
  *generate({ fields, set }) {
    for (const field of fields) {
      if (field.in === 'path' && looksLikeId(field)) yield { name: `${field.label}: an ID that does not exist`, field, request: set(field, missingId(field)), expect: 'not-found' };
    }
  },
};
