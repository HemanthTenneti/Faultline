import { UsageError } from '../engine.ts';
import { METHODS, type Credentials, type DocsInput, type Method, type ScanOptions } from '../types.ts';

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const refuse = (name: string, wanted: string): never => {
  throw new UsageError(`"${name}" must be ${wanted}.`, 'Check the settings and try again.');
};

/** A web address or an uploaded file. Never a path: the page must not be able to read this machine. */
export function readDocs(body: unknown): DocsInput {
  const docs = isObject(body) ? body.docs : undefined;
  if (isObject(docs) && typeof docs.name === 'string' && typeof docs.text === 'string') return { name: docs.name, text: docs.text };
  if (typeof docs === 'string' && /^https?:\/\//i.test(docs.trim())) return docs.trim();
  throw new UsageError('The docs address must start with http:// or https://.', 'For a file on this computer, use "Choose a file".');
}

function number(body: Fields, name: string, whole: boolean): number {
  const value = body[name];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || (whole && !Number.isInteger(value))) return refuse(name, whole ? 'a whole number above 0' : 'a number above 0');
  return value;
}
function texts(body: Fields, name: string): string[] {
  const value = body[name] ?? [];
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : refuse(name, 'a list of texts');
}
function methods(body: Fields): Method[] {
  const value = texts(body, 'methods');
  return value.every((name) => (METHODS as readonly string[]).includes(name)) ? (value as Method[]) : refuse('methods', `a list of ${METHODS.join(', ')}`);
}
function pairs(body: Fields, name: string): Record<string, string> {
  const value = body[name] ?? {};
  return isObject(value) && Object.values(value).every((item) => typeof item === 'string') ? (value as Record<string, string>) : refuse(name, 'a set of names and values');
}

/** Checks what the page sent, field by field. */
export function readOptions(body: unknown): ScanOptions {
  const docs = readDocs(body);
  const fields = body as Fields;
  const supplied = pairs(fields, 'credentials');
  const credentials: Credentials = {};
  for (const name of ['bearer', 'apiKey', 'apiKeyHeader', 'basic'] as const) if (supplied[name]) credentials[name] = supplied[name];
  if (credentials.basic && !credentials.basic.includes(':')) refuse('credentials', 'a user name and a password');
  return {
    docs,
    credentials,
    baseUrl: typeof fields.baseUrl === 'string' ? fields.baseUrl.trim() : refuse('baseUrl', 'a web address'),
    rate: number(fields, 'rate', false),
    timeoutMs: number(fields, 'timeoutMs', false),
    maxCases: number(fields, 'maxCases', true),
    readOnly: fields.readOnly === true,
    methods: methods(fields),
    createTestData: fields.createTestData === true,
    cleanUp: fields.cleanUp === true,
    include: texts(fields, 'include'),
    exclude: texts(fields, 'exclude'),
    params: pairs(fields, 'params'),
    otherIds: pairs(fields, 'otherIds'),
  };
}
