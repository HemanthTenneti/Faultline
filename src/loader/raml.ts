import { dirname, isAbsolute, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { looseJson } from './examples.ts';
import { isUrl, LoaderError, readLocalFile, type DocsFetcher, type SourceText } from './source.ts';

type Json = Record<string, any>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

class Include {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
}

const parse = (text: string): unknown => parseYaml(text, { logLevel: 'silent', customTags: [{ tag: '!include', resolve: (path: string) => new Include(path.trim()) }] });

const MAX_FILES = 500;
/** Counted each time a file is included, as files can include others many times over. */
const MAX_SIZE = 50 * 1024 * 1024;

/** Reads a document and everything it includes. */
class Reader {
  readonly warnings: string[] = [];
  readonly #fetcher: DocsFetcher;
  readonly #mayReadFiles: boolean;
  readonly #read = new Map<string, Promise<SourceText>>();
  #size = 0;

  constructor(source: SourceText, fetcher: DocsFetcher) {
    this.#fetcher = fetcher;
    // A document from the web or the browser interface may not open files on this computer.
    this.#mayReadFiles = !source.isRemote;
  }

  async fill(node: unknown, from: string, open: string[] = [from], depth = 0): Promise<unknown> {
    // YAML can make a part contain itself.
    if (depth > 200) throw new LoaderError('This RAML document is nested too deeply.');
    if (node instanceof Include) return this.include(node.path, from, open);
    if (Array.isArray(node)) return Promise.all(node.map((item) => this.fill(item, from, open, depth + 1)));
    if (!isObject(node)) return node;
    return Object.fromEntries(await Promise.all(Object.entries(node).map(async ([key, value]) => [key, await this.fill(value, from, open, depth + 1)] as const)));
  }

  async include(path: string, from: string, open: string[] = [from]): Promise<unknown> {
    try {
      const target = isUrl(path) ? path : isUrl(from) ? new URL(path, from).href : isAbsolute(path) ? path : resolve(dirname(from), path);
      if (open.includes(target)) throw new LoaderError('It includes itself.');
      if (!isUrl(target) && !this.#mayReadFiles) throw new LoaderError('It is a file of its own. Give Faultline the folder on the command line instead.');
      let reading = this.#read.get(target);
      if (!reading) {
        if (this.#read.size >= MAX_FILES) throw new LoaderError(`The document includes more than ${MAX_FILES} files.`);
        reading = isUrl(target) ? this.#fetcher.fetch(target) : readLocalFile(target);
        this.#read.set(target, reading);
      }
      const { text } = await reading;
      if ((this.#size += text.length) > MAX_SIZE) throw new LoaderError('The document becomes too large with everything it includes.');
      // Schemas and examples stay as text, because RAML gives text in JSON its own meaning.
      if (!/^#%RAML/.test(text) && !/\.(?:raml|ya?ml)(?:[?#]|$)/i.test(target)) return text;
      return await this.fill(parse(text), target, [...open, target]);
    } catch (error) {
      if (error instanceof LoaderError && /nested/.test(error.message)) throw error;
      this.warnings.push(`Could not read the included file ${path}: ${(error as Error).message}`);
      return undefined;
    }
  }
}

const PRIMITIVES: Json = {
  any: {},
  object: { type: 'object' },
  array: { type: 'array' },
  string: { type: 'string' },
  number: { type: 'number' },
  integer: { type: 'integer' },
  boolean: { type: 'boolean' },
  nil: { type: 'null' },
  null: { type: 'null' },
  date: { type: 'string' },
  'date-only': { type: 'string', format: 'date' },
  'time-only': { type: 'string' },
  'datetime-only': { type: 'string' },
  datetime: { type: 'string', format: 'date-time' },
  file: { type: 'string', format: 'binary' },
};
const FACETS = ['minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'multipleOf', 'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties', 'enum', 'default'];

/** Both a map and the list of maps that RAML 0.8 uses. */
const toMap = (value: unknown): Json => (Array.isArray(value) ? Object.assign({}, ...value.filter(isObject)) : isObject(value) ? value : {});
const toList = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);
const pointer = (name: string): string => name.replaceAll('~', '~0').replaceAll('/', '~1');

const single = (word: string) => word.replace(/ies$/, 'y').replace(/(ss|sh|ch|x)es$/, '$1').replace(/([^s])s$/, '$1');
const plural = (word: string) => (/s$/.test(word) ? word : word.replace(/([^aeiou])y$/, '$1ie') + 's');
const camel = (word: string) => word.replace(/[-_\s]+(\w)/g, (_, letter: string) => letter.toUpperCase());
const upperFirst = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const lowerFirst = (word: string) => word.charAt(0).toLowerCase() + word.slice(1);
const split = (word: string, by: string) => word.replace(/([a-z\d])([A-Z])/g, `$1${by}$2`);
const FUNCTIONS: Record<string, (word: string) => string> = {
  singularize: single,
  pluralize: plural,
  uppercase: (word) => word.toUpperCase(),
  lowercase: (word) => word.toLowerCase(),
  lowercamelcase: (word) => lowerFirst(camel(word)),
  uppercamelcase: (word) => upperFirst(camel(word)),
  lowerunderscorecase: (word) => split(word, '_').toLowerCase(),
  upperunderscorecase: (word) => split(word, '_').toUpperCase(),
  lowerhyphencase: (word) => split(word, '-').toLowerCase(),
  upperhyphencase: (word) => split(word, '-').toUpperCase(),
};

/** Fills in `<<name>>` and `<<name | !singularize>>`. */
function substitute(node: unknown, values: Json): unknown {
  if (typeof node === 'string') {
    const only = /^<<\s*([\w-]+)\s*>>$/.exec(node)?.[1];
    if (only && Object.hasOwn(values, only)) return values[only];
    return node.replace(/<<\s*([\w-]+)((?:\s*\|\s*![\w]+)*)\s*>>/g, (slot, name: string, pipes: string) => {
      if (!Object.hasOwn(values, name)) return slot;
      return [...pipes.matchAll(/!(\w+)/g)].reduce((word, [, pipe]) => FUNCTIONS[pipe!]?.(word) ?? word, String(values[name]));
    });
  }
  if (Array.isArray(node)) return node.map((item) => substitute(item, values));
  if (!isObject(node)) return node;
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [String(substitute(key, values)), substitute(value, values)]));
}

/** Adds what `into` does not say itself. */
function inherit(into: unknown, from: unknown): unknown {
  if (into === undefined || into === null) return from;
  if (!isObject(into) || !isObject(from)) return into;
  const result: Json = { ...into };
  for (const [key, value] of Object.entries(from)) result[key] = Object.hasOwn(into, key) ? inherit(into[key], value) : value;
  return result;
}

const METHOD = /^(get|head|post|put|patch|delete|options)(\??)$/;

class Converter {
  readonly schemas: Json = {};
  readonly warnings: string[];
  readonly #root: Json;
  readonly #isOld: boolean;
  readonly #types: Json;
  readonly #traits: Json;
  readonly #resourceTypes: Json;
  readonly #paths: Json = {};

  constructor(root: Json, isOld: boolean, warnings: string[]) {
    this.#root = root;
    this.#isOld = isOld;
    this.warnings = warnings;
    this.#types = { ...toMap(root.schemas), ...toMap(root.types) };
    this.#traits = toMap(root.traits);
    this.#resourceTypes = toMap(root.resourceTypes);
    for (const [library, content] of Object.entries(toMap(root.uses))) {
      if (!isObject(content)) continue;
      const add = (into: Json, from: unknown) => { for (const [name, value] of Object.entries(toMap(from))) into[`${library}.${name}`] = value; };
      add(this.#types, content.schemas);
      add(this.#types, content.types);
      add(this.#traits, content.traits);
      add(this.#resourceTypes, content.resourceTypes);
    }
    for (const [name, type] of Object.entries(this.#types)) this.schemas[name] = this.#schema(type, name);
  }

  /** Inside a library, its own names are used without its prefix. */
  #find(map: Json, name: string): string | undefined {
    return Object.hasOwn(map, name) ? name : Object.keys(map).find((key) => key.endsWith(`.${name}`));
  }

  /** "Paper[]", "string | nil" and "(Paper | Label)[]". */
  #expression(text: string): Json {
    let words = text.trim();
    let depth = 0;
    const parts: string[] = [''];
    for (const char of words) {
      if (char === '(') depth++;
      if (char === ')') depth--;
      if (char === '|' && depth === 0) parts.push('');
      else parts[parts.length - 1] += char;
    }
    if (parts.length > 1) return { anyOf: parts.map((part) => this.#expression(part)) };
    if (words.endsWith('[]')) return { type: 'array', items: this.#expression(words.slice(0, -2)) };
    if (words.endsWith('?')) return { anyOf: [this.#expression(words.slice(0, -1)), { type: 'null' }] };
    if (words.startsWith('(') && words.endsWith(')')) return this.#expression(words.slice(1, -1));
    if (Object.hasOwn(PRIMITIVES, words) && !Object.hasOwn(this.#types, words)) return { ...PRIMITIVES[words] };
    const known = this.#find(this.#types, words);
    if (known !== undefined) return { $ref: `#/components/schemas/${pointer(known)}` };
    if (words) this.warnings.push(`The type "${words.slice(0, 60)}" is not defined; treated as any value.`);
    return {};
  }

  /** A JSON Schema, written as text. Its own references start from its place in the new document. */
  #jsonSchema(text: string): Json {
    const schema = looseJson(text);
    if (!isObject(schema)) {
      this.warnings.push('A JSON Schema could not be read; treated as any value.');
      return {};
    }
    const name = `schema${Object.keys(this.schemas).length + 1}`;
    const fix = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(fix);
      if (!isObject(node)) return node;
      const result: Json = {};
      for (const [key, value] of Object.entries(node)) {
        if (key === '$schema' || (key === 'id' && typeof value === 'string') || key === '$id' || (key === 'required' && typeof value === 'boolean')) continue;
        if (key === '$ref' && typeof value === 'string') {
          const own = this.#find(this.#types, value);
          result.$ref = value.startsWith('#') ? `#/components/schemas/${name}${value.slice(1).replace(/\/$/, '')}` : own === undefined ? value : `#/components/schemas/${pointer(own)}`;
        } else result[key] = fix(value);
      }
      // The third draft marks required fields one by one.
      const marked = isObject(node.properties) ? Object.entries(node.properties).filter(([, field]) => isObject(field) && field.required === true).map(([field]) => field) : [];
      if (marked.length && !Array.isArray(result.required)) result.required = marked;
      return result;
    };
    this.schemas[name] = {};
    const fixed = fix(schema) as Json;
    if (JSON.stringify(fixed).includes(`#/components/schemas/${name}`)) {
      this.schemas[name] = fixed;
      return { $ref: `#/components/schemas/${name}` };
    }
    delete this.schemas[name];
    return fixed;
  }

  #schema(type: unknown, ownName = ''): Json {
    if (type === null || type === undefined) return { type: 'string' };
    if (typeof type === 'string') {
      if (/^\s*\{/.test(type)) return this.#jsonSchema(type);
      // XML Schemas say nothing that Faultline can use.
      return /^\s*</.test(type) || type === ownName ? {} : this.#expression(type);
    }
    if (Array.isArray(type)) return type.length === 1 ? this.#schema(type[0], ownName) : { allOf: type.map((part) => this.#schema(part, ownName)) };
    if (!isObject(type)) return {};

    const own: Json = {};
    for (const facet of FACETS) if (type[facet] !== undefined) own[facet] = type[facet];
    if (type.properties) {
      own.type = 'object';
      own.properties = {};
      const required: string[] = [];
      for (const [key, field] of Object.entries(toMap(type.properties))) {
        if (/^\/.*\/$/.test(key)) continue; // A pattern for the names of other fields.
        const said = isObject(field) ? field.required : undefined;
        const name = said === undefined ? key.replace(/\?$/, '') : key;
        own.properties[name] = this.#schema(field);
        if (said ?? !key.endsWith('?')) required.push(name);
      }
      if (required.length) own.required = required;
    }
    if (type.additionalProperties === false) own.additionalProperties = false;
    if (type.items !== undefined) Object.assign(own, { type: 'array', items: this.#schema(type.items) });

    const given = type.type ?? type.schema;
    const base = given === undefined ? (own.type ? {} : { type: Array.isArray(type.enum) && !type.enum.every((value: unknown) => typeof value === 'string') ? typeof type.enum[0] : 'string' }) : this.#schema(given, ownName);
    if (!Object.keys(own).length) return base;
    return base.$ref || base.allOf || base.anyOf ? { allOf: [base, own] } : { ...base, ...own };
  }

  #example(holder: Json): { example?: unknown } {
    let example = holder.example ?? (Array.isArray(holder.examples) ? holder.examples[0] : Object.values(toMap(holder.examples))[0]);
    if (isObject(example) && Object.hasOwn(example, 'value')) example = example.value;
    if (typeof example === 'string' && /^\s*[{[]/.test(example)) example = looseJson(example) ?? example;
    return example === undefined || example === null ? {} : { example };
  }

  #params(place: 'path' | 'query' | 'header', map: unknown): Json[] {
    return Object.entries(toMap(map)).map(([key, raw]) => {
      const field = Array.isArray(raw) ? raw[0] : raw;
      const said = isObject(field) ? field.required : undefined;
      const { default: _, ...schema } = this.#schema(field);
      return {
        name: said === undefined ? key.replace(/\?$/, '') : key,
        in: place,
        required: place === 'path' || (said ?? (this.#isOld ? false : !key.endsWith('?'))),
        schema: isObject(field) && field.repeat === true ? { type: 'array', items: schema } : schema,
        ...(isObject(field) ? this.#example(field) : {}),
      };
    });
  }

  #content(body: unknown): Json | undefined {
    if (body === undefined || body === null) return undefined;
    const isByType = isObject(body) && Object.keys(body).some((key) => /^[\w.+*-]+\/[\w.+*-]+$/.test(key));
    const main = String(toList(this.#root.mediaType)[0] ?? 'application/json');
    const content: Json = {};
    for (const [mediaType, raw] of Object.entries(isByType ? (body as Json) : { [main]: body })) {
      const form = isObject(raw) ? raw.formParameters : undefined;
      const fields = this.#params('query', form);
      const schema = form ? { type: 'object', properties: Object.fromEntries(fields.map((field) => [field.name, field.schema])), required: fields.filter((field) => field.required).map((field) => field.name) } : raw === null ? {} : isObject(raw) && !['type', 'schema', 'properties', 'items', 'enum'].some((key) => key in raw) ? {} : this.#schema(raw);
      content[mediaType] = { schema, ...(isObject(raw) ? this.#example(raw) : {}) };
    }
    return content;
  }

  #applied(use: unknown, from: Json, context: Json): Json | undefined {
    const [name, values] = isObject(use) ? (Object.entries(use)[0] ?? ['']) : [String(use)];
    const known = this.#find(from, String(name));
    if (known === undefined) return undefined;
    return substitute(from[known], { ...context, ...(isObject(values) ? values : {}) }) as Json;
  }

  #operation(raw: unknown, traits: unknown[], context: Json): Json {
    let method = isObject(raw) ? raw : {};
    for (let i = 0; i < 10; i++) {
      const uses = [...toList(method.is), ...(i === 0 ? traits : [])];
      if (!uses.length) break;
      const { is: _, ...rest } = method;
      method = rest;
      for (const use of uses) {
        const { usage: _usage, displayName: _name, ...trait } = this.#applied(use, this.#traits, context) ?? {};
        method = inherit(method, trait) as Json;
      }
    }
    return method;
  }

  /** The login schemes, and headers that a scheme of its own kind describes. */
  readonly schemes = (): Json => {
    const all: Json = { ...toMap(this.#root.securitySchemes) };
    for (const [library, content] of Object.entries(toMap(this.#root.uses))) for (const [name, value] of Object.entries(toMap(isObject(content) ? content.securitySchemes : {}))) all[`${library}.${name}`] = value;
    return Object.fromEntries(Object.entries(all).filter((entry): entry is [string, Json] => isObject(entry[1])).map(([name, scheme]) => {
      const kind = String(scheme.type ?? '');
      const header = Object.keys(toMap(scheme.describedBy?.headers))[0];
      const query = Object.keys(toMap(scheme.describedBy?.queryParameters))[0];
      if (/^oauth 2/i.test(kind)) return [name, { type: 'oauth2', flows: {} }];
      if (/^basic/i.test(kind)) return [name, { type: 'http', scheme: 'basic' }];
      if (/^digest/i.test(kind)) return [name, { type: 'http', scheme: 'digest' }];
      if (header && !/^authorization\??$/i.test(header)) return [name, { type: 'apiKey', in: 'header', name: header.replace(/\?$/, '') }];
      if (!header && query) return [name, { type: 'apiKey', in: 'query', name: query.replace(/\?$/, '') }];
      return [name, { type: 'http', scheme: header ? 'bearer' : 'custom' }];
    }));
  };

  #visit(resource: Json, path: string, above: Json[], secured: unknown, level = 0): void {
    if (level > 40) return;
    const context: Json = { resourcePath: path, resourcePathName: path.split('/').filter((part) => part && !part.includes('{')).at(-1) ?? '' };
    let node = resource;
    for (let i = 0; i < 10 && node.type !== undefined; i++) {
      const { type, ...rest } = node;
      const { usage: _, ...from } = this.#applied(type, this.#resourceTypes, context) ?? {};
      const base: Json = {};
      for (const [key, value] of Object.entries(from)) {
        const optional = METHOD.exec(key)?.[2] === '?';
        if (!optional) base[key] = value;
        else if (Object.hasOwn(rest, key.slice(0, -1))) base[key.slice(0, -1)] = value;
      }
      const next = inherit(rest, base) as Json;
      // Traits from both places apply.
      if (rest.is && base.is) next.is = [...toList(rest.is), ...toList(base.is)];
      for (const key of Object.keys(rest)) if (METHOD.test(key) && isObject(rest[key]) && isObject(base[key]) && rest[key].is && base[key].is) next[key].is = [...toList(rest[key].is), ...toList(base[key].is)];
      node = next;
    }
    const described = [...above, ...this.#params('path', node.uriParameters)];
    // A part of the address that nobody describes is text.
    const others = [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name!).filter((name) => !described.some((param) => param.name === name));
    const params = [...described, ...others.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } }))];
    const login = node.securedBy ?? secured;

    for (const [key, raw] of Object.entries(node)) {
      if (key.startsWith('/')) {
        if (isObject(raw) || raw === null) this.#visit(raw ?? {}, `${path}${key}`.replace(/\/{2,}/g, '/'), params, login, level + 1);
        continue;
      }
      const name = METHOD.exec(key)?.[1];
      if (!name || METHOD.exec(key)?.[2]) continue;
      const method = this.#operation(raw, toList(node.is), { ...context, methodName: name });
      const query = isObject(method.queryString) || typeof method.queryString === 'string' ? {} : method.queryParameters;
      const content = this.#content(method.body);
      const uses = toList(method.securedBy ?? login);
      const about = String(method.displayName ?? method.description ?? '').trim().split('\n')[0]!;
      const responses = Object.entries(toMap(method.responses)).filter(([status]) => /^[1-5]\d\d$/.test(status)).map(([status, response]) => {
        const answer = this.#content(isObject(response) ? response.body : undefined);
        return [status, { description: '', ...(answer ? { content: answer } : {}) }];
      });
      (this.#paths[path] ??= {})[name] = {
        ...(about ? { summary: about.slice(0, 200) } : {}),
        parameters: [...params.filter((param) => path.includes(`{${param.name}}`)), ...this.#params('header', method.headers), ...this.#params('query', query)],
        ...(content ? { requestBody: { required: true, content } } : {}),
        ...(uses.length ? { security: uses.map((use) => (use === null || use === 'null' ? {} : { [isObject(use) ? Object.keys(use)[0]! : String(use)]: [] })) } : {}),
        responses: responses.length ? Object.fromEntries(responses) : { default: { description: '' } },
      };
    }
  }

  convert(): Json {
    const root = this.#root;
    const version = String(root.version ?? '');
    const filled = typeof root.baseUri === 'string' ? root.baseUri : isObject(root.baseUri) ? String(root.baseUri.value ?? '') : '';
    const url = filled.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const field = toMap(root.baseUriParameters)[name];
      return name === 'version' ? version : String((isObject(field) ? (field.default ?? field.enum?.[0] ?? field.example) : undefined) ?? name);
    });
    const protocol = String(toList(root.protocols)[0] ?? 'https').toLowerCase();
    this.#visit(Object.fromEntries(Object.entries(root).filter(([key]) => key.startsWith('/'))), '', [], root.securedBy);
    return {
      openapi: '3.1.0',
      info: { title: String(root.title ?? 'Untitled API'), version },
      ...(url ? { servers: [{ url: /^https?:\/\//i.test(url) ? url : `${protocol}://${url}` }] } : {}),
      paths: this.#paths,
      components: { schemas: this.schemas, securitySchemes: this.schemes() },
    };
  }
}

/** Turns a RAML document into OpenAPI, so that the rest of Faultline treats it like any other spec. */
export async function readRaml(source: SourceText, fetcher: DocsFetcher): Promise<{ document: Json; version: string; warnings: string[] } | undefined> {
  const header = /^\uFEFF?#%RAML (0\.8|1\.0)[ \t]*(\w*)/.exec(source.text);
  if (!header) return undefined;
  if (header[2]) throw new LoaderError(`This is only a part of a RAML document (${header[2]}).`, 'Use the main file, which starts with "#%RAML 1.0" and has the resources.');
  let parsed: unknown;
  try {
    parsed = parse(source.text);
  } catch (error) {
    throw new LoaderError(`This RAML file is not valid YAML: ${(error as Error).message.split('\n')[0]}`);
  }
  if (!isObject(parsed)) throw new LoaderError('This RAML file is empty.');
  const reader = new Reader(source, fetcher);
  // The names under "uses" are files, though they are not marked as such.
  if (isObject(parsed.uses)) for (const [name, path] of Object.entries(parsed.uses)) if (typeof path === 'string') parsed.uses[name] = new Include(path);
  const root = (await reader.fill(parsed, source.location)) as Json;
  return { document: new Converter(root, header[1] === '0.8', reader.warnings).convert(), version: `RAML ${header[1]}`, warnings: [...new Set(reader.warnings)] };
}
