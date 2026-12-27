import type { ScanResult } from '../types.ts';
import { byWeight, comparedWith, comparisonLines, count, duration, endpointLine, failing, labelOf, MEANINGS, NOTICE, requestText, responseText, skipped, testDataLines, tested, unclear, verdict, when } from './common.ts';
import { PATTERNS_NOTE, PATTERNS_TITLE, patternCount, patterns } from './patterns.ts';

/** Text from the API or its docs, made harmless outside a code block. */
const inline = (text: string): string => text.replace(/\s+/g, ' ').replace(/[\\`*_[\]<>|#~]/g, '\\$&');

const block = (text: string, language = ''): string => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
};

export function toMarkdown(result: ScanResult): string {
  const { summary, api } = result;
  const lines: string[] = [
    `# ${inline(api.title)}: ${verdict(result)}`,
    '',
    `Tested at ${inline(result.baseUrl)} on ${when(result.startedAt)}, in ${duration(result.durationMs)}. Docs: ${inline(api.source.location)}.`,
    '',
    ...(result.stoppedEarly ? [`**${inline(result.stoppedEarly)}** The results below are partial.`, ''] : []),
    ...(result.credentialsRefused ? ['**The supplied credentials were refused by every endpoint that needs them.** Check that they are still valid.', ''] : []),
    `> ${NOTICE}`,
    '',
    '| | |',
    '| :--- | ---: |',
    `| High | ${summary.high} |`,
    `| Medium | ${summary.medium} |`,
    `| Low | ${summary.low} |`,
    `| Needs review | ${summary.needsReview} |`,
    `| Inconclusive cases | ${summary.inconclusive} |`,
    `| Cases run | ${summary.casesRun} |`,
    `| Endpoints tested | ${summary.endpointsTested} |`,
    `| Endpoints skipped | ${summary.endpointsSkipped} |`,
    '',
  ];

  if (result.comparison) lines.push(`## ${comparedWith(result.comparison)}`, '', ...comparisonLines(result).map((line) => `- ${inline(line)}`), '');

  const repeated = patterns(result);
  if (repeated.length) lines.push(`## ${PATTERNS_TITLE}`, '', PATTERNS_NOTE, '', ...repeated.map((p) => `- **${labelOf(p)}.** ${inline(p.text)}: ${patternCount(p)}`), '');

  for (const endpoint of tested(result)) {
    lines.push(`## ${inline(endpoint.endpoint.id)}`, '', ...(endpoint.endpoint.summary ? [inline(endpoint.endpoint.summary), ''] : []), endpointLine(endpoint), '');
    if (endpoint.note) lines.push(`**${inline(endpoint.note)}**`, '');
    for (const testCase of failing(endpoint)) {
      const findings = [...testCase.findings].sort(byWeight);
      lines.push(`### ${labelOf(findings[0]!)}: ${inline(testCase.name)}`, '');
      for (const finding of findings) {
        lines.push(`- **${labelOf(finding)}.** ${inline(finding.explanation)}`, `  Expected: ${inline(finding.expected)}.`);
        if (finding.evidence) lines.push(`  Seen: ${inline(finding.evidence)}`);
      }
      lines.push('', 'Request:', '', block(requestText(testCase), 'http'), '', 'Response:', '', block(responseText(testCase)), '', 'To repeat it:', '', block(testCase.curl, 'bash'), '');
    }
    const notes = unclear(endpoint);
    if (notes.length) lines.push('Inconclusive:', '', ...notes.map(([note, n]) => `- ${count(n, 'case')}: ${inline(note)}`), '');
  }

  const section = (title: string, items: string[]) => (items.length ? [`## ${title}`, '', ...items.map((item) => `- ${item}`), ''] : []);
  lines.push(
    ...section('Skipped endpoints', skipped(result).map((e) => `${inline(e.endpoint.id)}: ${inline(e.note ?? '')}`)),
    ...section('Test data', testDataLines(result).map(inline)),
    ...section('Not tested', result.notTested.map(inline)),
    ...section('Notes about the docs', api.warnings.map(inline)),
    ...section('How to read this report', MEANINGS.map(([label, meaning]) => `**${label}.** ${meaning}`)),
  );
  return `${lines.join('\n').trimEnd()}\n`;
}
