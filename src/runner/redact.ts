import type { ReceivedResponse } from '../types.ts';

const HIDDEN = '***';
const SECRET_NAME = /pass(?:word|wd|phrase|code)|secret|token|api[-_]?key|authorization|credential|private[-_]?key|session[-_]?id/i;
const SECRET_HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie)$/i;
/** `"name": "value"` or `"name": 123`, also in text that is cut off or not quite JSON. The name has a limit, so that a long text full of quotes stays quick. */
const JSON_PAIR = /"((?:[^"\\]|\\.){0,100})"(\s*:\s*)("(?:[^"\\]|\\.)*"?|-?\d[\d.eE+-]*)/g;

/** Hides every text and number below a secret name. Returns the same object if there was nothing to hide. */
function hideBelow(node: unknown, secret: boolean): unknown {
  if (typeof node !== 'object' || node === null) return secret && (typeof node === 'string' || typeof node === 'number') ? HIDDEN : node;
  let changed = false;
  const entries = Object.entries(node).map(([name, child]) => {
    const shown = hideBelow(child, secret || (!Array.isArray(node) && SECRET_NAME.test(name)));
    changed ||= shown !== child;
    return [name, shown] as const;
  });
  if (!changed) return node;
  return Array.isArray(node) ? entries.map(([, child]) => child) : Object.fromEntries(entries);
}

function redactBody(text: string): string {
  const plain = text.replace(JSON_PAIR, (pair, name: string, colon: string) => (SECRET_NAME.test(name) ? `"${name}"${colon}"${HIDDEN}"` : pair));
  try {
    const value: unknown = JSON.parse(plain);
    const shown = hideBelow(value, false);
    return JSON.stringify(shown) === JSON.stringify(value) ? plain : JSON.stringify(shown);
  } catch {
    // Not JSON, or nested too deeply to walk.
    return plain;
  }
}

export function redactText(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) result = result.replaceAll(secret, HIDDEN).replaceAll(encodeURIComponent(secret), HIDDEN);
  return result;
}

export const isSecretName = (name: string): boolean => SECRET_NAME.test(name);
export const isSecretHeader = (name: string): boolean => SECRET_HEADER.test(name) || SECRET_NAME.test(name);

/** Hides credentials, cookies and fields named like a password or token. */
export function redactResponse(response: ReceivedResponse, secrets: string[]): ReceivedResponse {
  return {
    ...response,
    headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, isSecretHeader(name) ? HIDDEN : redactText(value, secrets)])),
    body: redactBody(redactText(response.body, secrets)),
  };
}
