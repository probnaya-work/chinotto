import type { Fragment, Encounter } from './recordApi';

const CONTEXT_FIELD_LIMIT = 8000;

// Invitations grant access to a contact relationship. Never include a code in a model request.
export function withoutInvitations(value: string) {
  return value.replace(/(?:https?:\/\/(?:www\.)?getchinotto\.app\/invite(?:[/?#]\S*)?|chinotto:\/\/invite\S*|chinotto-contact:\S+)/gi,
    '[private invitation removed]');
}
export function webSource(value: string) {
  const text = value.trim();
  if (!/^https?:\/\/\S+$/i.test(text)) return null;
  if (withoutInvitations(text) !== text) return null;
  try {
    const parsed = new URL(text);
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return text.split(/[?#]/, 1)[0];
  }
  catch { return null; }
}

function contextField(value: string) {
  const text = withoutInvitations(value.trim()).replace(/https?:\/\/[^\s]+/gi, url =>
    webSource(url) ?? '[private link removed]');
  if (text.length <= CONTEXT_FIELD_LIMIT) return { text, shortened: false };
  return { text: `${text.slice(0, CONTEXT_FIELD_LIMIT).replace(/[\uD800-\uDBFF]$/u, '')}\n[…]`, shortened: true };
}


export function thoughtContext(f: Fragment, encounter?: Encounter, includeSource = false) {
  const raw = f.body.trim();
  const source = webSource(encounter?.urlRaw || raw);
  const words = raw === encounter?.urlRaw || /^https?:\/\/\S+$/i.test(raw) ? null : contextField(raw);
  const quote = contextField(encounter?.selectedText ?? '');
  const label = f.captureOrigin === 'ai-reply' ? 'Saved AI reply' : f.captureMethod === 'shared' ? 'Saved text' : 'My thought';
  return {
    source,
    shortened: quote.shortened || !!words?.shortened,
    context: [quote.text && 'Saved quotation:\n' + quote.text, words?.text && label + ':\n' + words.text,
      includeSource && source && 'Source link:\n' + source].filter(Boolean).join('\n\n'),
  };
}

export function thoughtCredit(f: Fragment) {
  if (f.captureOrigin === 'ai-reply') return 'AI reply';
  if (f.captureMethod === 'shared' && f.captureOrigin?.startsWith('contact:')) {
    return 'from ' + f.captureOrigin.slice(8);
  }
  return null;
}
