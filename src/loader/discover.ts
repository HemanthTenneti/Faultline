import { parse } from 'node-html-parser';
import { parseSpec } from './openapi.ts';
import type { DocsFetcher, SourceText } from './source.ts';

const USUAL_ADDRESSES = [
  'openapi.json', 'openapi.yaml', 'openapi.yml', 'swagger.json', 'swagger.yaml',
  'v3/api-docs', 'v2/api-docs', 'api-docs', 'api-docs.json', 'docs-json', 'docs/openapi.json',
  'api/openapi.json', 'api/swagger.json', 'api/docs-json', 'api/schema/',
  'swagger/v1/swagger.json', 'swagger/doc.json', '.well-known/openapi.json',
];
const MAX_FETCHES = 40;

export interface FoundSpec {
  document: Record<string, unknown>;
  source: SourceText;
  foundBy: string;
}

/** Returns the text of the JSON object that starts at `start`, honouring strings. */
function balancedObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

/** Finds a whole spec written inside a script, as Redoc and swagger-ui-express do. */
export function embeddedSpec(script: string): Record<string, unknown> | undefined {
  for (const match of script.matchAll(/"(?:openapi|swagger)"\s*:\s*"[23]/g)) {
    let start = match.index;
    for (let tries = 0; tries < 20 && start > 0; tries++) {
      start = script.lastIndexOf('{', start - 1);
      if (start < 0) break;
      const candidate = balancedObject(script, start);
      const spec = candidate && start + candidate.length > match.index ? parseSpec(candidate) : undefined;
      if (spec) return spec;
    }
  }
  return undefined;
}

const DOCS_TOOL = /SwaggerUI|Redoc|apiReference|ApiReference|swagger|openapi|rapidoc/i;

function addressesInScript(script: string, base: string): string[] {
  if (!DOCS_TOOL.test(script)) return [];
  const patterns = [/\b(?:url|specUrl|spec-url|configUrl)["']?\s*[:=]\s*["'`]([^"'`\s]+)["'`]/g, /Redoc\.init\(\s*["'`]([^"'`\s]+)["'`]/g];
  const named = patterns.flatMap((pattern) => [...script.matchAll(pattern)].map((match) => match[1]!));
  // Last resort: anything that looks like a spec file. Pages often build the address from variables.
  const loose = [...script.matchAll(/(?:https?:\/\/|\.{0,2}\/)[^\s"'`,=<>()]+?(?:\.json|\.ya?ml|api-docs)\b/g)].map((match) => match[0]);
  const host = URL.canParse(base) ? new URL(base).host : '';
  const sameSite = (address: string) => (URL.canParse(address, base) && new URL(address, base).host === host ? 0 : 1);
  return [...named, ...loose.sort((a, b) => sameSite(a) - sameSite(b))];
}

export async function findSpec(page: SourceText, fetcher: DocsFetcher): Promise<FoundSpec | undefined> {
  const root = parse(page.text, { blockTextElements: { script: true, style: true } });
  const tried = new Set<string>();

  const tryAddress = async (address: string, base: string, foundBy: string): Promise<FoundSpec | undefined> => {
    let url: string;
    try {
      url = new URL(address, base).href;
    } catch {
      return undefined;
    }
    if (!/^https?:/.test(url) || tried.has(url) || tried.size >= MAX_FETCHES) return undefined;
    tried.add(url);
    try {
      const source = await fetcher.fetch(url);
      const document = parseSpec(source.text);
      return document && { document, source, foundBy };
    } catch {
      return undefined; // Most guesses do not exist.
    }
  };
  const fromScript = async (script: string, base: string, foundBy: string): Promise<FoundSpec | undefined> => {
    const document = embeddedSpec(script);
    if (document) return { document, source: { ...page, text: '' }, foundBy: `${foundBy} (embedded)` };
    for (const address of addressesInScript(script, base)) {
      const found = await tryAddress(address, base, foundBy);
      if (found) return found;
    }
    return undefined;
  };

  const attributes: [string, string][] = [
    ['redoc', 'spec-url'], ['rapi-doc', 'spec-url'], ['elements-api', 'apidescriptionurl'], ['script', 'data-url'],
    ['link[rel="service-desc"]', 'href'], ['link[rel="describedby"]', 'href'],
  ];
  for (const [selector, attribute] of attributes) {
    for (const element of root.querySelectorAll(selector)) {
      // Attribute names are matched without regard to case, as browsers do.
      const value = Object.entries(element.attributes).find(([name]) => name.toLowerCase() === attribute)?.[1];
      const found = value && (await tryAddress(value, page.location, `the page's <${selector.split('[')[0]}> tag`));
      if (found) return found;
    }
  }

  const scripts = root.querySelectorAll('script');
  for (const script of scripts) {
    const text = `${script.rawText}\n${script.getAttribute('data-configuration') ?? ''}`;
    const found = await fromScript(text, page.location, 'a script in the page');
    if (found) return found;
  }
  for (const script of scripts) {
    const src = script.getAttribute('src');
    if (!src || !/(swagger-initializer|swagger-ui-init|swagger|redoc|openapi|api-reference)[^/]*\.js/i.test(src) || /bundle|preset|standalone/i.test(src)) continue;
    try {
      const file = await fetcher.fetch(new URL(src, page.location).href);
      const found = await fromScript(file.text, page.location, src.split('/').pop()!);
      if (found) return found;
    } catch {
      // The page still works as HTML without it.
    }
  }

  for (const link of root.querySelectorAll('a')) {
    const href = link.getAttribute('href') ?? '';
    if (!/\.(json|ya?ml)(\?|$)/i.test(href) && !/openapi|swagger|api-docs/i.test(href)) continue;
    if (!/openapi|swagger|api-docs|spec/i.test(`${href} ${link.text}`)) continue;
    const found = await tryAddress(href, page.location, 'a link on the page');
    if (found) return found;
  }

  if (!page.isRemote) return undefined;
  const usual = [...USUAL_ADDRESSES.map((address) => `/${address}`), ...USUAL_ADDRESSES.slice(0, 5).map((address) => `./${address}`)];
  for (let i = 0; i < usual.length; i += 6) {
    const batch = await Promise.all(usual.slice(i, i + 6).map((address) => tryAddress(address, page.location, 'a usual address on the same site')));
    const found = batch.find((result) => result !== undefined);
    if (found) return found;
  }
  return undefined;
}
