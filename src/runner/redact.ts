import type { ReceivedResponse } from '../types.ts';

const HIDDEN = '***';
const SECRET_NAME = /pass(?:word|wd|phrase|code)|secret|token|api[-_]?key|authorization|credential|private[-_]?key|session[-_]?id/i;
const SECRET_HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie)$/i;
/** `"name": "value"` or `"name": 123`, also in text that is cut off or not quite JSON. */
const JSON_PAIR = /"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*"?|-?\d[\d.eE+-]*)/g;

export function redactText(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) result = result.replaceAll(secret, HIDDEN).replaceAll(encodeURIComponent(secret), HIDDEN);
  return result;
}

export const isSecretHeader = (name: string): boolean => SECRET_HEADER.test(name) || SECRET_NAME.test(name);

/** Hides credentials, cookies and fields named like a password or token. */
export function redactResponse(response: ReceivedResponse, secrets: string[]): ReceivedResponse {
  return {
    ...response,
    headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, isSecretHeader(name) ? HIDDEN : redactText(value, secrets)])),
    body: redactText(response.body, secrets).replace(JSON_PAIR, (pair, name: string, colon: string) => (SECRET_NAME.test(name) ? `"${name}"${colon}"${HIDDEN}"` : pair)),
  };
}
