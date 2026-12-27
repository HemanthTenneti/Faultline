import { formEntries } from '../../schema/wire.ts';
import type { CaseGenerator } from '../context.ts';

const LARGE = 2 * 1024 * 1024;

export const malformedBody: CaseGenerator = {
  id: 'malformed-body',
  title: 'Broken request bodies',
  *generate({ baseline, endpoint }) {
    const { body, ...withoutBody } = baseline;
    if (!body || !endpoint.body || body.kind === 'raw') return;
    const text = body.kind === 'json' ? JSON.stringify(body.value) : new URLSearchParams(formEntries(body.value)).toString();
    if (body.kind === 'json') {
      const cut = text.slice(0, -1);
      yield { name: 'body: broken JSON', request: { ...baseline, body: { kind: 'raw', text: /^[[{"]/.test(text) ? cut : '{', mediaType: body.mediaType } }, expect: 'reject' };
    }
    yield { name: 'body: sent as text/plain', request: { ...baseline, body: { kind: 'raw', text, mediaType: 'text/plain' } }, expect: 'reject' };
    yield { name: 'body: missing', request: withoutBody };
    if (body.kind === 'json') yield { name: 'body: padded to 2 MB', request: { ...baseline, body: { kind: 'raw', text, mediaType: body.mediaType, padTo: LARGE } }, expect: 'no-crash' };
  },
};
