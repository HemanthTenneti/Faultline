import { readdir } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import type { ApiModel } from '../types.ts';
import { specInComments } from './code-comments.ts';
import { shape } from './examples.ts';
import { parseSpec, parseText } from './openapi.ts';
import type { Examples } from './requests.ts';
import { LoaderError, readLocalFile, type SourceText } from './source.ts';

const SKIPPED = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'coverage', 'venv', '__pycache__', 'bower_components', 'Pods', 'faultline-report']);
const MAX_ENTRIES = 50_000;
const MAX_DEPTH = 12;
const MAX_BYTES = 200 * 1024 * 1024;

const SPEC = /\.(?:json|ya?ml|raml)$/i;
const CODE = /\.(?:[cm]?[jt]sx?|py|rb|php|java|kt|go|cs|scala|swift|rs)$/i;
const REQUESTS = /\.(?:http|rest|hurl|bru)$/i;
const WRITTEN = /\.(?:md|mdx|markdown|rst|apib)$/i;

/** The files of a project, those nearest to the top first. */
async function listFiles(folder: string): Promise<string[]> {
  const files: string[] = [];
  let level = [folder];
  let entries = 0;
  for (let depth = 0; depth < MAX_DEPTH && level.length; depth++) {
    const next: string[] = [];
    for (const path of level) {
      const inside = await readdir(path, { withFileTypes: true }).catch(() => []);
      for (const entry of inside.sort((a, b) => a.name.localeCompare(b.name))) {
        if (++entries > MAX_ENTRIES) throw new LoaderError(`${folder} holds more than ${MAX_ENTRIES.toLocaleString('en')} files.`, 'Give the folder that holds the documentation.');
        // Links are not followed: they can lead out of the folder, or in a circle.
        if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED.has(entry.name)) next.push(join(path, entry.name));
        else if (entry.isFile() && [SPEC, CODE, REQUESTS, WRITTEN].some((kind) => kind.test(entry.name))) files.push(join(path, entry.name));
      }
    }
    level = next;
  }
  return files;
}

export interface FolderReaders {
  /** Reads one file by itself. */
  load: (source: SourceText) => Promise<ApiModel>;
  requests: (text: string) => Examples | undefined;
  fromRequests: (examples: Examples, location: string) => ApiModel;
  fromComments: (document: Record<string, unknown>, source: SourceText) => Promise<ApiModel>;
}

/** Reads a project folder: a spec if there is one, or else everything else that describes the API. */
export async function loadFolder(folder: string, readers: FolderReaders): Promise<ApiModel> {
  const files = await listFiles(folder);
  let bytes = 0;
  const texts = new Map<string, SourceText>();
  const read = async (file: string): Promise<SourceText> => {
    const known = texts.get(file);
    if (known) return known;
    const source = await readLocalFile(file).catch(() => ({ text: '', location: file, isRemote: false, contentType: '' }));
    bytes += source.text.length;
    if (bytes > MAX_BYTES) throw new LoaderError(`The files in ${folder} are too large to read together.`, 'Give the folder that holds the documentation.');
    texts.set(file, source);
    return source;
  };
  const name = (file: string) => relative(folder, file);
  const note = (api: ApiModel, others: string[], what: string): ApiModel => {
    if (others.length) api.warnings.unshift(`${what} ${name(api.source.location)}. Also found: ${others.slice(0, 5).map(name).join(', ')}${others.length > 5 ? ` and ${others.length - 5} more` : ''}. To use another one, give its path.`);
    return api;
  };

  const specs: string[] = [];
  for (const file of files.filter((path) => SPEC.test(path))) {
    const source = await read(file);
    const { text } = source;
    const isSpec = /^\uFEFF?#%RAML (?:0\.8|1\.0)[ \t]*\r?$/m.test(text.slice(0, 40)) || /"discovery#restDescription"/.test(text.slice(0, 5000)) || parseSpec(text) !== undefined;
    if (isSpec) specs.push(file);
  }
  // Tests and examples often hold specs of their own.
  const isAside = (file: string) => /(?:^|[\\/])(?:tests?|__tests__|spec|fixtures|examples?|samples?|demo|mocks?)[\\/]/i.test(name(file));
  const [spec, ...otherSpecs] = [...specs.filter((file) => !isAside(file)), ...specs.filter(isAside)];
  if (spec) return note(await readers.load(await read(spec)), otherSpecs, 'The folder has several specs. This is');

  const code = files.filter((path) => CODE.test(path));
  const commented: string[] = [];
  for (const file of code) {
    const { text } = await read(file);
    if (/^[ \t]*\*[ \t]*@(?:openapi|swagger)\b/m.test(text)) commented.push(text);
  }
  const inComments = commented.length ? specInComments(commented.join('\n')) : undefined;
  if (inComments) return readers.fromComments(inComments, { text: '', location: folder, isRemote: false, contentType: '' });

  const found: Examples[] = [];
  let title = '';
  for (const file of files.filter((path) => REQUESTS.test(path) || SPEC.test(path))) {
    const { text } = await read(file);
    if (REQUESTS.test(file)) {
      const examples = readers.requests(text);
      if (examples) found.push(examples);
    } else if (/(?:^|[\\/])bruno\.json$/.test(file)) {
      const settings = parseText(text) as { name?: unknown } | undefined;
      if (typeof settings?.name === 'string') title ||= settings.name;
    }
  }
  const requests = found.flatMap((examples) => examples.requests);
  if (requests.length) {
    // Of several environments, the first one to name a variable counts.
    const variables = Object.assign({}, ...found.map((examples) => examples.variables ?? {}).reverse());
    const api = readers.fromRequests({ title: title || (folder.split(/[\\/]/).filter(Boolean).at(-1) ?? ''), foundBy: found.find((examples) => examples.requests.length)!.foundBy, requests, variables, warnings: [...new Set(found.flatMap((examples) => examples.warnings ?? []))] }, folder);
    if (api.endpoints.length) return api;
  }

  // Collections and recordings are JSON files like any other.
  for (const file of files.filter((path) => SPEC.test(path) && extname(path).toLowerCase() !== '.raml')) {
    const source = await read(file);
    if (!/"(?:_postman_id|_type|log|api)"|getpostman\.com|insomnia|"type"\s*:\s*"(?:get|post|put|delete)"/i.test(source.text.slice(0, 5000))) continue;
    const api = await readers.load(source).catch(() => undefined);
    if (api?.endpoints.length) return api;
  }

  const apis: ApiModel[] = [];
  for (const file of [...code.filter((path) => /@api\s+\{\w+\}/.test(texts.get(path)?.text ?? '')), ...files.filter((path) => WRITTEN.test(path) && !/(?:^|[\\/])(?:changelog|history|contributing|license)\b/i.test(path))]) {
    const api = await readers.load(await read(file)).catch(() => undefined);
    if (api?.endpoints.length) apis.push(api);
  }
  if (apis.length) return combine(apis, folder, name);
  throw new LoaderError(`No API documentation was found in ${folder}.`, 'Faultline looks for OpenAPI and RAML files, collections, request files, comments in code and written docs. If you have one in another place, give its path.');
}

/** Puts files that each describe a few endpoints together. The fuller description of an endpoint wins. */
function combine(apis: ApiModel[], folder: string, name: (file: string) => string): ApiModel {
  const [first] = apis;
  if (apis.length === 1) return first!;
  const endpoints = new Map<string, ApiModel['endpoints'][number]>();
  const weight = (e: ApiModel['endpoints'][number]) => e.params.length + (e.body ? 1 + Object.keys((e.body.schema as { properties?: object }).properties ?? {}).length : 0);
  for (const endpoint of apis.flatMap((api) => api.endpoints)) {
    const key = `${endpoint.method} ${shape(endpoint.path)}`;
    const old = endpoints.get(key);
    if (!old || weight(endpoint) > weight(old)) endpoints.set(key, endpoint);
  }
  const files = apis.map((api) => name(api.source.location));
  return {
    ...first!,
    source: { kind: 'html', location: folder, foundBy: `reading ${apis.length} files` },
    servers: [...new Set(apis.flatMap((api) => api.servers))],
    endpoints: [...endpoints.values()],
    warnings: [`Read from ${files.slice(0, 8).join(', ')}${files.length > 8 ? ` and ${files.length - 8} more files` : ''}.`, ...new Set(apis.flatMap((api) => api.warnings))],
  };
}
