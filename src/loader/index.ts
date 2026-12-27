import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ApiModel, DocsInput } from '../types.ts';
import { findSpec } from './discover.ts';
import { extractFromHtml } from './html.ts';
import { readBrunoJson, readHar, readInsomnia, readPostman } from './collections.ts';
import { readApiDoc, specInComments } from './code-comments.ts';
import { convertDiscovery } from './discovery.ts';
import { loadFolder } from './folder.ts';
import { extractFromMarkdown } from './markdown.ts';
import { parseSpec, parseText, toModel } from './openapi.ts';
import { readRaml } from './raml.ts';
import { modelFromRequests, type Examples } from './requests.ts';
import { DocsFetcher, isUrl, LoaderError, readLocalFile, SAVE_PAGE, type SourceText } from './source.ts';
import { readBlueprint } from './blueprint.ts';
import { readSphinx } from './sphinx.ts';
import { readBru, readCurlFile, readHttpFile, readHurl } from './text-requests.ts';

export { LoaderError } from './source.ts';

/** Reads documentation in any supported form. Tries the most reliable reading first. */
export async function loadApi(input: DocsInput): Promise<ApiModel> {
  const fetcher = new DocsFetcher();
  try {
    return await load(input, fetcher);
  } catch (error) {
    if (error instanceof LoaderError) throw error;
    throw new LoaderError(`The docs have a mistake that Faultline could not read past: ${(error as Error).message}`, 'Check them with a validator for their format.');
  } finally {
    await fetcher.close();
  }
}

async function load(input: DocsInput, fetcher: DocsFetcher): Promise<ApiModel> {
  if (typeof input !== 'string' || isUrl(input) || !(await isFolder(input))) return loadSource(await read(input, fetcher), fetcher);
  return loadFolder(resolve(input), {
    load: (source) => loadSource(source, fetcher),
    requests: (text) => { const found = readExamples(text); return found && 'requests' in found ? found : undefined; },
    fromRequests: modelFromRequests,
    fromComments: (document, source) => toModel(document, source, 'the @openapi comments in the code', fetcher),
  });
}

const isFolder = async (path: string): Promise<boolean> => (await stat(path).catch(() => undefined))?.isDirectory() ?? false;

async function loadSource(source: SourceText, fetcher: DocsFetcher): Promise<ApiModel> {
  const document = parseSpec(source.text);
  if (document) return toModel(document, source, 'given directly', fetcher);
  const raml = await readRaml(source, fetcher);
  if (raml) return toModel(raml.document, source, 'given directly', fetcher, raml);
  const discovery = /"discovery#restDescription"/.test(source.text) ? convertDiscovery(parseText(source.text)) : undefined;
  if (discovery) return toModel(discovery, source, 'given directly', fetcher, { version: 'Google Discovery' });

  const inComments = specInComments(source.text);
  if (inComments) return toModel(inComments, source, 'the @openapi comments in the code', fetcher);
  const written = readBlueprint(source.text, source.location) ?? readSphinx(source.text, source.location) ?? readApiDoc(source.text, source.location);
  if (written?.endpoints.length) return written;

  const examples = readExamples(source.text);
  if (examples && 'spec' in examples) {
    const inside = parseSpec(examples.spec);
    if (inside) return toModel(inside, source, 'the design document in an Insomnia export', fetcher);
    throw new LoaderError('This Insomnia design document does not hold a complete OpenAPI spec.');
  }
  if (examples) {
    const api = modelFromRequests(examples, source.location);
    if (api.endpoints.length) return api;
    throw new LoaderError(`There are no requests Faultline can test in this file. It was understood by ${examples.foundBy}.`, api.warnings.join(' '));
  }

  const isPage = /<(!doctype|html|body|div|h1|p|script|title)\b/i.test(source.text);
  const isMarkdown = /\.(?:md|mdx|markdown)$/i.test(source.location.replace(/[?#].*$/, ''));
  if (isMarkdown || !/^\s*</.test(source.text)) {
    const markdown = extractFromMarkdown(source.text, source.location);
    if (markdown.endpoints.length) return markdown;
    if (isMarkdown) throw new LoaderError('No endpoints were found in this Markdown file.', 'Faultline looks for lines such as GET /users/{id}, curl commands and tables of parameters.');
  }
  if (!isPage) throw unknownFormat(source.text);

  const found = await findSpec(source, fetcher);
  if (found) return toModel(found.document, found.source, found.foundBy, fetcher);

  const extracted = extractFromHtml(source.text, source.location);
  if (extracted.endpoints.length) return extracted;
  throw new LoaderError(
    'No endpoints were found on this page. It may build its content with JavaScript, which Faultline does not run.',
    `Look for a link to an openapi.json or swagger.json file in the documentation and use that address. ${SAVE_PAGE}`,
  );
}

/** Files that hold example requests: collections, recordings and request files. */
function readExamples(text: string): Examples | { spec: string } | undefined {
  if (/^\s*[{[]/.test(text) || /^type:\s*["']?(?:collection|spec)\.insomnia\.rest/m.test(text)) {
    const file = parseText(text);
    if (typeof file !== 'object' || file === null) return undefined;
    const known = file as Record<string, any>;
    if (Array.isArray(known.requests) && Array.isArray(known.order)) throw new LoaderError('This is a version 1 Postman collection, which Faultline cannot read.', 'Export it from Postman again as "Collection v2.1".');
    return readPostman(known) ?? readInsomnia(known) ?? readHar(known) ?? readBrunoJson(known);
  }
  return /^\s*</.test(text) ? undefined : (readHurl(text) ?? readBru(text) ?? readHttpFile(text) ?? readCurlFile(text));
}

const OTHER_KINDS: [RegExp, string][] = [
  [/^\s*asyncapi["']?\s*:|"asyncapi"\s*:/m, 'This is an AsyncAPI document. It describes messages, and Faultline tests REST endpoints.'],
  [/<(?:\w+:)?definitions\b[^>]*wsdl/i, 'This is a WSDL file. It describes a SOAP service, and Faultline tests REST endpoints.'],
  [/^\s*syntax\s*=\s*["']proto[23]["']/m, 'This is a Protocol Buffers file. It describes a gRPC service, and Faultline tests REST endpoints.'],
  [/^\s*(?:type|extend type)\s+(?:Query|Mutation)\b|^\s*schema\s*\{|"__schema"\s*:/m, 'This is a GraphQL schema, and Faultline tests REST endpoints.'],
];

function unknownFormat(text: string): LoaderError {
  const other = OTHER_KINDS.find(([pattern]) => pattern.test(text))?.[1];
  if (other) return new LoaderError(other, 'If the service also has REST endpoints, use their OpenAPI file.');
  return new LoaderError('Faultline does not know this kind of file.', 'It reads specs (OpenAPI, Swagger, RAML, Google Discovery), collections (Postman, Insomnia, Bruno), browser recordings (HAR), .http, Hurl and curl files, web pages, and written docs (Markdown, API Blueprint, Sphinx, apiDoc).');
}

function read(input: DocsInput, fetcher: DocsFetcher): Promise<SourceText> {
  if (typeof input !== 'string') return Promise.resolve({ text: input.text, location: input.name, isRemote: true, contentType: '' });
  return isUrl(input) ? fetcher.fetch(input) : readLocalFile(input);
}
