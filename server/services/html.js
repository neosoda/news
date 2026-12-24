const { parse } = require('parse5');

/**
 * Attributes of the first element (document order) matching `match`.
 * parse5 alone is enough for the two lookups we need; the walk is iterative so that
 * a deeply nested third-party page cannot overflow the stack.
 */
function firstElementAttributes(html, match) {
    const stack = [parse(html)];
    while (stack.length) {
        const node = stack.pop();
        if (node.tagName) {
            const attrs = Object.fromEntries(node.attrs.map(a => [a.name, a.value]));
            if (match(node.tagName, attrs)) return attrs;
        }
        const children = node.content?.childNodes || node.childNodes || [];
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    return null;
}

module.exports = { firstElementAttributes };
