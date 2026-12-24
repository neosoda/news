const { Parser } = require('htmlparser2');

// Lecture en flux des balises ouvrantes : aucun arbre DOM n'est construit,
// donc un document très imbriqué ne coûte ni récursion ni temps quadratique.
function findFirstTags(html, matchers) {
    const found = {};
    const parser = new Parser({
        onopentag(name, attribs) {
            for (const [key, matches] of Object.entries(matchers)) {
                if (!found[key] && matches(name, attribs)) found[key] = attribs;
            }
        }
    });
    parser.end(String(html));
    return found;
}

module.exports = { findFirstTags };
