import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeWithModelFallback, evidenceOnlyDraft, fetchWebsiteEvidence } from '../server/websiteAnalysis.ts';

const validate = async (url: string) => ({ valid: true, urlObj: new URL(url) });
const identity = (text: string) => text;
const startUrl = 'https://example.com/';
const html = (body: BodyInit) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

test('bounded site reading follows and validates each redirect', async () => {
  const checked: string[] = [];
  const seen: string[] = [];
  const result = await fetchWebsiteEvidence(startUrl, async (url) => {
    checked.push(url);
    return validate(url);
  }, identity, async (input, init) => {
    assert.equal(init?.redirect, 'manual');
    seen.push(String(input));
    if (seen.length === 1) return new Response(null, { status: 301, headers: { location: '/services' } });
    if (seen.length === 2) return new Response(null, { status: 307, headers: { location: '/about' } });
    return html('Published business services and company profile text.');
  });
  assert.deepEqual(checked, [startUrl, 'https://example.com/services', 'https://example.com/about']);
  assert.deepEqual(seen, checked);
  assert.equal(result.success, true);
});

test('does not fetch a redirect rejected by validation', async () => {
  const seen: string[] = [];
  const result = await fetchWebsiteEvidence(startUrl, async (url) => {
    if (url === startUrl) return validate(url);
    return { valid: false, error: 'Destination rejected.' };
  }, identity, async (input) => {
    seen.push(String(input));
    return new Response(null, { status: 302, headers: { location: 'https://rejected.example/' } });
  });
  assert.deepEqual(seen, [startUrl]);
  assert.deepEqual(result, { success: false, error: 'Destination rejected.' });
});

test('deadline covers site body after headers have arrived', async () => {
  let stopped = false;
  const body = new ReadableStream({ cancel() { stopped = true; } });
  const result = await fetchWebsiteEvidence(startUrl, validate, identity, async () => html(body), 20);
  assert.equal(result.success, false);
  assert.match(!result.success ? result.error : '', /too long/);
  assert.equal(stopped, true);
});

test('deadline ends slow URL validation before initiating HTTP', async () => {
  const result = await fetchWebsiteEvidence(startUrl, () => new Promise(() => {}), identity, async () => {
    assert.fail('Fetch must not run before validation finishes.');
  }, 20);
  assert.equal(result.success, false);
});

test('stops reading after 500,000 bytes', async () => {
  const result = await fetchWebsiteEvidence(startUrl, validate, identity, async () => html('a'.repeat(720_000)));
  assert.equal(result.success && result.text.length, 500_000);
});

test('timed-out primary yields to backup model while both have abort signals', async () => {
  const calls: string[] = [];
  let aborted = false;
  const result = await analyzeWithModelFallback(async (model, signal) => {
    calls.push(model);
    if (calls.length === 1) {
      signal.addEventListener('abort', () => { aborted = true; });
      return new Promise(() => {});
    }
    return 'backup response';
  }, [15, 30]);
  assert.equal(aborted, true);
  assert.equal(calls.length, 2);
  assert.equal(result, 'backup response');
});

test('a second-ended AI attempt terminates and excerpt has no invented facts', async () => {
  await assert.rejects(
    analyzeWithModelFallback(() => new Promise(() => {}), [10, 10]),
    /Backup AI model timed out/,
  );
  const draft = evidenceOnlyDraft('Public facts only.', 'https://example.com/', 4);
  assert.equal(draft.organizationAndOffering, 'Public facts only.');
  assert.equal(draft.audience, '');
  assert.equal(draft.geography, undefined);
  assert.equal(draft.isActive, false);
  assert.equal(draft.version, 4);
});
