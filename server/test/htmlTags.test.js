const test = require('node:test');
const assert = require('node:assert');
const { findFirstTags } = require('../services/htmlTags');

test('retient la première balise correspondante et décode les attributs', () => {
    const html = '<head><meta property="og:image" content="/a.png?x=1&amp;y=2"></head><img data-src="/b.png"><img src="/c.png">';
    const found = findFirstTags(html, {
        og: (n, a) => n === 'meta' && a.property === 'og:image',
        image: (n) => n === 'img'
    });
    assert.equal(found.og.content, '/a.png?x=1&y=2');
    assert.equal(found.image['data-src'], '/b.png');
});

test('supporte un document très imbriqué', () => {
    const html = '<div>'.repeat(100000) + '<img src="/d.png">';
    assert.equal(findFirstTags(html, { image: (n) => n === 'img' }).image.src, '/d.png');
});
