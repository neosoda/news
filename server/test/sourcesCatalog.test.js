const path = require('path');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.SQLITE_URL = `file:${path.join(os.tmpdir(), 'newsai-sources-catalog-test.db').replace(/\\/g, '/')}`;
process.env.ADMIN_TOKEN = 'admin-route-test-token-with-at-least-32-characters';

const express = require('express');
const routes = require('../routes');
const prisma = require('../db');

test('internal sources-catalog enforces fail-closed Bearer auth and applies feedUrlCatalog rewrites', async (t) => {
    const app = express();
    app.use(express.json());
    app.use('/api', routes);
    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    const originalFindMany = prisma.source.findMany;
    t.after(async () => {
        prisma.source.findMany = originalFindMany;
        delete process.env.SOURCES_CATALOG_TOKEN;
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await prisma.$disconnect();
    });

    const origin = `http://127.0.0.1:${server.address().port}`;

    // 1. Fail-closed 503 when SOURCES_CATALOG_TOKEN is unset
    delete process.env.SOURCES_CATALOG_TOKEN;
    const unconfigured = await fetch(`${origin}/api/internal/sources-catalog`);
    assert.equal(unconfigured.status, 503);

    // 2. 401 when missing Bearer token, 403 when wrong token (including ADMIN_TOKEN)
    process.env.SOURCES_CATALOG_TOKEN = 'readonly-catalog-sync-token-32-chars-minimum';
    const missing = await fetch(`${origin}/api/internal/sources-catalog`);
    assert.equal(missing.status, 401);

    const wrong = await fetch(`${origin}/api/internal/sources-catalog`, {
        headers: { Authorization: `Bearer ${process.env.ADMIN_TOKEN}` }
    });
    assert.equal(wrong.status, 403);

    // 3. 200 with valid Bearer token, canonical URL rewrite & unsupported flag
    prisma.source.findMany = async () => [
        {
            id: 1,
            name: 'CERT-FR Alertes',
            url: 'https://www.cert.ssi.gouv.fr/feed/alertes/',
            category: 'Cybersécurité',
            isActive: true,
            consecutiveFailures: 0,
            lastFetched: new Date('2026-12-27T09:00:00.000Z'),
            lastError: null
        },
        {
            id: 2,
            name: 'ANSSI Unsupported',
            url: 'https://cyber.gouv.fr/rss.xml',
            category: 'Cybersécurité',
            isActive: false,
            consecutiveFailures: 3,
            lastFetched: null,
            lastError: 'no_rss_endpoint_published'
        }
    ];

    const ok = await fetch(`${origin}/api/internal/sources-catalog`, {
        headers: { Authorization: `Bearer ${process.env.SOURCES_CATALOG_TOKEN}` }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const body = await ok.json();
    assert.equal(body.total, 2);
    assert.equal(body.sources[0].canonicalUrl, 'https://cert.ssi.gouv.fr/alerte/feed/');
    assert.equal(body.sources[0].unsupportedReason, null);
    assert.equal(body.sources[1].unsupportedReason, 'no_rss_endpoint_published');
});
