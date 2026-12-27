import { METHODS, type Credentials, type DocsInput, type Method, type ScanOptions } from '../../src/types.ts';
import type { Inspected, Sample } from './types.ts';
import { looksLikeProduction } from '../../src/cli/safety.ts';

export interface Settings {
  baseUrl: string;
  auth: 'none' | 'bearer' | 'apiKey' | 'basic';
  bearer: string;
  apiKey: string;
  apiKeyHeader: string;
  user: string;
  password: string;
  readOnly: boolean;
  /** Methods that are never sent. */
  leftMethods: ReadonlySet<Method>;
  createTestData: boolean;
  cleanUp: boolean;
  /** IDs of the endpoints that are left out. */
  left: ReadonlySet<string>;
  confirmed: boolean;
  rate: string;
  timeout: string;
  maxCases: string;
  params: string;
  otherIds: string;
}

export const isProduction = (baseUrl: string): boolean => URL.canParse(baseUrl) && /^https?:/.test(baseUrl) && looksLikeProduction(baseUrl);

/** The address the docs name for the API, if they name one. */
export function documentedServer(api: Inspected): string | undefined {
  const base = URL.canParse(api.source.location) ? api.source.location : undefined;
  return api.servers.flatMap((server) => (URL.canParse(server, base) && !server.includes('{') ? [new URL(server, base).href.replace(/\/$/, '')] : [])).find((url) => /^https?:/.test(url));
}

export function firstSettings(api: Inspected, sample?: Sample): Settings {
  const server = documentedServer(api);
  return {
    baseUrl: sample?.baseUrl ?? (server && !isProduction(server) ? server : ''),
    auth: sample ? 'bearer' : 'none',
    bearer: sample?.bearer ?? '',
    apiKey: '',
    apiKeyHeader: '',
    user: '',
    password: '',
    readOnly: false,
    leftMethods: new Set(),
    createTestData: false,
    cleanUp: false,
    left: new Set(),
    confirmed: false,
    rate: sample ? '50' : '5',
    timeout: '10',
    maxCases: '200',
    params: '',
    otherIds: Object.entries(sample?.otherIds ?? {}).map(([name, value]) => `${name}=${value}`).join('\n'),
  };
}

export const methodOf = (endpoint: { id: string }): Method => endpoint.id.split(' ')[0] as Method;
/** The methods that the docs use, in the usual order. */
export const methodsOf = (api: Inspected): Method[] => METHODS.filter((method) => api.endpoints.some((e) => !e.unsupported && methodOf(e) === method));
export const isChosen = (endpoint: Inspected['endpoints'][number], { left, leftMethods }: Pick<Settings, 'left' | 'leftMethods'>): boolean => !endpoint.unsupported && !left.has(endpoint.id) && !leftMethods.has(methodOf(endpoint));

/** Consent to test a production address holds for that address only. */
export const withChange = <K extends keyof Settings>(settings: Settings, key: K, value: Settings[K]): Settings => ({ ...settings, ...(key === 'baseUrl' ? { confirmed: false } : {}), [key]: value });

export type Problems = Partial<Record<keyof Settings, string>>;

function pairs(text: string): Record<string, string> | undefined {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const entries = lines.map((line) => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim()] as const);
  return lines.every((line) => line.indexOf('=') > 0) && entries.every(([name, value]) => name && value) ? Object.fromEntries(entries) : undefined;
}

/** Turns the form into scan options, or says what is wrong with each field. */
export function toOptions(s: Settings, docs: DocsInput, api: Inspected): { options: ScanOptions } | { problems: Problems } {
  const problems: Problems = {};
  const baseUrl = s.baseUrl.trim();
  if (!baseUrl) problems.baseUrl = 'Enter the address of the API to test.';
  else if (!URL.canParse(baseUrl) || !/^https?:/.test(baseUrl)) problems.baseUrl = 'Start the address with http:// or https://.';
  else if (isProduction(baseUrl) && !s.confirmed) problems.confirmed = 'Tick this box to test a production address.';

  const credentials: Credentials = {};
  if (s.auth === 'bearer') {
    if (s.bearer.trim()) credentials.bearer = s.bearer.trim();
    else problems.bearer = 'Enter the token, or choose "No login".';
  } else if (s.auth === 'apiKey') {
    if (s.apiKey.trim()) credentials.apiKey = s.apiKey.trim();
    else problems.apiKey = 'Enter the key, or choose "No login".';
    if (s.apiKeyHeader.trim()) credentials.apiKeyHeader = s.apiKeyHeader.trim();
  } else if (s.auth === 'basic') {
    if (s.user) credentials.basic = `${s.user}:${s.password}`;
    else problems.user = 'Enter the user name, or choose "No login".';
  }

  const rate = Number(s.rate);
  if (!(rate > 0)) problems.rate = 'Enter a number above 0.';
  const timeout = Number(s.timeout);
  if (!(timeout > 0)) problems.timeout = 'Enter a number above 0.';
  const maxCases = Number(s.maxCases);
  if (!(Number.isInteger(maxCases) && maxCases > 0)) problems.maxCases = 'Enter a whole number above 0.';
  const params = pairs(s.params);
  if (!params) problems.params = 'Write one name=value on each line.';
  const otherIds = pairs(s.otherIds);
  if (!otherIds) problems.otherIds = 'Write one name=value on each line.';
  const chosen = api.endpoints.filter((e) => isChosen(e, s));
  if (!chosen.length) problems.left = 'Choose at least one endpoint.';

  if (Object.keys(problems).length) return { problems };
  return { options: { docs, baseUrl, credentials, rate, timeoutMs: timeout * 1000, maxCases, readOnly: s.readOnly, methods: s.leftMethods.size ? METHODS.filter((method) => !s.leftMethods.has(method)) : [], createTestData: s.createTestData && !s.readOnly, cleanUp: s.cleanUp && !s.readOnly, include: [], exclude: [...s.left], params: params!, otherIds: otherIds! } };
}
