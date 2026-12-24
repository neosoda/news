'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLLMClient } = require('../services/llm');

const config = {
    baseUrl: 'http://gateway.test:20128/v1/',
    apiKey: 'test-key-not-a-secret',
    model: 'NEWS-FREE'
};
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status });
const completion = (content, finish_reason = 'stop') => ({
    choices: [{ message: { content }, finish_reason }]
});

test('sends one non-streaming OpenAI-compatible request with exact configured model', async () => {
    let calls = 0;
    const generate = createLLMClient({
        ...config,
        fetchImpl: async (url, request) => {
            calls++;
            assert.equal(url, 'http://gateway.test:20128/v1/chat/completions');
            assert.equal(request.method, 'POST');
            assert.equal(request.headers.Authorization, 'Bearer ' + config.apiKey);
            assert.equal(request.redirect, 'error');
            assert.ok(request.signal instanceof AbortSignal);
            assert.deepEqual(JSON.parse(request.body), {
                model: 'NEWS-FREE',
                messages: [{ role: 'system', content: 'Synthèse française' }, { role: 'user', content: 'Article' }],
                temperature: 0,
                max_tokens: 700,
                stream: false
            });
            return json(completion('  Une synthèse en français.  '));
        }
    });
    assert.equal(await generate(' Article ', { systemPrompt: 'Synthèse française', temperature: 0 }), 'Une synthèse en français.');
    assert.equal(calls, 1);
});

test('rejects missing configuration, malformed base URLs and credential-bearing URLs', () => {
    for (const patch of [{ apiKey: '' }, { model: '' }, { baseUrl: '' }, { baseUrl: 'https://gateway.test' },
        { baseUrl: 'https://gateway.test/v1/chat/completions' }, { baseUrl: 'ftp://gateway.test/v1' },
        { baseUrl: 'http://user:pass@gateway.test/v1' }, { baseUrl: 'http://gateway.test/v1?key=x' }]) {
        assert.throws(() => createLLMClient({ ...config, ...patch }), /LLM/);
    }
});

test('rejects HTTP errors without leaking upstream payloads and does not retry', async () => {
    for (const status of [401, 402, 404, 429, 500, 529]) {
        let calls = 0;
        const generate = createLLMClient({ ...config, fetchImpl: async () => {
            calls++;
            return json({ error: 'private upstream detail' }, status);
        } });
        await assert.rejects(generate('test'), error => error.status === status && !error.message.includes('private'));
        assert.equal(calls, 1);
    }
});

test('rejects invalid JSON, missing choices, null content, error payloads and false success billing messages', async () => {
    const cases = [
        [new Response('<html>proxy</html>'), /invalid JSON/],
        [json({ error: { message: 'secret' }, choices: completion('OK').choices }), /error payload/],
        [json({ choices: null }), /invalid completion/],
        [json({ choices: [] }), /invalid completion/],
        [json(completion(null)), /invalid completion/],
        [json(completion('  ')), /invalid completion/],
        [json(completion('This model uses the paid balance only. This request needs about $0.0002 available.')), /quota or billing/],
        [json(completion('Insufficient credits.')), /quota or billing/],
        [json(completion('OK', 'content_filter')), /filtered/]
    ];
    for (const [response, expected] of cases) {
        const generate = createLLMClient({ ...config, fetchImpl: async () => response });
        await assert.rejects(generate('test'), expected);
    }
});

test('allows factual news mentioning quota and billing', async () => {
    const generate = createLLMClient({ ...config, fetchImpl: async () => json(completion('Le fournisseur modifie ses quotas et ses tarifs.')) });
    assert.match(await generate('test'), /quotas/);
});

test('handles connection errors and timeouts with safe messages', async () => {
    const failed = createLLMClient({ ...config, fetchImpl: async () => { throw new Error('private upstream detail'); } });
    await assert.rejects(failed('test'), /^Error: LLM connection failed$/);
    const slow = createLLMClient({ ...config, fetchImpl: async (_, { signal }) => {
        await new Promise(resolve => setTimeout(resolve, 20));
        signal.throwIfAborted();
        return json(completion('OK'));
    } });
    await assert.rejects(slow('test', { timeoutMs: 1 }), /timed out/);
});

test('rejects blank prompt without any network call', async () => {
    const generate = createLLMClient({ ...config, fetchImpl: async () => assert.fail('Unexpected request') });
    await assert.rejects(generate(' '), /non-empty prompt/);
});
