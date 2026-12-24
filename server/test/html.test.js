const test = require('node:test');
const assert = require('node:assert');
const { firstElementAttributes } = require('../services/html');

const img = html => firstElementAttributes(html, tag => tag === 'img');

test('returns the first image in document order, with decoded attributes', () => {
    assert.strictEqual(img('<div><p><img data-src="a.png?x=1&amp;y=2"></p></div><img src="b">')['data-src'], 'a.png?x=1&y=2');
    assert.strictEqual(img('<!-- <img src="c"> --><p>none</p>'), null);
});

test('does not overflow on a deeply nested page', () => {
    assert.strictEqual(img('<div>'.repeat(5000) + '<img src="deep">').src, 'deep');
});
