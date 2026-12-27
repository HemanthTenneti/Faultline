import { PATTERNS_TITLE, patternCount, patterns } from './patterns.ts';
import type { CaseResult, Finding, ScanResult } from '../types.ts';
import { MARK, PALETTES } from './brand.ts';
import { byWeight, comparedWith, comparisonLines, count, duration, endpointLine, failing, labelOf, MEANINGS, NOTICE, skipped, testDataLines, tested, unclear, verdict, when } from './common.ts';
import { BLOCK, blocks, HEIGHT, tracePoints } from './trace.ts';

const MAX_CHARS = 1500;
const MAX_LINES = 40;
/** Columns in a code block. The font has a fixed width, so lines can be wrapped here. */
const COLUMNS = 106;
/** Longer words may break anywhere. */
const LONG_WORD = 18;

/** Invisible and direction-changing characters are named, because they would hide or reorder text. */
const visible = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/[^\P{C}\n]/gu, (c) => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`);
/** Only these reach LaTeX as they are. Every other character becomes its number, so none can act as a command. */
const char = (c: string): string => (/[A-Za-z0-9 .,:;()/@!?*+=[\]|]/.test(c) ? c : `\\U{${c.codePointAt(0)!.toString(16).toUpperCase()}}`);

/** Any text, safe to put into a paragraph. */
export const latex = (text: string): string =>
  visible(text)
    .split(/(\s+)/)
    .map((word) => (/^\s+$/.test(word) ? ' ' : breakable([...word])))
    .join('');
function breakable(word: string[]): string {
  let since = 0;
  return word.map((c, i) => {
    since++;
    if (i === word.length - 1 || (since < LONG_WORD && !/[/._&?=-]/.test(c))) return char(c);
    since = 0;
    return `${char(c)}\\B `;
  }).join('');
}
const shorten = (text: string): string => (text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}…` : text);
const t = (text: string): string => latex(shorten(text));

/** A request or response, line by line. */
export function block(text: string): string {
  const cut = visible(text.slice(0, MAX_CHARS)).split('\n');
  const rows = cut.slice(0, MAX_LINES).flatMap((line) => {
    const wrapped = [''];
    let used = 0;
    for (const c of line) {
      // A character that the font lacks is printed as its name, which is longer.
      const width = c.codePointAt(0)! > 0x17f ? 9 : 1;
      if (used + width > COLUMNS) {
        wrapped.push('');
        used = 0;
      }
      wrapped[wrapped.length - 1] += c === ' ' ? '\\ ' : char(c);
      used += width;
    }
    return wrapped;
  });
  const shown = cut.slice(0, MAX_LINES).join('\n').length;
  const left = Math.max(0, text.length - (cut.length > MAX_LINES ? shown : MAX_CHARS));
  return [...rows.map((row) => `\\Row{${row}}`), ...(left ? [`\\More{${count(left, 'more character')}}`] : [])].join('\n');
}

type Tone = 'high' | 'medium' | 'low' | 'review';
const toneOf = (finding: Finding): Tone => (finding.status === 'needs-review' ? 'review' : finding.severity);
const n = (value: number): string => value.toFixed(2).replace(/\.?0+$/, '');

/** The subset of SVG path data that Faultline draws with, as pgf commands. */
function path(d: string, sx: number, sy: number): string {
  let [x, y, startX, startY] = [0, 0, 0, 0];
  const at = () => `{\\pgfpoint{${n(x * sx)}pt}{${n(-y * sy)}pt}}`;
  let out = '';
  for (const [, command, args] of d.matchAll(/([MhHvVlLz])([^MhHvVlLz]*)/g)) {
    const [a = 0, b = 0] = (args!.match(/-?[\d.]+/g) ?? []).map(Number);
    if (command === 'z') {
      out += '\\pgfpathclose';
      [x, y] = [startX, startY];
      continue;
    }
    if (command === 'M') [x, y, startX, startY] = [a, b, a, b];
    if (command === 'h') x += a;
    if (command === 'H') x = a;
    if (command === 'v') y += a;
    if (command === 'V') y = a;
    if (command === 'l') [x, y] = [x + a, y + b];
    if (command === 'L') [x, y] = [a, b];
    out += `\\pgfpath${command === 'M' ? 'move' : 'line'}to${at()}`;
  }
  return out;
}
const fill = (color: string, d: string, sx: number, sy = sx): string => (d ? `\\pgfsetfillcolor{${color}}${path(d, sx, sy)}\\pgfusepath{fill}` : '');
const LAYER_WIDTH = 315;
const TALLEST = 5.4;

function layer(cases: Pick<CaseResult, 'findings' | 'outcome'>[], bed: number, longest: number): string {
  const { solid, gaps, drops } = blocks(tracePoints(cases));
  const sx = Math.min(TALLEST, LAYER_WIDTH / longest) / BLOCK;
  const sy = TALLEST / BLOCK;
  // The empty rectangle gives every layer the same height.
  return `\\begin{pgfpicture}\\pgfpathrectangle{\\pgfpointorigin}{\\pgfpoint{1pt}{-${n(HEIGHT * sy)}pt}}\\pgfusepath{discard}${fill(`bed${bed}`, solid, sx, sy)}${fill('line', gaps, sx, sy)}${drops.map(({ tone, d }) => fill(tone, d, sx, sy)).join('')}\\end{pgfpicture}`;
}

const requestOf = ({ request }: CaseResult): string => [`${request.method} ${request.url}`, ...Object.entries(request.headers).map(([name, value]) => `${name}: ${value}`), ...(request.body === undefined ? [] : ['', request.body])].join('\n');
const responseOf = ({ response, error }: CaseResult): string => (response ? `${response.status} after ${response.durationMs} ms\n\n${response.body || '(empty body)'}${response.truncated ? '\n… (shortened)' : ''}` : `No response: ${error ?? 'unknown reason'}`);

function caseLatex(testCase: CaseResult): string {
  const [first, ...rest] = [...testCase.findings].sort(byWeight) as [Finding, ...Finding[]];
  const seen = (f: Finding) => `Expected: ${t(f.expected.replace(/\.$/, ''))}.${f.evidence ? ` Seen: ${t(f.evidence)}` : ''}`;
  return `\\Case{${toneOf(first)}}{${labelOf(first)}}{${t(testCase.name)}}
${t(first.explanation)}\\par
${seen(first)}\\par
${rest.map((f) => `{\\bfseries\\color{${toneOf(f)}}${labelOf(f)}.} ${t(f.explanation)} ${seen(f)}\\par\n`).join('')}\\Code{Request}
${block(requestOf(testCase))}
\\Code{Response}
${block(responseOf(testCase))}
\\Code{To repeat it}
${block(testCase.curl)}
\\EndCase`;
}

const list = (title: string, items: string[]): string => (items.length ? `\\Section{${title}}\n${items.map((item) => `\\Item ${item}\\par`).join('\n')}\n` : '');
/** Bookmarks and the title of the file allow few commands, so they keep only simple characters. */
const simple = (text: string): string => text.slice(0, 90).replace(/[^\w /.,:(){}-]/g, '?').replace(/[{}_]/g, '\\$&');

const colors = (names: (keyof typeof PALETTES.light)[], prefix = '', from = PALETTES.light) => names.map((name) => `\\definecolor{${prefix}${name}}{HTML}{${from[name].slice(1).toUpperCase()}}`).join('\n');
const PREAMBLE = String.raw`\documentclass[10pt]{article}
\usepackage[a4paper,margin=20mm,top=20mm,bottom=22mm,footskip=10mm]{geometry}
\usepackage{fontspec}
\usepackage{xcolor}
\usepackage{pgf}
\usepackage[hidelinks,bookmarksnumbered=false]{hyperref}
\defaultfontfeatures[\rmfamily,\sffamily]{}
\IfFontExistsTF{texgyreheros-regular.otf}
  {\setmainfont{texgyreheros}[Extension=.otf,UprightFont=*-regular,BoldFont=*-bold,ItalicFont=*-italic,BoldItalicFont=*-bolditalic]}
  {\setmainfont{lmsans10}[Extension=.otf,UprightFont=*-regular,BoldFont=*-bold,ItalicFont=*-oblique,BoldItalicFont=*-boldoblique]}
\newfontfamily\codefont{lmmono10}[Extension=.otf,UprightFont=*-regular,BoldFont=lmmonolt10-bold]
${colors(['surface', 'ink', 'quiet', 'line', 'bed1', 'bed2', 'bed3', 'seam', 'high', 'medium', 'low', 'review'])}
${colors(['ground', 'ink', 'quiet', 'bed1', 'bed3', 'seam', 'high', 'medium', 'low', 'review'], 'deep', PALETTES.deep)}
\color{ink}
\raggedright
\setlength{\parindent}{0pt}
\setlength{\parskip}{3pt}
\hbadness=10000 \hfuzz=\maxdimen \vbadness=10000 \vfuzz=\maxdimen
\hyphenpenalty=10000
% A character by its number, or its name if the font lacks it.
\newcommand\U[1]{\iffontchar\font"#1 \char"#1\relax\else[U+#1]\fi}
\newcommand\B{\penalty0\hskip0pt\relax}
\newcommand\need[1]{\par\ifdim\pagegoal<\maxdimen\ifdim\dimexpr\pagegoal-\pagetotal\relax<#1\relax\newpage\fi\fi}
\newcommand\Section[1]{\need{70pt}\vskip18pt{\fontsize{15}{18}\selectfont\bfseries #1\par}\nobreak\vskip4pt}
\newcommand\Endpoint[1]{\need{130pt}\vskip22pt{\color{line}\hrule height1.2pt}\nobreak\vskip9pt{\codefont\bfseries\fontsize{12.5}{15.5}\selectfont #1\par}\nobreak\vskip2pt}
\newcommand\Case[3]{\need{110pt}\vskip13pt{\color{#1}\vrule width6pt height6.6pt depth-.6pt}\hskip6pt{\bfseries\color{#1}#2}\hskip6pt{\bfseries #3}\par\nobreak}
\newcommand\EndCase{\vskip4pt}
\newcommand\Code[1]{\need{62pt}\vskip7pt{\fontsize{8.5}{10}\selectfont\bfseries #1\par}\nobreak\vskip3pt}
\newcommand\Shade[1]{{\parskip0pt\hbox to\hsize{\rlap{\color{surface}\vrule width\hsize height8.2pt depth3.2pt}\hskip7pt\fontsize{8.2}{11}\selectfont #1\hfil}\penalty50\nointerlineskip}}
\newcommand\Row[1]{\Shade{\codefont #1}}
\newcommand\More[1]{\Shade{\color{quiet}#1 in the web report}}
\newcommand\Item{\hangindent11pt\hangafter1\textbullet\hskip6pt}
\newcommand\Layer[2]{\need{12pt}\hbox to\hsize{\hbox to150pt{\codefont\fontsize{8}{9}\selectfont #1\hss}\hskip14pt\lower5pt\hbox{#2}\hss}\vskip3pt}
\newcommand\Count[3]{\hbox{\vtop{\hbox{\fontsize{25}{25}\selectfont\bfseries\color{#1}#2}\vskip4pt\hbox{\fontsize{9}{11}\selectfont #3}}\hskip22pt}}
\makeatletter
\def\ps@plain{\let\@oddhead\@empty\def\@oddfoot{\fontsize{8}{10}\selectfont\color{quiet}\Foot\hfil\thepage}}
\makeatother
\pagestyle{plain}
`;

/** Names in the picture get one line, so long ones lose their middle. */
const middle = (text: string, max = 34): string => ([...text].length > max ? `${text.slice(0, max / 2)}…${text.slice(1 - max / 2)}` : text);

/** The report as a LaTeX document. It is shorter than the web report: long texts are cut, and response headers are left out. */
export function toLatex(result: ScanResult): string {
  const { summary, api } = result;
  const endpoints = tested(result);
  const longest = Math.max(1, ...endpoints.map((each) => each.cases.length));
  const counts: [string, number, string][] = [['High', summary.high, 'deephigh'], ['Medium', summary.medium, 'deepmedium'], ['Low', summary.low, 'deeplow'], ['Needs review', summary.needsReview, 'deepreview'], ['Inconclusive', summary.inconclusive, 'deepquiet'], ['Cases run', summary.casesRun, 'deepquiet']];
  const alerts = [...(result.stoppedEarly ? [`${result.stoppedEarly} These results are partial.`] : []), ...(result.credentialsRefused ? ['The supplied credentials were refused by every endpoint that needs them. Check that they are still valid.'] : [])];
  return `${PREAMBLE}\\hypersetup{pdftitle={Faultline report: ${simple(api.title)}}}
\\newcommand\\Foot{Faultline report for ${latex(middle(api.title, 70))}}
\\begin{document}
\\newsavebox\\Head
\\begin{lrbox}{\\Head}\\begin{minipage}[t]{\\textwidth}\\raggedright\\parskip3pt\\color{deepink}
\\hbox{\\begin{pgfpicture}${MARK.map(({ d, fill: color }) => fill(`deep${color}`, d, 0.8)).join('')}\\end{pgfpicture}\\hskip8pt\\raise7pt\\hbox{\\fontsize{14}{14}\\selectfont\\bfseries Faultline}}
\\vskip26pt
{\\fontsize{25}{28}\\selectfont\\bfseries ${t(verdict(result))}\\par}
\\vskip8pt
${latex(middle(api.title, 200))}, tested at ${latex(middle(result.baseUrl, 200))} on ${t(when(result.startedAt))}, in ${duration(result.durationMs)}. Docs: ${latex(middle(api.source.location, 200))}.\\par
\\vskip16pt
\\hbox{${counts.map(([label, value, color]) => `\\Count{${value ? color : 'deepquiet'}}{${value.toLocaleString('en-US')}}{${label}}`).join('')}}
\\end{minipage}\\end{lrbox}
\\newlength\\HeadHeight
\\setlength\\HeadHeight{\\dimexpr\\ht\\Head+\\dp\\Head+20mm+\\topskip+18pt\\relax}
\\vbox to0pt{\\kern-20mm\\kern-\\topskip\\hbox to0pt{\\kern-20mm\\begin{pgfpicture}\\pgfsetfillcolor{deepground}\\pgfpathmoveto{\\pgfpoint{0pt}{0pt}}\\pgfpathlineto{\\pgfpoint{\\paperwidth}{0pt}}\\pgfpathlineto{\\pgfpoint{\\paperwidth}{-\\HeadHeight}}\\pgfpathlineto{\\pgfpoint{.46\\paperwidth}{-\\HeadHeight}}\\pgfpathlineto{\\pgfpoint{.46\\paperwidth-9pt}{-\\HeadHeight-24pt}}\\pgfpathlineto{\\pgfpoint{0pt}{-\\HeadHeight-24pt}}\\pgfpathclose\\pgfusepath{fill}\\end{pgfpicture}\\hss}\\vss}
\\nointerlineskip\\usebox\\Head\\par\\vskip50pt
${alerts.map((text) => `{\\color{high}\\bfseries ${t(text)}\\par}\\vskip4pt\n`).join('')}${NOTICE} Long texts are cut here and response headers are left out: the web report has them in full.\\par
${result.comparison ? list(t(comparedWith(result.comparison)), comparisonLines(result).map(t)) : ''}
${list(PATTERNS_TITLE, patterns(result).map((p) => `{\\bfseries ${labelOf(p)}.} ${t(p.text)}: ${patternCount(p)}`))}
${endpoints.length ? `\\Section{Cross-section of your API}
{\\color{quiet}Each layer is an endpoint and each block is one request. A block drops where the API failed, and further is worse. Hollow blocks need a person to check them.\\par}\\vskip8pt
${endpoints.map((each, i) => `\\Layer{\\hyperlink{e${i}}{${latex(middle(each.endpoint.id)).replaceAll('\\B ', '')}}}{${layer(each.cases, (i % 3) + 1, longest)}}`).join('\n')}` : ''}
${endpoints
  .map((each, i) => {
    const notes = unclear(each);
    return `\\Endpoint{\\leavevmode\\raise12pt\\hbox{\\hypertarget{e${i}}{}}\\pdfbookmark[1]{${simple(each.endpoint.id)}}{b${i}}${t(each.endpoint.id)}}
${each.endpoint.summary ? `${t(each.endpoint.summary)}\\par\n` : ''}{\\color{quiet}${t(endpointLine(each))}\\par}
${each.note ? `{\\bfseries ${t(each.note)}\\par}\n` : ''}${failing(each).map(caseLatex).join('\n')}
${notes.length ? `\\Code{Inconclusive cases}\n${notes.map(([note, times]) => `\\Item ${count(times, 'case')}: ${t(note)}\\par`).join('\n')}` : ''}`;
  })
  .join('\n')}
${list('Skipped endpoints', skipped(result).map((s) => `${t(s.endpoint.id)}: ${t(s.note ?? '')}`))}
${list('Test data', testDataLines(result).map(t))}
${list('Not tested', result.notTested.map(t))}
${list('Notes about the docs', api.warnings.map(t))}
${list('How to read this report', MEANINGS.map(([label, meaning]) => `{\\bfseries ${label}.} ${meaning}`))}
\\end{document}
`;
}
