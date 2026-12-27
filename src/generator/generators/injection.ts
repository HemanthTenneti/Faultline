import { isText, typeOf, type CaseGenerator } from '../context.ts';

const PROBES: [value: unknown, description: string][] = [
  ["' OR '1'='1", 'SQL text'],
  ["'", 'a single quote'],
  [{ $ne: null }, 'a NoSQL operator'],
  ['<script>alert(1)</script>', 'a script tag'],
];

export const injection: CaseGenerator = {
  id: 'injection',
  title: 'Injection probes',
  *generate({ endpoint, fields, set, baseline }) {
    for (const field of fields) {
      const schema = field.schema as Record<string, unknown>;
      if (typeOf(field) !== 'string' || schema.enum || 'const' in schema || (field.in === 'path' && endpoint.method !== 'GET')) continue;
      for (const [value, description] of PROBES) {
        yield { name: `${field.label}: ${description}`, field, request: set(field, isText(field, baseline) && typeof value === 'object' ? JSON.stringify(value) : value), expect: 'no-crash' };
      }
    }
  },
};
