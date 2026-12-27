const WORDS: Record<string, string> = {
  ECONNREFUSED: 'Nothing is listening at this address',
  ENOTFOUND: 'There is no server with this name',
  EAI_AGAIN: 'The name of the server could not be looked up',
  ECONNRESET: 'The connection was cut',
  UND_ERR_SOCKET: 'The connection was cut',
  EHOSTUNREACH: 'There is no way to this address from here',
  ENETUNREACH: 'There is no way to this address from here',
  ETIMEDOUT: 'The server did not take the connection in time',
  UND_ERR_CONNECT_TIMEOUT: 'The server did not take the connection in time',
};

/** Says in words why a request got no answer. */
export function whyNoConnection(error: unknown): string {
  const { code = '', message = '' } = (error ?? {}) as { code?: string; message?: string };
  if (Object.hasOwn(WORDS, code)) return `${WORDS[code]} (${code})`;
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return `Its security certificate is not trusted: ${message || code}`;
  return code && !message.includes(code) ? `${message} (${code})`.trim() : message || 'The connection failed';
}
