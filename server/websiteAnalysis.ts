import type { CompanyUnderstoodSummary } from '../src/types/auth.js';

export const WEBSITE_FETCH_TIMEOUT_MS = 8_000;

export async function withDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(label);
          error.name = 'TimeoutError';
          reject(error);
          controller.abort(error);
        }, timeoutMs);
      }),
      operation(controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type ValidateUrl = (url: string) => Promise<{ valid: boolean; urlObj?: URL; error?: string }>;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const PAGE_LIMIT_BYTES = 500_000;

export async function fetchWebsiteEvidence(
  url: string,
  validateUrl: ValidateUrl,
  toText: (body: string) => string,
  fetchPage: typeof fetch = fetch,
  timeoutMs = WEBSITE_FETCH_TIMEOUT_MS,
): Promise<{ success: true; text: string } | { success: false; error: string }> {
  try {
    return await withDeadline(async (signal) => {
      let target = url;
      for (let hop = 0; hop <= 3; hop++) {
        const validation = await validateUrl(target);
        signal.throwIfAborted();
        if (!validation.valid || !validation.urlObj) {
          return { success: false, error: validation.error || 'Website address was rejected.' };
        }
        const response = await fetchPage(validation.urlObj, {
          headers: {
            'User-Agent': 'AutonomaBot/1.0 (Website Context Analyzer)',
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
          },
          signal,
          redirect: 'manual',
        });
        if (REDIRECTS.has(response.status)) {
          const location = response.headers.get('location');
          void response.body?.cancel().catch(() => {});
          if (!location || hop === 3) {
            return { success: false, error: 'Website could not be opened because of its redirects.' };
          }
          target = new URL(location, validation.urlObj).href;
          continue;
        }
        if (!response.ok || !response.body) {
          void response.body?.cancel().catch(() => {});
          return { success: false, error: `Website returned HTTP ${response.status} or no readable content.` };
        }
        if (!/^(text\/(html|plain)|application\/xhtml\+xml)(?:;|$)/i.test(response.headers.get('content-type') || '')) {
          void response.body.cancel().catch(() => {});
          return { success: false, error: 'This address did not return a webpage or plain text.' };
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let raw = '';
        let remaining = PAGE_LIMIT_BYTES;
        const abortRead = () => { void reader.cancel(signal.reason).catch(() => {}); };
        signal.addEventListener('abort', abortRead, { once: true });
        try {
          while (remaining > 0) {
            const { value, done } = await reader.read();
            signal.throwIfAborted();
            if (done || !value) break;
            const bounded = value.subarray(0, remaining);
            raw += decoder.decode(bounded, { stream: true });
            remaining -= bounded.byteLength;
          }
          const text = toText(raw + decoder.decode());
          return text.length >= 40
            ? { success: true, text }
            : { success: false, error: 'The website returned too little readable text.' };
        } finally {
          signal.removeEventListener('abort', abortRead);
          void reader.cancel().catch(() => {});
        }
      }
      return { success: false, error: 'Website redirects could not be resolved.' };
    }, timeoutMs, 'The website took too long to respond.');
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error && /^(Timeout|Abort)Error$/.test(error.name)
        ? 'The website took too long to respond.'
        : 'Could not read this public website.',
    };
  }
}

export function evidenceOnlyDraft(
  evidence: string,
  source: string,
  version: number,
): CompanyUnderstoodSummary {
  const snippet = evidence.replace(/\s+/g, ' ').trim();
  return {
    organizationAndOffering: snippet.length > 280 ? `${snippet.slice(0, 277).trimEnd()}…` : snippet,
    audience: '',
    goals: '',
    voice: '',
    cta: '',
    constraints: '',
    assumptions: ['Raw source excerpt only. AI analysis was unavailable; verify and fill in the fields before using this draft.'],
    sourceUrls: [source],
    version,
    isActive: false,
  };
}

export async function analyzeWithModelFallback<T>(
  runModel: (model: string, signal: AbortSignal) => Promise<T>,
  timeouts: readonly [number, number] = [8_000, 5_000],
): Promise<T> {
  try {
    return await withDeadline((signal) => runModel('gemini-3.8-flash', signal), timeouts[0], 'Primary AI model timed out.');
  } catch {
    return await withDeadline((signal) => runModel('gemini-2.5-flash', signal), timeouts[1], 'Backup AI model timed out.');
  }
}
