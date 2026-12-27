import type { Credentials, Endpoint, RequestPlan, SecurityScheme } from '../types.ts';

export interface Credential {
  in: 'header' | 'query';
  name: string;
  value: string;
  /** How a shell command should write the value: real credentials as a variable, never the secret itself. */
  shell: string;
  secret: boolean;
}

/** Makes text from the docs harmless between double quotes in a shell command. */
export const inDoubleQuotes = (text: string): string => text.replace(/[\\"`$]/g, '\\$&');
const base64url = (value: string) => Buffer.from(value).toString('base64url');
/** Looks like a real token whose time ran out on 9 September 2001. */
const EXPIRED_JWT = [base64url('{"alg":"HS256","typ":"JWT"}'), base64url('{"sub":"faultline","iat":999996400,"exp":1000000000}'), base64url('faultline-invalid-signature')].join('.');
const FAKE: Credentials = { bearer: EXPIRED_JWT, apiKey: 'faultline-invalid-key', basic: 'faultline:invalid' };

export const hasCredentials = (credentials: Credentials): boolean => Boolean(credentials.bearer || credentials.apiKey || credentials.basic);

const isCovered = (scheme: SecurityScheme, credentials: Credentials): boolean => scheme.type !== 'other' && Boolean(credentials[scheme.type]);

/** The headers and query values that identify the caller, for one endpoint. */
export function credentialsFor(endpoint: Endpoint, supplied: Credentials, mode: RequestPlan['credentials']): Credential[] {
  if (mode === 'none') return [];
  const secret = mode === 'valid';
  const values = secret ? supplied : { ...FAKE, ...(supplied.apiKeyHeader ? { apiKeyHeader: supplied.apiKeyHeader } : {}) };
  const usual: SecurityScheme[] = [{ type: 'bearer' }, { type: 'basic' }, { type: 'apiKey', in: 'header', name: 'X-API-Key' }];
  const covered = endpoint.security.find((schemes) => schemes.length && schemes.every((scheme) => isCovered(scheme, supplied)));
  const schemes = covered ?? (secret ? usual.filter((scheme) => isCovered(scheme, supplied)) : (endpoint.security.find((s) => s.length)?.map((s) => (s.type === 'other' ? { type: 'bearer' as const } : s)) ?? [{ type: 'bearer' }]));

  const result: Credential[] = [];
  for (const scheme of schemes) {
    if (scheme.type === 'bearer') {
      result.push({ in: 'header', name: 'authorization', value: `Bearer ${values.bearer}`, shell: secret ? 'Bearer $FAULTLINE_BEARER' : `Bearer ${values.bearer}`, secret });
    } else if (scheme.type === 'basic') {
      const encoded = Buffer.from(values.basic!).toString('base64');
      result.push({ in: 'header', name: 'authorization', value: `Basic ${encoded}`, shell: secret ? 'Basic $(printf %s "$FAULTLINE_BASIC" | base64)' : `Basic ${encoded}`, secret });
    } else if (scheme.type === 'apiKey') {
      const shell = secret ? '$FAULTLINE_API_KEY' : values.apiKey!;
      if (values.apiKeyHeader) result.push({ in: 'header', name: values.apiKeyHeader, value: values.apiKey!, shell, secret });
      else if (scheme.in === 'cookie') result.push({ in: 'header', name: 'cookie', value: `${scheme.name}=${values.apiKey}`, shell: `${inDoubleQuotes(scheme.name)}=${shell}`, secret });
      else result.push({ in: scheme.in, name: scheme.name, value: values.apiKey!, shell, secret });
    }
  }
  return result;
}

/** Every form a supplied credential can appear in, for hiding it in output. */
export function secretsOf({ bearer, apiKey, basic }: Credentials): string[] {
  const password = basic?.split(':').slice(1).join(':');
  // Hiding a one or two letter "secret" would blank out ordinary words.
  return [bearer, apiKey, basic, password, basic && Buffer.from(basic).toString('base64')].filter((s): s is string => Boolean(s && s.length >= 4)).sort((a, b) => b.length - a.length);
}
