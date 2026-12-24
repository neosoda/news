'use strict';

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 60000;

function createLLMClient({ baseUrl, apiKey, model, fetchImpl = globalThis.fetch } = {}) {
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    const selectedModel = typeof model === 'string' ? model.trim() : '';
    if (!baseUrl || !key || !selectedModel) {
        throw new Error('LLM configuration incomplete: set LLM_BASE_URL, LLM_API_KEY and LLM_MODEL');
    }

    let endpoint;
    try {
        const url = new URL(baseUrl.trim());
        const path = url.pathname.replace(/\/+$/, '');
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
            url.search || url.hash || !path.endsWith('/v1')) {
            throw new Error('Invalid base URL');
        }
        url.pathname = path + '/chat/completions';
        endpoint = url.toString();
    } catch {
        throw new Error('LLM_BASE_URL must be an HTTP(S) API base URL ending in /v1');
    }

    return async function generateResponse(prompt, options = {}) {
        if (typeof prompt !== 'string' || !prompt.trim()) {
            throw new Error('generateResponse requires a non-empty prompt string');
        }
        const messages = [];
        if (options.systemPrompt) messages.push({ role: 'system', content: options.systemPrompt });
        messages.push({ role: 'user', content: prompt.trim() });

        const requestedTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const timeoutMs = Number.isFinite(requestedTimeout)
            ? Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.floor(requestedTimeout)))
            : DEFAULT_TIMEOUT_MS;
        const signal = AbortSignal.timeout(timeoutMs);
        let response;
        try {
            response = await fetchImpl(endpoint, {
                method: 'POST',
                headers: {
                    Authorization: 'Bearer ' + key,
                    'Content-Type': 'application/json',
                    Accept: 'application/json'
                },
                body: JSON.stringify({
                    model: selectedModel,
                    messages,
                    temperature: options.temperature ?? 0.2,
                    max_tokens: options.maxTokens ?? 700,
                    stream: false
                }),
                redirect: 'error',
                signal
            });
        } catch {
            throw new Error(signal.aborted ? 'LLM request timed out' : 'LLM connection failed');
        }
        if (!response.ok) {
            const error = new Error('LLM gateway returned HTTP ' + response.status);
            error.status = response.status;
            throw error;
        }

        let payload;
        try {
            payload = await response.json();
        } catch {
            throw new Error(signal.aborted ? 'LLM request timed out' : 'LLM gateway returned invalid JSON');
        }
        if (payload?.error) throw new Error('LLM gateway returned an error payload');
        const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
        const content = choice?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
            throw new Error('LLM gateway returned an empty or invalid completion');
        }
        const result = content.trim();
        // Some providers put billing errors inside an otherwise successful completion.
        if (/^(?:This model uses the paid balance only\b|This request needs about [^\n]*paid balance\b|Insufficient (?:credits?|balance|quota)\b|(?:Payment required|Rate limit exceeded|Quota exceeded|API quota exceeded)\b)/i.test(result)) {
            throw new Error('LLM upstream returned a quota or billing error in completion content');
        }
        if (choice.finish_reason === 'content_filter') {
            throw new Error('LLM completion was filtered');
        }
        return result;
    };
}

async function generateResponse(prompt, options = {}) {
    return createLLMClient({
        baseUrl: process.env.LLM_BASE_URL,
        apiKey: process.env.LLM_API_KEY,
        model: process.env.LLM_MODEL
    })(prompt, options);
}

module.exports = { createLLMClient, generateResponse };
