import { lookup } from 'node:dns';
import { readFile, stat } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { resolve } from 'node:path';
import { Agent, request } from 'undici';
import { whyNoConnection } from '../network.ts';

const MAX_BYTES = 20 * 1024 * 1024;
/** Pages saved from a browser are large. The browser interface allows about as much. */
const MAX_FILE_BYTES = 45 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

/** What to do when only a browser can show the page. */
export const SAVE_PAGE = 'If the page opens in your browser, save it there as "Webpage, Complete" and give Faultline the saved file.';

/** A problem with the documentation, worded for the person running the tool. */
export class LoaderError extends Error {
  readonly suggestion: string;
  constructor(message: string, suggestion = '') {
    super(message);
    this.name = 'LoaderError';
    this.suggestion = suggestion;
  }
}

export interface SourceText {
  text: string;
  /** Absolute file path, or the URL after redirects. */
  location: string;
  isRemote: boolean;
  contentType: string;
}

export const isUrl = (value: string): boolean => /^https?:\/\//i.test(value);

/** People copy the address of the page that shows a file. This is the address of the file itself. */
export function toRawAddress(url: string): string {
  const { hostname, pathname, search } = new URL(url);
  const github = hostname === 'github.com' && /^\/([^/]+\/[^/]+)\/blob\/(.+)$/.exec(pathname);
  if (github) return `https://raw.githubusercontent.com/${github[1]}/${github[2]}`;
  if (hostname === 'gist.github.com' && /^\/[^/]+\/[0-9a-f]{20,}\/?$/.test(pathname)) return `https://gist.githubusercontent.com${pathname.replace(/\/$/, '')}/raw`;
  if (pathname.includes('/-/blob/')) return url.replace('/-/blob/', '/-/raw/').replace(/#.*$/, '');
  if (hostname === 'bitbucket.org' && /^\/[^/]+\/[^/]+\/src\//.test(pathname)) return `https://bitbucket.org${pathname.replace('/src/', '/raw/')}${search}`;
  return url;
}

const privateRanges = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) {
  privateRanges.addSubnet(net, bits, 'ipv4');
}
privateRanges.addAddress('::', 'ipv6');
privateRanges.addAddress('::1', 'ipv6');
privateRanges.addSubnet('fc00::', 7, 'ipv6');
privateRanges.addSubnet('fe80::', 10, 'ipv6');

/** IPv4 addresses written inside IPv6, such as ::ffff:127.0.0.1, are checked as IPv4 by BlockList. */
export function isPrivateAddress(address: string): boolean {
  return privateRanges.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

export function assertAddressAllowed(address: string, cameFromPublicPage: boolean): void {
  if (cameFromPublicPage && isPrivateAddress(address)) {
    throw new LoaderError(
      `The documentation points to a private network address (${address}), so Faultline did not follow it.`,
      'If you trust it, download the spec and pass the file instead.',
    );
  }
}

/**
 * Fetches documentation. Once any document came from a public address, later
 * requests may not reach private ones: a hostile page could otherwise use
 * Faultline to read services on the user's own network.
 */
export class DocsFetcher {
  #cameFromPublic = false;
  #lastAddress = '';
  readonly #agent = new Agent({
    headersTimeout: TIMEOUT_MS,
    bodyTimeout: TIMEOUT_MS,
    connect: {
      timeout: TIMEOUT_MS,
      // Checked here, at connection time, so a name cannot resolve differently after the check.
      lookup: (hostname, options, callback) => {
        lookup(hostname, { ...options, all: true }, (error, addresses) => {
          if (error) return callback(error, '', 0);
          try {
            for (const { address } of addresses) assertAddressAllowed(address, this.#cameFromPublic);
          } catch (refused) {
            return callback(refused as Error, '', 0);
          }
          this.#lastAddress = addresses[0]?.address ?? '';
          if (options.all) return (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
          callback(null, addresses[0]!.address, addresses[0]!.family);
        });
      },
    },
  });

  async fetch(url: string): Promise<SourceText> {
    if (!URL.canParse(url)) throw new LoaderError(`${url} is not a complete address.`, 'It looks like https://example.com/openapi.json.');
    let current = toRawAddress(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = new URL(current);
      const host = target.hostname.replace(/^\[|\]$/g, '');
      if (isIP(host)) {
        assertAddressAllowed(host, this.#cameFromPublic);
        this.#lastAddress = host;
      }
      const response = await this.#request(target);
      if (this.#lastAddress && !isPrivateAddress(this.#lastAddress)) this.#cameFromPublic = true;

      const redirect = response.headers.location;
      if (response.statusCode >= 300 && response.statusCode < 400 && typeof redirect === 'string') {
        await response.body.dump();
        current = new URL(redirect, target).href;
        if (!isUrl(current)) throw new LoaderError(`${url} redirects to an address Faultline cannot open.`);
        continue;
      }
      if (response.statusCode >= 400) {
        await response.body.dump();
        const blocked = [401, 403, 429, 503].includes(response.statusCode);
        throw new LoaderError(`${current} answered with status ${response.statusCode}${response.headers['cf-mitigated'] ? ', because it only lets browsers in' : ''}.`, blocked ? `It may need a login or only let browsers in. ${SAVE_PAGE}` : 'Check the address, and that it opens without signing in.');
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new LoaderError(`${current} is larger than 20 MB.`);
        chunks.push(chunk);
      }
      return { text: Buffer.concat(chunks).toString('utf8'), location: current, isRemote: true, contentType: String(response.headers['content-type'] ?? '') };
    }
    throw new LoaderError(`${url} redirects too many times.`);
  }

  async #request(target: URL) {
    try {
      return await request(target, { dispatcher: this.#agent, headers: { accept: 'application/json, application/yaml, text/html, */*', 'user-agent': 'faultline' } });
    } catch (error) {
      if (error instanceof LoaderError) throw error;
      throw new LoaderError(`Could not open ${target.href}. ${whyNoConnection(error)}.`, 'Check the address and your connection.');
    }
  }

  close(): Promise<void> {
    return this.#agent.close();
  }
}

export async function readLocalFile(path: string): Promise<SourceText> {
  const location = resolve(path);
  try {
    if ((await stat(location)).size > MAX_FILE_BYTES) throw new LoaderError(`${path} is larger than 45 MB.`);
    return { text: await readFile(location, 'utf8'), location, isRemote: false, contentType: '' };
  } catch (error) {
    if (error instanceof LoaderError) throw error;
    throw new LoaderError(`Could not read ${path}.`, 'Check the path, or pass a URL starting with http:// or https://.');
  }
}
