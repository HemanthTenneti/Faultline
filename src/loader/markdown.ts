import { marked } from 'marked';
import type { ApiModel } from '../types.ts';
import { extractFromHtml } from './html.ts';

/** Reads a Markdown file, such as the README of a project, the way a reader sees it. */
export function extractFromMarkdown(text: string, location: string): ApiModel {
  const [, settings = '', body] = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(text) ?? [undefined, '', text];
  // "name\n: Text" is a definition list, which many docs use for parameters but which is not standard Markdown.
  const lists = (body ?? text).replace(/\{\{[<%]\s*([\w ]+?)\s*\/?[>%]\}\}/g, '($1)').replace(/^([\w.$[\]-]{1,60})[ \t]*\r?\n:[ \t]+(.+)$/gm, '- `$1`: $2');
  const api = extractFromHtml(marked.parse(lists, { async: false, gfm: true }), location);
  const title = /^title:\s*["']?(.+?)["']?\s*$/m.exec(settings)?.[1];
  return { ...api, title: api.title === 'Untitled API' && title ? title : api.title, source: { ...api.source, foundBy: 'reading the Markdown text' } };
}
