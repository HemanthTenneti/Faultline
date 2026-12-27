const TEST_WORDS = new Set(['dev', 'develop', 'development', 'test', 'tests', 'testing', 'tst', 'staging', 'stage', 'stg', 'qa', 'uat', 'sandbox', 'preview', 'local']);
const LOCAL_ENDINGS = ['localhost', 'local', 'test', 'internal', 'home', 'lan'];
const COUNTRY_SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac']);

const isPrivateIp = (host: string): boolean => {
  if (host.startsWith('[')) return /^\[(::1?\]|f[cd]|fe[89ab])/i.test(host);
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number];
  return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254);
};

/** True unless the address is local, private, or says in its name that it is for testing. */
export function looksLikeProduction(baseUrl: string): boolean {
  const host = new URL(baseUrl).hostname.toLowerCase();
  if (isPrivateIp(host)) return false;
  const labels = host.split('.');
  // A name without a dot only works on a private network.
  if (labels.length === 1) return false;
  if (LOCAL_ENDINGS.includes(labels.at(-1)!)) return false;
  // "test.com" is somebody's real domain, so only the labels before the domain count.
  const domain = labels.length > 2 && labels.at(-1)!.length === 2 && COUNTRY_SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  return !labels.slice(0, -domain).some((label) => label.split(/[-_]/).some((word) => TEST_WORDS.has(word.replace(/\d+$/, ''))));
}
