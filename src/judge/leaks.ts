export interface Leak {
  type: 'stack' | 'database' | 'path';
  evidence: string;
}

// Repeats have limits, or a long answer would take minutes to search.
const STACK = [
  /\bat (?:async )?[\w.<>$[\] ]{0,200}\(?(?:file:\/\/|node:|\/|[A-Z]:\\)[^()\n"]{0,500}:\d+:\d+\)?/, // Node
  /Traceback \(most recent call last\)/,
  /File "[^"\n]+", line \d+/,
  /\bat [\w.$<>]+\([\w$]+\.(?:java|kt|scala|groovy):\d+\)/,
  /Exception in thread "/,
  /\bat [\w.<>`[\],]{1,300}\([^)\n]{0,500}\) in [^\n]{1,500}:line \d+/, // .NET
  /(?:Fatal error|Parse error|Warning|Notice)(?:<\/b>)?: [^\n]{1,500} in (?:<b>)?[^\s<]{1,300}\.php/,
  /Stack trace:\s*#0/,
  /goroutine \d+ \[\w+/,
  /(?<![\w/.-])[\w/.-]{1,300}\.rb:\d+:in [`']/,
];
const DATABASE = [
  /syntax error at or near/i,
  /violates (?:unique|foreign key|not-null|check) constraint/i,
  /invalid input syntax for/i,
  /\bPG::\w+/,
  /error in your SQL syntax/i,
  /\bER_[A-Z]{3}[A-Z_]*\b/,
  /\bSQLITE_[A-Z]+\b/,
  /near "[^"\n]*": syntax error/i,
  /unrecognized token: "/i,
  /unterminated quoted string/i,
  /Unclosed quotation mark after/i,
  /Incorrect syntax near/i,
  /\bORA-\d{5}\b/,
  /\bSQLSTATE\[/,
  /E11000 duplicate key/,
  /\bMongo(?:Server|Network|BulkWrite)?Error\b/,
  /Cast to ObjectId failed/,
];
const PATH = [
  // A file with an extension, so that web addresses such as /app/settings do not count.
  /(?<![\w.:/-])\/(?:home|Users|var\/www|usr\/src\/app|app|srv|opt)\/(?:[\w.@-]+\/)*[\w.@-]+\.(?:js|cjs|mjs|ts|py|rb|php|java|jar|go|cs|dll|json|ya?ml|conf|cfg|ini|env|log|sql|db|sqlite)\b/,
  /\b[A-Z]:\\{1,2}(?:[\w .-]+\\{1,2})+[\w.-]+/,
];

/** Finds internal details in a response body. Text that was in the request itself does not count. */
export function findLeaks(body: string, requestText: string): Leak[] {
  // JSON writes line breaks as "\n", which would hide the shape of a stack trace.
  const text = body.replace(/\\n/g, '\n');
  const search = (type: Leak['type'], patterns: RegExp[]): Leak[] => {
    for (const pattern of patterns) {
      const match = pattern.exec(text);
      if (match && !requestText.includes(match[0])) return [{ type, evidence: match[0].trim().slice(0, 300) }];
    }
    return [];
  };
  const leaks = [...search('stack', STACK), ...search('database', DATABASE)];
  // A stack trace is full of paths; reporting both would say the same thing twice.
  return leaks.length ? leaks : search('path', PATH);
}
