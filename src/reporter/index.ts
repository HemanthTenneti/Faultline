import type { ScanResult } from '../types.ts';
import { toHtml } from './html.ts';
import { toJson } from './json.ts';
import { toMarkdown } from './markdown.ts';

export interface Reports {
  markdown: string;
  html: string;
  json: string;
}

export const buildReports = (result: ScanResult): Reports => ({ markdown: toMarkdown(result), html: toHtml(result), json: toJson(result) });
