import type { ApiModel, DocsInput } from '../types.ts';
import { findSpec } from './discover.ts';
import { extractFromHtml } from './html.ts';
import { parseSpec, toModel } from './openapi.ts';
import { DocsFetcher, isUrl, LoaderError, readLocalFile, SAVE_PAGE, type SourceText } from './source.ts';

export { LoaderError } from './source.ts';

/** Reads documentation in any supported form. Tries the most reliable reading first. */
export async function loadApi(input: DocsInput): Promise<ApiModel> {
  const fetcher = new DocsFetcher();
  try {
    return await load(input, fetcher);
  } finally {
    await fetcher.close();
  }
}

async function load(input: DocsInput, fetcher: DocsFetcher): Promise<ApiModel> {
  const source = await read(input, fetcher);
  const document = parseSpec(source.text);
  if (document) return toModel(document, source, 'given directly', fetcher);

  if (!/<(!doctype|html|body|div|h1|p|script|title)\b/i.test(source.text)) {
    if (/"_postman_id"|schema\.getpostman\.com/.test(source.text)) {
      throw new LoaderError('This is a Postman collection, which Faultline cannot read yet.', 'Export the API as OpenAPI from Postman and use that file.');
    }
    throw new LoaderError('This is not an OpenAPI or Swagger spec, and not a web page.', 'Faultline reads OpenAPI 3.x and Swagger 2.0 in JSON or YAML, and documentation pages in HTML.');
  }

  const found = await findSpec(source, fetcher);
  if (found) return toModel(found.document, found.source, found.foundBy, fetcher);

  const extracted = extractFromHtml(source.text, source.location);
  if (extracted.endpoints.length) return extracted;
  throw new LoaderError(
    'No endpoints were found on this page. It may build its content with JavaScript, which Faultline does not run.',
    `Look for a link to an openapi.json or swagger.json file in the documentation and use that address. ${SAVE_PAGE}`,
  );
}

function read(input: DocsInput, fetcher: DocsFetcher): Promise<SourceText> {
  if (typeof input !== 'string') return Promise.resolve({ text: input.text, location: input.name, isRemote: true, contentType: '' });
  return isUrl(input) ? fetcher.fetch(input) : readLocalFile(input);
}
