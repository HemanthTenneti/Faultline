import { toRegExp } from '../../schema/registry.ts';
import { typeOf, type CaseGenerator } from '../context.ts';

const BAD: Record<string, [value: string, description: string]> = {
  email: ['not-an-email', 'not an email address'],
  date: ['2024-02-30', 'a date that does not exist'],
  'date-time': ['2024-13-01T25:00:00Z', 'a time that does not exist'],
  uuid: ['not-a-uuid', 'not a UUID'],
  uri: ['not a uri', 'not a web address'],
  ipv4: ['999.1.1.1', 'not an IP address'],
};

export const badFormats: CaseGenerator = {
  id: 'bad-formats',
  title: 'Badly formatted values',
  *generate({ fields, set }) {
    for (const field of fields) {
      const schema = field.schema as Record<string, unknown>;
      const bad = typeOf(field) === 'string' ? BAD[String(schema.format)] : undefined;
      if (bad) yield { name: `${field.label}: ${bad[1]}`, field, request: set(field, bad[0]) };
      if (Array.isArray(schema.enum)) {
        const numbers = schema.enum.filter((v) => typeof v === 'number');
        yield { name: `${field.label}: a value outside the allowed list`, field, request: set(field, numbers.length ? Math.max(...numbers) + 1 : 'faultline-invalid-value') };
      }
      if (typeof schema.pattern === 'string') {
        const value = ['!', ''].find((text) => !toRegExp(schema.pattern as string).test(text));
        if (value !== undefined && !(value === '' && field.in === 'path')) yield { name: `${field.label}: text that breaks the documented pattern`, field, request: set(field, value) };
      }
    }
  },
};
