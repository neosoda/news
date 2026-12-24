const Parser = require('rss-parser');
const crypto = require('crypto');
const prisma = require('../db');
const parser = new Parser({
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
        'Accept': 'application/rss+xml, application/xml, text/xml, */*'
    }
});
const { findFirstTags } = require('./htmlTags');
const axios = require('axios');
const { translateText, categorizeArticle } = require('./ai');
const {
    computeArticleFingerprint,
    computeArticleDedupKey,
    computeContentAwareArticleDedupKey,
    computeLegacyArticleDedupKey,
    buildTitleSignature,
    buildShortTitleSignature,
    tokenizeTitleToSortedSet,
    serializeTitleTokenSet,
    jaccardTitleSimilarity,
    TITLE_DEDUP_JACCARD_THRESHOLD
} = require('./articleDedup');
const { validateOutboundHttpUrl, createPinnedLookup, normalizePublicLink } = require('./urlSafety');
const { getCanonicalFeedUrl, getUnsupportedFeedReason } = require('./feedUrlCatalog');
const {
    containsMojibake,
    repairMojibake,
    repairMojibakeDeep
} = require('./encoding');

const FEED_TIMEOUT_MS = 10000;
const FEED_MAX_BYTES = 5 * 1024 * 1024;
const FEED_MAX_ITEMS = 200;
const MAX_SAFE_REDIRECTS = 5;
const MAX_FUTURE_SKEW_MS = 6 * 60 * 60 * 1000;
const IMAGE_RECOVERY_TIMEOUT_MS = 5000;
const IMAGE_RECOVERY_MAX_BYTES = 1024 * 1024;
const ENABLE_IMAGE_RECOVERY_FETCH = process.env.ENABLE_IMAGE_RECOVERY_FETCH !== 'false';
const MAX_SOURCE_ERROR_LENGTH = 400;
const FEED_XML_CHARSET_SCAN_BYTES = 2048;

let activeUpdatePromise = null;
const feedUpdateStatus = {
    isRunning: false,
    lastStartedAt: null,
    lastCompletedAt: null,
    lastError: null,
    lastNewArticles: 0
};

function readPositiveIntFromEnv(name, fallback) {
    const rawValue = process.env[name];
    const parsed = Number.parseInt(rawValue || '', 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const SOURCE_FAILURE_COOLDOWN_MINUTES = readPositiveIntFromEnv('SOURCE_FAILURE_COOLDOWN_MINUTES', 60);
const SOURCE_DISABLE_AFTER_CONSECUTIVE_FAILURES = readPositiveIntFromEnv('SOURCE_DISABLE_AFTER_CONSECUTIVE_FAILURES', 12);
const FEED_CONCURRENCY = Math.min(readPositiveIntFromEnv('FEED_CONCURRENCY', 4), 10);

function normalizeErrorMessage(errorMessage) {
    if (typeof errorMessage !== 'string' || !errorMessage.trim()) {
        return 'unknown_error';
    }
    return errorMessage.trim().slice(0, MAX_SOURCE_ERROR_LENGTH);
}

function buildSourceFaviconUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        return null;
    }

    try {
        const parsed = new URL(rawUrl.trim());
        return `${parsed.protocol}//${parsed.hostname}/favicon.ico`;
    } catch {
        return null;
    }
}

function buildFallbackItemLink(sourceUrl, item) {
    const stableValue = [
        item?.guid || '',
        item?.title || '',
        item?.pubDate || item?.isoDate || ''
    ].join('|');
    const fingerprint = crypto.createHash('sha256').update(stableValue).digest('hex').slice(0, 20);

    try {
        const source = new URL(sourceUrl);
        source.pathname = source.pathname.replace(/\/(?:feed|rss|atom)(?:\.[a-z0-9]+)?$/i, '/') || '/';
        source.search = '';
        source.hash = `entry-${fingerprint}`;
        return source.toString();
    } catch {
        return `${sourceUrl}#entry-${fingerprint}`;
    }
}

function parseSrcSetFirstCandidate(srcSet) {
    if (typeof srcSet !== 'string' || !srcSet.trim()) {
        return null;
    }

    const firstChunk = srcSet.split(',')[0]?.trim();
    if (!firstChunk) {
        return null;
    }

    return firstChunk.split(/\s+/)[0] || null;
}

function looksLikeImageUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        return false;
    }

    const withoutQuery = rawUrl.split('#')[0].split('?')[0].toLowerCase();
    return /\.(jpg|jpeg|png|gif|webp|bmp|svg|avif|ico)$/.test(withoutQuery);
}

function normalizeImageUrl(rawUrl, baseUrl) {
    if (typeof rawUrl !== 'string') {
        return null;
    }

    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('data:')) {
        return null;
    }

    const protocolReady = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;

    try {
        const parsed = baseUrl ? new URL(protocolReady, baseUrl) : new URL(protocolReady);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        return parsed.toString();
    } catch {
        return null;
    }
}

function extractImageFromHtmlFragment(html, baseUrl) {
    if (typeof html !== 'string' || !html.trim()) {
        return null;
    }

    try {
        const { image = {} } = findFirstTags(html, { image: (name) => name === 'img' });
        const directSrc = image.src;
        const lazySrc = image['data-src'] || image['data-original'];
        const srcSetCandidate = parseSrcSetFirstCandidate(image.srcset);
        const rawImage = directSrc || lazySrc || srcSetCandidate;
        return normalizeImageUrl(rawImage, baseUrl);
    } catch {
        return null;
    }
}

function collectObjectImageCandidates(value) {
    if (!value) {
        return [];
    }

    if (typeof value === 'string') {
        return [value];
    }

    if (Array.isArray(value)) {
        return value.flatMap((entry) => collectObjectImageCandidates(entry));
    }

    if (typeof value === 'object') {
        const candidates = [];
        if (typeof value.url === 'string') {
            candidates.push(value.url);
        }
        if (typeof value.href === 'string') {
            candidates.push(value.href);
        }
        if (typeof value.src === 'string') {
            candidates.push(value.src);
        }
        return candidates;
    }

    return [];
}

function extractImageFromFeedItem(item, baseUrl) {
    if (!item || typeof item !== 'object') {
        return null;
    }

    const prioritizedCandidates = [];
    const fallbackCandidates = [];

    if (item.enclosure?.url) {
        if (item.enclosure.type?.startsWith('image') || looksLikeImageUrl(item.enclosure.url)) {
            prioritizedCandidates.push(item.enclosure.url);
        } else {
            fallbackCandidates.push(item.enclosure.url);
        }
    }

    prioritizedCandidates.push(...collectObjectImageCandidates(item['media:content']));
    prioritizedCandidates.push(...collectObjectImageCandidates(item['media:thumbnail']));
    prioritizedCandidates.push(...collectObjectImageCandidates(item.image));
    prioritizedCandidates.push(...collectObjectImageCandidates(item.thumbnail));
    prioritizedCandidates.push(...collectObjectImageCandidates(item.itunes?.image));

    for (const candidate of prioritizedCandidates) {
        const normalized = normalizeImageUrl(candidate, baseUrl);
        if (normalized) {
            return normalized;
        }
    }

    const htmlImage = extractImageFromHtmlFragment(item['content:encoded'], baseUrl)
        || extractImageFromHtmlFragment(item.content, baseUrl)
        || extractImageFromHtmlFragment(item.contentSnippet, baseUrl)
        || extractImageFromHtmlFragment(item.summary, baseUrl);
    if (htmlImage) {
        return htmlImage;
    }

    for (const candidate of fallbackCandidates) {
        const normalized = normalizeImageUrl(candidate, baseUrl);
        if (normalized) {
            return normalized;
        }
    }

    return null;
}

function isSourceInCooldown(source, now = new Date()) {
    if (!source?.cooldownUntil) {
        return false;
    }

    const cooldownUntil = new Date(source.cooldownUntil);
    if (Number.isNaN(cooldownUntil.getTime())) {
        return false;
    }

    return cooldownUntil > now;
}

async function markSourceFailure(source, reason) {
    if (!source?.id) {
        return;
    }

    const failureDate = new Date();
    const currentFailures = Number.isInteger(source.consecutiveFailures) ? source.consecutiveFailures : 0;
    const nextFailures = currentFailures + 1;
    const shouldDeactivate = nextFailures >= SOURCE_DISABLE_AFTER_CONSECUTIVE_FAILURES;
    const cooldownUntil = shouldDeactivate
        ? null
        : new Date(failureDate.getTime() + SOURCE_FAILURE_COOLDOWN_MINUTES * 60 * 1000);

    try {
        await prisma.source.update({
            where: { id: source.id },
            data: {
                consecutiveFailures: nextFailures,
                lastFailureAt: failureDate,
                lastError: normalizeErrorMessage(reason),
                cooldownUntil,
                isActive: !shouldDeactivate
            }
        });
    } catch (updateError) {
        console.error(`[RSS] Failed to persist source failure state source="${source.name}" reason="${updateError.message}"`);
        return;
    }

    if (shouldDeactivate) {
        console.error(
            `[RSS] Source disabled after consecutive failures source="${source.name}" failures=${nextFailures} reason="${normalizeErrorMessage(reason)}"`
        );
    } else {
        console.warn(
            `[RSS] Source cooldown applied source="${source.name}" failures=${nextFailures} cooldownUntil="${cooldownUntil.toISOString()}" reason="${normalizeErrorMessage(reason)}"`
        );
    }
}

async function markSourceSuccess(source) {
    if (!source?.id) {
        return;
    }

    try {
        await prisma.source.update({
            where: { id: source.id },
            data: {
                lastFetched: new Date(),
                consecutiveFailures: 0,
                lastFailureAt: null,
                lastError: null,
                cooldownUntil: null,
                isActive: true
            }
        });
    } catch (updateError) {
        console.error(`[RSS] Failed to persist source success state source="${source.name}" reason="${updateError.message}"`);
    }
}

async function applyKnownSourceCorrections() {
    const now = new Date();
    const sources = await prisma.source.findMany({
        select: {
            id: true,
            name: true,
            url: true,
            isActive: true,
            consecutiveFailures: true
        }
    });

    for (const source of sources) {
        const unsupportedReason = getUnsupportedFeedReason(source.url);
        if (unsupportedReason && source.isActive) {
            try {
                await prisma.source.update({
                    where: { id: source.id },
                    data: {
                        isActive: false,
                        consecutiveFailures: SOURCE_DISABLE_AFTER_CONSECUTIVE_FAILURES,
                        lastFailureAt: now,
                        lastError: `unsupported_feed_url:${unsupportedReason}`,
                        cooldownUntil: null
                    }
                });
                console.warn(
                    `[RSS] Source auto-disabled (unsupported URL) source="${source.name}" url="${source.url}" reason="${unsupportedReason}"`
                );
            } catch (error) {
                console.error(`[RSS] Failed to disable unsupported source source="${source.name}" reason="${error.message}"`);
            }
            continue;
        }

        const canonicalUrl = getCanonicalFeedUrl(source.url);
        if (!canonicalUrl || canonicalUrl === source.url) {
            continue;
        }

        try {
            await prisma.source.update({
                where: { id: source.id },
                data: {
                    url: canonicalUrl,
                    consecutiveFailures: 0,
                    lastFailureAt: null,
                    lastError: null,
                    cooldownUntil: null,
                    isActive: true
                }
            });
            console.info(`[RSS] Source URL auto-corrected source="${source.name}" from="${source.url}" to="${canonicalUrl}"`);
        } catch (error) {
            if (error?.code === 'P2002') {
                try {
                    await prisma.source.update({
                        where: { id: source.id },
                        data: {
                            isActive: false,
                            lastFailureAt: now,
                            lastError: 'duplicate_canonical_source_url',
                            cooldownUntil: null
                        }
                    });
                } catch (secondaryError) {
                    console.error(
                        `[RSS] Failed to handle duplicate canonical source source="${source.name}" reason="${secondaryError.message}"`
                    );
                }
                continue;
            }

            console.error(
                `[RSS] Failed to apply source URL correction source="${source.name}" from="${source.url}" to="${canonicalUrl}" reason="${error.message}"`
            );
        }
    }
}

async function backfillMissingArticleImagesFromSources() {
    let totalBackfilled = 0;

    const sources = await prisma.source.findMany({
        select: {
            id: true,
            url: true,
            image: true
        }
    });

    for (const source of sources) {
        const fallbackImage = normalizeImageUrl(source.image || buildSourceFaviconUrl(source.url), source.url);
        if (!fallbackImage) {
            continue;
        }

        if (source.image !== fallbackImage) {
            try {
                await prisma.source.update({
                    where: { id: source.id },
                    data: { image: fallbackImage }
                });
            } catch (error) {
                console.error(`[RSS] Failed to set fallback source image sourceId=${source.id} reason="${error.message}"`);
            }
        }

        const updated = await prisma.article.updateMany({
            where: {
                sourceId: source.id,
                OR: [
                    { image: null },
                    { image: '' }
                ]
            },
            data: {
                image: fallbackImage
            }
        });

        totalBackfilled += updated.count;
    }

    if (totalBackfilled > 0) {
        console.log(`[RSS] Backfilled images for ${totalBackfilled} existing articles.`);
    }
}

function getDuplicateWinnerScore(article) {
    if (!article) {
        return Number.NEGATIVE_INFINITY;
    }

    let score = 0;
    if (!containsMojibake(article.title) && !containsMojibake(article.originalTitle)) {
        score += 100;
    }
    if (article.isBookmarked) {
        score += 20;
    }
    if (article.summary) {
        score += 5;
    }
    if (article.image) {
        score += 3;
    }
    score += new Date(article.date || article.createdAt || 0).getTime() / 1_000_000_000_000;
    return score;
}

async function backfillArticleTitleSignatures({ batchSize = 200 } = {}) {
    // Calcule titleSignature + titleTokens pour les articles existants qui
    // n'en ont pas (créés avant le déploiement des champs). Idempotent :
    // ne touche que les lignes dont les champs sont NULL. Laisse le
    // cleanup périodique faire le merge ensuite.
    const BATCH = Math.max(1, Math.min(Number(batchSize) || 200, 1000));
    let cursor = 0;
    let scanned = 0;
    let updated = 0;

    while (true) {
        const rows = await prisma.article.findMany({
            where: {
                OR: [
                    { titleSignature: null },
                    { titleTokens: null }
                ]
            },
            orderBy: { id: 'asc' },
            select: { id: true, originalTitle: true },
            take: BATCH,
            skip: cursor
        });
        if (rows.length === 0) break;
        scanned += rows.length;
        cursor += rows.length;

        for (const row of rows) {
            const tokens = tokenizeTitleToSortedSet(row.originalTitle || '');
            const signature = buildShortTitleSignature(row.originalTitle || '');
            const tokensSerialized = serializeTitleTokenSet(tokens);

            const data = {};
            if (signature) {
                data.titleSignature = signature;
            } else {
                // Titre vide ou entièrement stopwords : on stocke un
                // placeholder pour ne pas re-scanner la ligne à chaque tick.
                data.titleSignature = '__empty__';
            }
            if (tokensSerialized) {
                data.titleTokens = tokensSerialized;
            } else {
                data.titleTokens = '__empty__';
            }

            try {
                await prisma.article.update({
                    where: { id: row.id },
                    data
                });
                updated++;
            } catch (error) {
                if (error?.code === 'P2002') {
                    // Collision unique sur titleSignature : on suffixe
                    // pour ne pas perdre l'info (le cleanup merge ensuite).
                    data.titleSignature = `${signature}#dup`;
                    await prisma.article.update({
                        where: { id: row.id },
                        data
                    });
                    updated++;
                    continue;
                }
                throw error;
            }
        }

        if (rows.length < BATCH) break;
    }

    if (updated > 0) {
        console.log(`[RSS] Backfilled titleSignature+titleTokens for ${updated}/${scanned} article(s).`);
    }
    return { scanned, updated };
}

async function collapseDuplicateArticlesBySourceNumericId() {
    const articles = await prisma.article.findMany({
        select: {
            id: true,
            sourceId: true,
            link: true,
            title: true,
            originalTitle: true,
            titleSignature: true,
            titleTokens: true,
            content: true,
            image: true,
            summary: true,
            isBookmarked: true,
            date: true,
            createdAt: true
        }
    });

    // On regroupe les articles par clés intra-source :
    //   - num:<id>      : flux avec ID numérique dans l'URL (ex. Bleeping Computer, The Hacker News)
    //   - title:<sig>   : flux sans ID numérique (ex. Les Numériques, Azure Blog) — clé de secours
    //   - link:<norm>   : dernier recours, quand ni l'ID ni la signature ne sont exploitables
    // Plusieurs clés peuvent matcher le même article (par ex. une republication garde
    // la même titleSignature mais change le suffixe de l'URL). On laisse chaque article
    // appartenir à UN seul groupe prioritaire pour éviter de le supprimer plusieurs fois.
    const groups = new Map();
    const membership = new Set();

    for (const article of articles) {
        if (membership.has(article.id)) {
            continue;
        }

        const numericId = extractArticleNumericIdFromLink(article.link);
        if (numericId) {
            const key = `${article.sourceId}:num:${numericId}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(article);
            membership.add(article.id);
            continue;
        }

        if (article.titleSignature && article.titleSignature !== '__empty__') {
            const key = `${article.sourceId}:title:${article.titleSignature}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(article);
            membership.add(article.id);
            continue;
        }

        // Filet de sécurité : si l'article n'a ni ID numérique ni signature
        // (legacy, pre-deploy), on tente quand même un groupement par lien normalisé
        // pour la même source. Sans cette clé, ces articles n'étaient jamais
        // dédupliqués par le cleanup périodique.
        const normalizedLink = normalizeUrl(article.link);
        if (normalizedLink) {
            const key = `${article.sourceId}:link:${normalizedLink}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(article);
            membership.add(article.id);
        }
    }

    let mergedGroups = 0;
    let removedArticles = 0;

    for (const groupedArticles of groups.values()) {
        if (groupedArticles.length < 2) {
            continue;
        }

        mergedGroups++;
        const sorted = [...groupedArticles].sort((a, b) => getDuplicateWinnerScore(b) - getDuplicateWinnerScore(a));
        const winner = { ...sorted[0] };
        const losers = sorted.slice(1);

        for (const loser of losers) {
            removedArticles += await mergeArticlesKeepingWinner(winner, loser);
        }
    }

    // 2e passe : Jaccard intra-source pour les doublons qui n'ont pas
    // matché la signature exacte (republications avec 1-2 mots ajoutés).
    // On itère tant qu'on merge : un merge peut en débloquer d'autres.
    let jaccardMerged = 0;
    let jaccardPasses = 0;
    const MAX_JACCARD_PASSES = 5;
    while (jaccardPasses < MAX_JACCARD_PASSES) {
        jaccardPasses++;
        const currentArticles = await prisma.article.findMany({
            select: {
                id: true,
                sourceId: true,
                link: true,
                title: true,
                originalTitle: true,
                titleSignature: true,
                titleTokens: true,
                content: true,
                image: true,
                summary: true,
                isBookmarked: true,
                date: true,
                createdAt: true
            }
        });

        const passMerged = await collapseTitleSimilarDuplicatesWithinSource(currentArticles);
        if (passMerged === 0) break;
        jaccardMerged += passMerged;
    }

    if (removedArticles > 0 || jaccardMerged > 0) {
        console.log(
            `[RSS] Collapsed duplicate articles. signatureGroups=${mergedGroups} signatureRemoved=${removedArticles} jaccardRemoved=${jaccardMerged}`
        );
    }

    return { signatureGroups: mergedGroups, signatureRemoved: removedArticles, jaccardRemoved: jaccardMerged };
}

// 2e passe de cleanup : pour chaque source, cherche des paires d'articles
// non encore mergés dont le titre a un Jaccard >= seuil. Fusionne en gardant
// le meilleur score. Renvoie le nombre d'articles supprimés.
async function collapseTitleSimilarDuplicatesWithinSource(articles) {
    if (!Array.isArray(articles) || articles.length === 0) return 0;

    // Grouper par source
    const bySource = new Map();
    for (const article of articles) {
        if (!bySource.has(article.sourceId)) bySource.set(article.sourceId, []);
        bySource.get(article.sourceId).push(article);
    }

    let removedTotal = 0;

    for (const sourceArticles of bySource.values()) {
        if (sourceArticles.length < 2) continue;

        // Index par token : pour chaque token, la liste des articles qui le contiennent.
        // Permet de ne comparer un article qu'à ceux qui partagent au moins 1 token.
        const tokenIndex = new Map();
        for (const article of sourceArticles) {
            const tokens = (article.titleTokens || '').trim()
                ? article.titleTokens.split(' ').filter(Boolean)
                : tokenizeTitleToSortedSet(article.originalTitle || '');
            for (const token of tokens) {
                if (!tokenIndex.has(token)) tokenIndex.set(token, new Set());
                tokenIndex.get(token).add(article.id);
            }
        }

        // Union-find pour chaîner les clusters de doublons (A~B, B~C → {A,B,C})
        const parent = new Map();
        const find = (x) => {
            let r = x;
            while (parent.get(r) !== r) {
                parent.set(r, parent.get(parent.get(r)));
                r = parent.get(r);
            }
            return r;
        };
        const union = (x, y) => {
            const rx = find(x), ry = find(y);
            if (rx !== ry) parent.set(rx, ry);
        };
        for (const article of sourceArticles) parent.set(article.id, article.id);

        const articleById = new Map(sourceArticles.map((a) => [a.id, a]));
        const seenPairs = new Set();

        for (const article of sourceArticles) {
            const articleTokens = (article.titleTokens || '').trim()
                ? article.titleTokens.split(' ').filter(Boolean)
                : tokenizeTitleToSortedSet(article.originalTitle || '');
            if (articleTokens.length === 0) continue;

            // Candidats = union des articles qui partagent au moins 1 token
            const candidateIds = new Set();
            for (const token of articleTokens) {
                const bucket = tokenIndex.get(token);
                if (bucket) for (const id of bucket) candidateIds.add(id);
            }

            for (const candidateId of candidateIds) {
                if (candidateId === article.id) continue;
                const pairKey = article.id < candidateId
                    ? `${article.id}:${candidateId}`
                    : `${candidateId}:${article.id}`;
                if (seenPairs.has(pairKey)) continue;
                seenPairs.add(pairKey);

                const candidate = articleById.get(candidateId);
                if (!candidate) continue;

                const candidateTokens = (candidate.titleTokens || '').trim()
                    ? candidate.titleTokens.split(' ').filter(Boolean)
                    : tokenizeTitleToSortedSet(candidate.originalTitle || '');

                if (candidateTokens.length === 0) continue;

                const score = jaccardTitleSimilarity(articleTokens, candidateTokens);
                if (score >= TITLE_DEDUP_JACCARD_THRESHOLD) {
                    union(article.id, candidate.id);
                }
            }
        }

        // Construire les clusters
        const clusters = new Map();
        for (const article of sourceArticles) {
            const root = find(article.id);
            if (!clusters.has(root)) clusters.set(root, []);
            clusters.get(root).push(article);
        }

        // Merger chaque cluster
        for (const cluster of clusters.values()) {
            if (cluster.length < 2) continue;
            const sorted = [...cluster].sort((a, b) => getDuplicateWinnerScore(b) - getDuplicateWinnerScore(a));
            const winner = { ...sorted[0] };
            const losers = sorted.slice(1);
            for (const loser of losers) {
                removedTotal += await mergeArticlesKeepingWinner(winner, loser);
            }
        }
    }

    return removedTotal;
}

// Fusionne deux articles en gardant winner comme survivant, en reportant
// sur lui les champs manquants du perdant. Renvoie 1 si un article a été
// supprimé, 0 sinon (idempotent).
async function mergeArticlesKeepingWinner(winner, loser) {
    const updateData = {};
    if (loser.isBookmarked && !winner.isBookmarked) {
        updateData.isBookmarked = true;
        winner.isBookmarked = true;
    }
    if (!winner.summary && loser.summary) {
        updateData.summary = loser.summary;
        winner.summary = loser.summary;
    }
    if (!winner.image && loser.image) {
        updateData.image = loser.image;
        winner.image = loser.image;
    }
    if (!winner.content && loser.content) {
        updateData.content = loser.content;
        winner.content = loser.content;
    }
    if (!winner.originalTitle && loser.originalTitle) {
        updateData.originalTitle = loser.originalTitle;
        winner.originalTitle = loser.originalTitle;
    }
    if ((!winner.titleSignature || winner.titleSignature === '__empty__') && loser.titleSignature) {
        updateData.titleSignature = loser.titleSignature;
        winner.titleSignature = loser.titleSignature;
    }
    if ((!winner.titleTokens || winner.titleTokens === '__empty__') && loser.titleTokens) {
        updateData.titleTokens = loser.titleTokens;
        winner.titleTokens = loser.titleTokens;
    }

    if (Object.keys(updateData).length > 0) {
        try {
            await prisma.article.update({
                where: { id: winner.id },
                data: updateData
            });
        } catch (error) {
            // Si le winner a été supprimé entre-temps (race condition), on abandonne.
            if (error?.code === 'P2025') return 0;
            throw error;
        }
    }

    try {
        await prisma.article.delete({
            where: { id: loser.id }
        });
        return 1;
    } catch (error) {
        if (error?.code === 'P2025') return 0; // déjà supprimé par une autre passe
        throw error;
    }
}

function getItemDate(item) {
    if (!item?.pubDate) {
        return null;
    }
    const parsed = new Date(item.pubDate);
    if (Number.isNaN(parsed.getTime())) {
        return null;
    }
    return parsed;
}

function sanitizeArticleDate(articleDate) {
    const now = Date.now();
    const parsedDate = articleDate instanceof Date ? articleDate : new Date(articleDate);

    if (Number.isNaN(parsedDate.getTime())) {
        return new Date(now);
    }

    const maxAllowedDate = now + MAX_FUTURE_SKEW_MS;
    if (parsedDate.getTime() > maxAllowedDate) {
        return new Date(now);
    }

    return parsedDate;
}

function countReplacementCharacters(value) {
    if (typeof value !== 'string' || !value) {
        return 0;
    }
    const matches = value.match(/\uFFFD/g);
    return matches ? matches.length : 0;
}

function normalizeCharsetLabel(rawCharset) {
    if (typeof rawCharset !== 'string' || !rawCharset.trim()) {
        return null;
    }

    const normalized = rawCharset.trim().replace(/['"]/g, '').toLowerCase();
    if (normalized === 'utf8') {
        return 'utf-8';
    }
    if (normalized === 'latin1') {
        return 'windows-1252';
    }
    return normalized;
}

function extractCharsetFromContentType(contentType) {
    if (typeof contentType !== 'string' || !contentType.trim()) {
        return null;
    }
    const match = contentType.match(/charset\s*=\s*([^;]+)/i);
    return normalizeCharsetLabel(match?.[1] || null);
}

function extractCharsetFromXmlDeclaration(bodyBuffer) {
    if (!Buffer.isBuffer(bodyBuffer) || bodyBuffer.length === 0) {
        return null;
    }

    const headerChunk = bodyBuffer
        .subarray(0, FEED_XML_CHARSET_SCAN_BYTES)
        .toString('ascii');

    const match = headerChunk.match(/<\?xml[^>]*encoding=['"]([^'"]+)['"]/i);
    return normalizeCharsetLabel(match?.[1] || null);
}

function decodeWithCharset(bodyBuffer, charset) {
    const normalizedCharset = normalizeCharsetLabel(charset);
    if (!normalizedCharset) {
        return null;
    }

    try {
        return new TextDecoder(normalizedCharset).decode(bodyBuffer);
    } catch {
        return null;
    }
}

function decodeFeedBody(bodyBuffer, contentType) {
    const headerCharset = extractCharsetFromContentType(contentType);
    const xmlCharset = extractCharsetFromXmlDeclaration(bodyBuffer);
    const charsetCandidates = [];

    const pushCharset = (value) => {
        const normalized = normalizeCharsetLabel(value);
        if (!normalized || charsetCandidates.includes(normalized)) {
            return;
        }
        charsetCandidates.push(normalized);
    };

    pushCharset(headerCharset);
    pushCharset(xmlCharset);
    pushCharset('utf-8');
    pushCharset('windows-1252');

    let selectedBody = null;
    let selectedCharset = null;
    let lowestReplacementCount = Number.POSITIVE_INFINITY;

    for (const candidate of charsetCandidates) {
        const decoded = decodeWithCharset(bodyBuffer, candidate);
        if (typeof decoded !== 'string' || decoded.trim().length === 0) {
            continue;
        }

        const replacementCount = countReplacementCharacters(decoded);
        if (selectedBody === null || replacementCount < lowestReplacementCount) {
            selectedBody = decoded;
            selectedCharset = candidate;
            lowestReplacementCount = replacementCount;
        }

        if (replacementCount === 0 && (candidate === headerCharset || candidate === xmlCharset)) {
            break;
        }
    }

    return {
        body: selectedBody,
        charset: selectedCharset || headerCharset || xmlCharset || 'unknown'
    };
}

function sanitizeInlineText(value) {
    if (typeof value !== 'string') {
        return '';
    }

    return value
        .replace(/\u00A0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function sanitizeRichText(value) {
    if (typeof value !== 'string') {
        return '';
    }

    return value
        .replace(/\u00A0/g, ' ')
        .trim();
}

function getItemTextPayload(item) {
    if (!item || typeof item !== 'object') {
        return { title: '', content: '' };
    }

    const title = sanitizeInlineText(typeof item.title === 'string' ? item.title : '');
    const content = typeof item.contentSnippet === 'string' && item.contentSnippet.trim()
        ? sanitizeRichText(item.contentSnippet)
        : sanitizeRichText(typeof item.content === 'string' ? item.content : '');

    return { title, content };
}

async function repairExistingArticleEncoding(existing, item, source, sourceFallbackImage) {
    const shouldRepairTitle = containsMojibake(existing?.title);
    const shouldRepairOriginalTitle = containsMojibake(existing?.originalTitle);
    const shouldRepairContent = containsMojibake(existing?.content);
    const shouldRepairImage = !existing?.image;

    if (!shouldRepairTitle && !shouldRepairOriginalTitle && !shouldRepairContent && !shouldRepairImage) {
        return false;
    }

    const { title: itemTitle, content: itemContent } = getItemTextPayload(item);
    const updateData = {};

    if ((shouldRepairOriginalTitle || !existing.originalTitle) && itemTitle && !containsMojibake(itemTitle)) {
        updateData.originalTitle = itemTitle;
    }

    if (shouldRepairTitle && itemTitle && !containsMojibake(itemTitle)) {
        const translatedTitle = await translateText(itemTitle);
        updateData.title = sanitizeInlineText(translatedTitle || itemTitle);
    }

    if (shouldRepairContent && itemContent && !containsMojibake(itemContent)) {
        const translatedContent = await translateText(itemContent);
        updateData.content = sanitizeRichText(translatedContent || itemContent);
    }

    if (shouldRepairImage) {
        const itemImage = extractImageFromFeedItem(item, item?.link || source?.url);
        const finalImage = normalizeImageUrl(itemImage, item?.link || source?.url) || sourceFallbackImage || null;
        if (finalImage) {
            updateData.image = finalImage;
        }
    }

    if (updateData.title) {
        const category = await categorizeArticle(updateData.title, updateData.content || existing.content || itemContent || '');
        if (category && category !== 'Spam') {
            updateData.category = category;
        }
    }

    if (Object.keys(updateData).length === 0) {
        return false;
    }

    await prisma.article.update({
        where: { id: existing.id },
        data: updateData
    });

    return true;
}

const REPAIRABLE_ARTICLE_FIELDS = ['title', 'originalTitle', 'content', 'summary', 'keywords'];

/**
 * Repair UTF-8/Latin-1 mojibake on a single article's stored fields. Used by:
 *  - the one-shot DB repair script,
 *  - the admin endpoint that triggers a full sweep,
 *  - the maintenance pass in updateAllFeeds (so the feed cycle also self-heals
 *    rows that won't be re-fetched for any reason).
 *
 * Returns an object describing what was changed so the caller can decide
 * whether to log / report. Never throws on a single field failure.
 */
function repairArticleFieldsInPlace(article) {
    if (!article || typeof article !== 'object') {
        return { changed: false, fields: [] };
    }

    const fields = [];
    const next = {};

    for (const field of REPAIRABLE_ARTICLE_FIELDS) {
        const value = article[field];
        if (typeof value !== 'string' || !value) {
            continue;
        }
        if (!containsMojibake(value)) {
            continue;
        }
        const repaired = repairMojibake(value);
        if (repaired !== value) {
            next[field] = repaired;
            fields.push(field);
        }
    }

    return { changed: fields.length > 0, fields, next };
}

async function persistArticleFieldRepairs(articleId, next) {
    if (!articleId || !next || Object.keys(next).length === 0) {
        return false;
    }
    await prisma.article.update({
        where: { id: articleId },
        data: next
    });
    return true;
}

/**
 * Sweep the whole Article table and repair every mojibake-tainted field. Designed
 * to be safe to run repeatedly: it only writes rows that actually changed.
 *
 * Returns a summary: { scanned, repaired, fieldCounts: { title: n, ... } }.
 */
async function repairAllArticlesEncoding({ batchSize = 100 } = {}) {
    const fieldCounts = Object.fromEntries(REPAIRABLE_ARTICLE_FIELDS.map((field) => [field, 0]));
    let scanned = 0;
    let repaired = 0;
    let lastId = 0;

    while (true) {
        const batch = await prisma.article.findMany({
            where: { id: { gt: lastId } },
            orderBy: { id: 'asc' },
            take: batchSize,
            select: {
                id: true,
                title: true,
                originalTitle: true,
                content: true,
                summary: true,
                keywords: true
            }
        });

        if (batch.length === 0) {
            break;
        }

        for (const article of batch) {
            scanned += 1;
            lastId = article.id;

            const { changed, fields, next } = repairArticleFieldsInPlace(article);
            if (!changed) {
                continue;
            }

            try {
                await persistArticleFieldRepairs(article.id, next);
                repaired += 1;
                for (const field of fields) {
                    fieldCounts[field] = (fieldCounts[field] || 0) + 1;
                }
            } catch (error) {
                console.error(`[RSS] Encoding repair failed articleId=${article.id} reason="${error.message}"`);
            }
        }
    }

    return { scanned, repaired, fieldCounts };
}


async function clampFutureArticleDates() {
    const now = new Date();
    const maxAllowedDate = new Date(now.getTime() + MAX_FUTURE_SKEW_MS);

    try {
        const updated = await prisma.article.updateMany({
            where: {
                date: { gt: maxAllowedDate }
            },
            data: { date: now }
        });

        if (updated.count > 0) {
            console.log(`Date cleanup complete. Normalized ${updated.count} future-dated articles.`);
        }
    } catch (error) {
        console.error('Error during future-date cleanup:', error);
    }
}

async function fetchFeedXml(source) {
    const startedAt = Date.now();
    let currentValidation = await validateOutboundHttpUrl(source.url, {
        allowPrivateNetwork: false,
        resolveDns: true
    });
    if (!currentValidation.ok) {
        return {
            ok: false,
            error: `source_url_blocked:${currentValidation.reason}`,
            durationMs: Date.now() - startedAt
        };
    }

    let response;
    let redirectCount = 0;
    while (redirectCount <= MAX_SAFE_REDIRECTS) {
        try {
            response = await axios.get(currentValidation.normalizedUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
                    'Accept': 'application/rss+xml, application/xml, text/xml, */*'
                },
                timeout: FEED_TIMEOUT_MS,
                maxContentLength: FEED_MAX_BYTES,
                proxy: false,
                lookup: createPinnedLookup(currentValidation.addresses),
                // Follow redirects manually so each destination is DNS-validated and pinned.
                maxRedirects: 0,
                responseType: 'arraybuffer',
                validateStatus: () => true
            });
        } catch (error) {
            return {
                ok: false,
                error: `request_failed: ${error.message}`,
                durationMs: Date.now() - startedAt
            };
        }

        if (response.status < 300 || response.status >= 400) {
            break;
        }

        const location = response.headers?.location;
        if (!location) {
            break;
        }

        if (redirectCount === MAX_SAFE_REDIRECTS) {
            return {
                ok: false,
                error: 'too_many_redirects',
                status: response.status,
                durationMs: Date.now() - startedAt,
                finalUrl: currentValidation.normalizedUrl
            };
        }

        let redirectUrl;
        try {
            redirectUrl = new URL(location, currentValidation.normalizedUrl).toString();
        } catch {
            return {
                ok: false,
                error: 'invalid_redirect_location',
                status: response.status,
                durationMs: Date.now() - startedAt,
                finalUrl: currentValidation.normalizedUrl
            };
        }

        currentValidation = await validateOutboundHttpUrl(redirectUrl, {
            allowPrivateNetwork: false,
            resolveDns: true
        });
        if (!currentValidation.ok) {
            return {
                ok: false,
                error: `redirect_url_blocked:${currentValidation.reason}`,
                status: response.status,
                durationMs: Date.now() - startedAt
            };
        }

        redirectCount += 1;
    }

    const durationMs = Date.now() - startedAt;
    const finalUrl = currentValidation.normalizedUrl;
    const status = response.status;

    if (status < 200 || status >= 300) {
        return {
            ok: false,
            error: `http_status_${status}`,
            status,
            statusText: response.statusText,
            durationMs,
            finalUrl
        };
    }

    const bodyBuffer = Buffer.isBuffer(response.data)
        ? response.data
        : Buffer.from(response.data || []);
    const decodedFeed = decodeFeedBody(bodyBuffer, response.headers?.['content-type']);
    const body = decodedFeed.body;

    if (!body || typeof body !== 'string' || body.trim().length === 0) {
        return {
            ok: false,
            error: 'empty_body',
            status,
            durationMs,
            finalUrl
        };
    }

    return {
        ok: true,
        status,
        durationMs,
        finalUrl,
        contentType: response.headers?.['content-type'],
        charset: decodedFeed.charset,
        body
    };
}

const { URL } = require('url');

function sanitizeUrlArtifacts(rawUrl) {
    if (typeof rawUrl !== 'string') {
        return rawUrl;
    }

    return rawUrl
        .replace(/\uFFFD/g, '')
        .replace(/%EF%BF%BD/gi, '')
        .replace(/\u00A0/g, ' ')
        .replace(/%C2%A0/gi, ' ');
}

// Cherche un article déjà inséré dans la même source dont le titre est un
// quasi-doublon (Jaccard sur les tokens forts) du titre `newTokens`. Couvre
// les republications où l'originalTitle varie d'1-2 mots (suffixe promo, ajout
// d'année, reformulation) et qui passent à côté du titleSignature exact-match.
//
// On borne la requête SQL avec un préfiltre sur le premier token (intersection
// non vide) pour ne pas charger inutilement tous les articles de la source.
// Les faux positifs du préfiltre sont écartés par le calcul Jaccard en JS.
async function findIntraSourceTitleDuplicate({ sourceId, newTokens, normalizedLink }) {
    if (!Array.isArray(newTokens) || newTokens.length === 0) return null;
    if (!sourceId) return null;

    const firstToken = newTokens[0];
    const candidateLimit = 25;

    let candidates;
    try {
        candidates = await prisma.article.findMany({
            where: {
                sourceId,
                link: { not: normalizedLink },
                titleTokens: { contains: firstToken }
            },
            orderBy: { date: 'desc' },
            take: candidateLimit,
            select: {
                id: true,
                link: true,
                title: true,
                originalTitle: true,
                titleTokens: true,
                content: true,
                image: true,
                summary: true,
                isBookmarked: true,
                date: true,
                createdAt: true
            }
        });
    } catch (error) {
        // Si la colonne titleTokens n'existe pas encore (premier déploiement),
        // on retombe sur un scan par originalTitle pour rester robuste.
        if (error?.code === 'P2021' || /no such column/i.test(error?.message || '')) {
            candidates = await prisma.article.findMany({
                where: { sourceId, link: { not: normalizedLink } },
                orderBy: { date: 'desc' },
                take: candidateLimit,
                select: {
                    id: true,
                    link: true,
                    title: true,
                    originalTitle: true,
                    titleTokens: true,
                    content: true,
                    image: true,
                    summary: true,
                    isBookmarked: true,
                    date: true,
                    createdAt: true
                }
            });
        } else {
            throw error;
        }
    }

    let bestMatch = null;
    let bestScore = 0;
    for (const candidate of candidates) {
        const candidateTokens = (candidate.titleTokens || '').trim()
            ? candidate.titleTokens.split(' ').filter(Boolean)
            : tokenizeTitleToSortedSet(candidate.originalTitle || '');

        if (candidateTokens.length === 0) continue;

        const score = jaccardTitleSimilarity(newTokens, candidateTokens);
        if (score >= TITLE_DEDUP_JACCARD_THRESHOLD && score > bestScore) {
            bestScore = score;
            bestMatch = candidate;
        }
    }

    return bestMatch;
}

function extractArticleNumericIdFromLink(link) {
    if (typeof link !== 'string' || !link.trim()) {
        return null;
    }

    const sanitizedLink = sanitizeUrlArtifacts(link);
    const match = sanitizedLink.match(/-(\d+)\.html(?:$|[?#])/i);
    return match ? match[1] : null;
}

function normalizeUrl(url) {
    try {
        const parsed = new URL(sanitizeUrlArtifacts(url));

        parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
        parsed.hash = '';

        parsed.pathname = parsed.pathname
            .replace(/%EF%BF%BD/gi, '')
            .replace(/%C2%A0/gi, '-')
            .replace(/\uFFFD/g, '')
            .replace(/\u00A0/g, '-')
            .replace(/\s+/g, '-')
            .replace(/-+/g, '-');

        if (parsed.pathname !== '/' && parsed.pathname.endsWith('/')) {
            parsed.pathname = parsed.pathname.slice(0, -1);
        }

        const paramsToRemove = [
            'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
            'fbclid', 'gclid', 'msclkid', 'ref', 'source', 'mc_cid', 'mc_eid',
            '_ga', 'igshid', 'yclid', 'output', 'spm', 'wt_mc', 'cmpid'
        ];
        paramsToRemove.forEach(param => parsed.searchParams.delete(param));

        parsed.searchParams.sort();
        return parsed.toString();
    } catch (e) {
        return url;
    }
}

async function fetchAndProcessFeed(source) {
    const resolvedSourceUrl = getCanonicalFeedUrl(source.url) || source.url;
    const effectiveSource = resolvedSourceUrl === source.url ? source : { ...source, url: resolvedSourceUrl };
    const sourceLabel = `source="${source.name}" url="${effectiveSource.url}"`;
    console.log(`[RSS] Fetch start ${sourceLabel}`);

    const failAndExit = async (reason) => {
        await markSourceFailure(effectiveSource, reason);
        return 0;
    };

    try {
        if (!effectiveSource.url) {
            console.error(`[RSS] Fetch failed ${sourceLabel} reason="missing_url"`);
            return await failAndExit('missing_url');
        }

        const fetchResult = await fetchFeedXml(effectiveSource);
        if (!fetchResult.ok) {
            console.error(
                `[RSS] Fetch failed ${sourceLabel} reason="${fetchResult.error}" status=${fetchResult.status || 'n/a'} durationMs=${fetchResult.durationMs} finalUrl="${fetchResult.finalUrl || 'n/a'}"`
            );
            return await failAndExit(fetchResult.error || 'feed_fetch_failed');
        }

        console.log(
            `[RSS] Fetch success ${sourceLabel} status=${fetchResult.status} durationMs=${fetchResult.durationMs} finalUrl="${fetchResult.finalUrl}" contentType="${fetchResult.contentType || 'unknown'}" charset="${fetchResult.charset || 'unknown'}"`
        );

        let feed;
        try {
            feed = await parser.parseString(fetchResult.body);
        } catch (parseError) {
            console.error(`[RSS] Parse failed ${sourceLabel} reason="${parseError.message}"`);
            return await failAndExit(`parse_failed:${parseError.message}`);
        }

        if (!feed || !Array.isArray(feed.items)) {
            console.error(`[RSS] Parse failed ${sourceLabel} reason="invalid_feed_structure"`);
            return await failAndExit('invalid_feed_structure');
        }

        console.log(`[RSS] Parsed ${feed.items.length} items ${sourceLabel}`);

        // Ensure every source has a fallback image (logo or favicon)
        let sourceFallbackImage = normalizeImageUrl(
            effectiveSource.image || feed.image?.url || buildSourceFaviconUrl(effectiveSource.url),
            effectiveSource.url
        );
        if (sourceFallbackImage && sourceFallbackImage !== effectiveSource.image) {
            await prisma.source.update({
                where: { id: effectiveSource.id },
                data: { image: sourceFallbackImage }
            });
        }

        let newArticlesCount = 0;
        let skippedOld = 0;
        let skippedExisting = 0;
        let skippedSpam = 0;
        let createErrors = 0;
        let imageRecoveryFailures = 0;
        let processingErrors = 0;
        let recentItems = 0;
        let skippedMissingLink = 0;
        let repairedExisting = 0;

        for (const item of feed.items.slice(0, FEED_MAX_ITEMS)) {
            const articleDate = sanitizeArticleDate(getItemDate(item) || new Date());
            const sevenDaysAgo = new Date();
            sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

            // Fetch only items from the last 7 days
            if (articleDate < sevenDaysAgo) {
                skippedOld++;
                continue;
            }

            recentItems++;

            const itemLink = normalizePublicLink(item.link || buildFallbackItemLink(effectiveSource.url, item), effectiveSource.url);
            if (!itemLink) { skippedMissingLink++; continue; }
            if (!item.link) {
                skippedMissingLink++;
            }

            const normalizedLink = normalizeUrl(itemLink);

            const articleFingerprint = computeArticleFingerprint({
                title: item.title,
                contentSnippet: item.contentSnippet,
                content: item.content
            });

            const articleDedupKey = computeArticleDedupKey({
                title: item.title,
                contentSnippet: item.contentSnippet,
                content: item.content
            });

            const contentAwareArticleDedupKey = computeContentAwareArticleDedupKey({
                title: item.title,
                contentSnippet: item.contentSnippet,
                content: item.content
            });

            const legacyArticleDedupKey = computeLegacyArticleDedupKey({
                title: item.title,
                contentSnippet: item.contentSnippet,
                content: item.content
            });

            // Signature normalisée du titre (bag-of-tokens, court et stable).
            // Utilisée comme clé de dédup intra-source : ferme la faille pour les
            // flux sans ID numérique (Les Numériques, Azure Blog, etc.) où le
            // contenu et l'URL peuvent varier entre republications mais le sujet
            // reste identique.
            const articleTitleSignature = buildShortTitleSignature(item.title);

            // Check for existing article by normalized/original link and by semantic key.
            const duplicateCriteria = [
                { link: normalizedLink },
                { link: itemLink }
            ];

            if (articleFingerprint) {
                duplicateCriteria.push({ fingerprint: articleFingerprint });
            }

            if (articleDedupKey) {
                duplicateCriteria.push({ dedupKey: articleDedupKey });
            }

            if (contentAwareArticleDedupKey && contentAwareArticleDedupKey !== articleDedupKey) {
                duplicateCriteria.push({ dedupKey: contentAwareArticleDedupKey });
            }

            if (legacyArticleDedupKey && legacyArticleDedupKey !== articleDedupKey) {
                duplicateCriteria.push({ dedupKey: legacyArticleDedupKey });
            }

            const linkNumericId = extractArticleNumericIdFromLink(normalizedLink) || extractArticleNumericIdFromLink(itemLink);
            if (linkNumericId) {
                duplicateCriteria.push({
                    AND: [
                        { sourceId: effectiveSource.id },
                        { link: { contains: `-${linkNumericId}.html` } }
                    ]
                });
            }

            // Dédup intra-source par signature de titre (anti-republication).
            // Une republication qui change légèrement le titre (suffixe, ponctuation,
            // ajout d'un mot promo) ne fait pas varier cette signature tant que le
            // sujet reste le même. Combiné à sourceId, on évite les faux positifs
            // entre deux flux qui traitent la même dépêche de façon indépendante.
            if (articleTitleSignature) {
                duplicateCriteria.push({
                    AND: [
                        { sourceId: effectiveSource.id },
                        { titleSignature: articleTitleSignature }
                    ]
                });
            }

            // Tokens du titre pour le check Jaccard (sert de préfiltre en DB).
            const articleTitleTokens = tokenizeTitleToSortedSet(item.title);
            const articleTitleTokensSerialized = serializeTitleTokenSet(articleTitleTokens);

            // Dédup intra-source fuzzy par Jaccard sur les tokens du titre.
            // Tolère les variations de 1-2 mots (suffixe promo, ajout "2024",
            // reformulation) qui passent à côté de la signature exacte. Coût :
            // un SELECT sur les articles récents de la même source + calcul
            // Jaccard en JS. Pour ~19 articles par source c'est négligeable.
            const jaccardDuplicate = articleTitleTokens.length > 0
                ? await findIntraSourceTitleDuplicate({
                    sourceId: effectiveSource.id,
                    newTokens: articleTitleTokens,
                    normalizedLink
                })
                : null;

            const existing = (jaccardDuplicate
                ? { ...jaccardDuplicate, _matchedByJaccard: true }
                : null
            ) || await prisma.article.findFirst({
                where: {
                    OR: duplicateCriteria
                }
            });

            if (existing) {
                try {
                    const repaired = await repairExistingArticleEncoding(existing, item, effectiveSource, sourceFallbackImage);
                    if (repaired) {
                        repairedExisting++;
                    }
                } catch (repairError) {
                    console.error(
                        `[RSS] Existing article repair failed ${sourceLabel} articleId=${existing.id} link="${normalizedLink}" reason="${repairError.message}"`
                    );
                }
                skippedExisting++;
                continue;
            }

            await new Promise(resolve => setTimeout(resolve, 200));

            try {
                let image = extractImageFromFeedItem(item, itemLink || effectiveSource.url);

                // 3. Deep recovery: Fetch page and look for og:image
                if (!image && item.link && ENABLE_IMAGE_RECOVERY_FETCH) {
                    const linkValidation = await validateOutboundHttpUrl(itemLink, {
                        allowPrivateNetwork: false,
                        resolveDns: true
                    });
                    if (!linkValidation.ok) {
                        imageRecoveryFailures++;
                    } else {
                        try {
                            const response = await axios.get(linkValidation.normalizedUrl, {
                                timeout: IMAGE_RECOVERY_TIMEOUT_MS,
                                lookup: createPinnedLookup(linkValidation.addresses),
                                proxy: false,
                                maxContentLength: IMAGE_RECOVERY_MAX_BYTES,
                                maxBodyLength: IMAGE_RECOVERY_MAX_BYTES,
                                maxRedirects: 0,
                                responseType: 'text',
                                headers: {
                                    'User-Agent': 'Mozilla/5.0 (compatible; NewsAI/1.0; +https://localhost)',
                                    'Accept': 'text/html,application/xhtml+xml'
                                }
                            });
                            const meta = findFirstTags(response.data, {
                                og: (name, a) => name === 'meta' && a.property === 'og:image',
                                twitter: (name, a) => name === 'meta' && a.name === 'twitter:image'
                            });
                            const metaImage = meta.og?.content || meta.twitter?.content;
                            image = normalizeImageUrl(metaImage, linkValidation.normalizedUrl) ||
                                extractImageFromHtmlFragment(response.data, linkValidation.normalizedUrl);
                        } catch (e) {
                            imageRecoveryFailures++;
                        }
                    }
                }

                const { title: itemTitle, content: itemContent } = getItemTextPayload(item);
                const titleFrRaw = await translateText(itemTitle || item.title || '');
                const titleFr = sanitizeInlineText(titleFrRaw || itemTitle || item.title || '');
                const contentFrRaw = await translateText(itemContent || '');
                const contentFr = sanitizeRichText(contentFrRaw || itemContent || '');
                const category = await categorizeArticle(titleFr, contentFr);

                if (category === 'Spam') {
                    skippedSpam++;
                    continue;
                }

                try {
                    const finalImage = normalizeImageUrl(image, itemLink || effectiveSource.url) || sourceFallbackImage;
                    await prisma.article.create({
                        data: {
                            title: titleFr,          // Titre traduit en français
                            originalTitle: itemTitle || (typeof item.title === 'string' ? sanitizeInlineText(item.title) : null), // Titre original (base stable pour le fingerprint)
                            link: normalizedLink,    // URL normalisée
                            fingerprint: articleFingerprint,
                            dedupKey: articleDedupKey,
                            titleSignature: articleTitleSignature || null,
                            titleTokens: articleTitleTokensSerialized || null,
                            date: articleDate,
                            content: contentFr,
                            sourceId: effectiveSource.id,
                            image: finalImage,
                            category: category || effectiveSource.category
                        }
                    });
                    newArticlesCount++;
                } catch (createError) {
                    if (createError.code === 'P2002') {
                        skippedExisting++;
                    } else {
                        createErrors++;
                        console.error(`[RSS] Article create failed ${sourceLabel} link="${normalizedLink}" reason="${createError.message}"`);
                    }
                }
            } catch (itemError) {
                processingErrors++;
                console.error(`[RSS] Item processing failed ${sourceLabel} link="${itemLink}" reason="${itemError.message}"`);
            }
        }

        await markSourceSuccess(effectiveSource);

        console.log(
            `[RSS] Summary ${sourceLabel} items=${feed.items.length} recent=${recentItems} added=${newArticlesCount} repairedExisting=${repairedExisting} skippedOld=${skippedOld} skippedExisting=${skippedExisting} skippedSpam=${skippedSpam} skippedMissingLink=${skippedMissingLink} createErrors=${createErrors} itemErrors=${processingErrors} imageRecoveryFailures=${imageRecoveryFailures}`
        );

        return newArticlesCount;

    } catch (error) {
        console.error(`[RSS] Fetch failed ${sourceLabel} reason="${error.message}"`);
        return await failAndExit(error.message || 'unexpected_feed_failure');
    }
}

async function cleanupOldArticles() {
    console.log('Cleaning up articles older than 30 days...');
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    try {
        const deleted = await prisma.article.deleteMany({
            where: {
                date: { lt: thirtyDaysAgo },
                isBookmarked: false // Protect bookmarked articles from cleanup
            }
        });
        console.log(`Cleanup complete. Deleted ${deleted.count} old articles.`);
    } catch (error) {
        console.error('Error during cleanup:', error);
    }
}

async function updateAllFeeds() {
    if (activeUpdatePromise) {
        console.log('[RSS] Update already running, joining active execution.');
        return activeUpdatePromise;
    }

    activeUpdatePromise = (async () => {
        feedUpdateStatus.isRunning = true;
        feedUpdateStatus.lastStartedAt = new Date().toISOString();
        feedUpdateStatus.lastError = null;
        console.log('Starting RSS feed update...');

        try {
            // Run maintenance before concurrent feed retrieval.
            await cleanupOldArticles();
            await clampFutureArticleDates();
            await applyKnownSourceCorrections();
            await backfillMissingArticleImagesFromSources();
            // Backfill titleSignature AVANT le collapse : le nouveau regroupement
            // par (sourceId, titleSignature) n'a aucun effet tant que les articles
            // legacy n'ont pas de signature. Coût : un SELECT/UPDATE sur les lignes
            // avec titleSignature = NULL ; idempotent.
            try {
                await backfillArticleTitleSignatures();
            } catch (backfillError) {
                console.error(`[RSS] Title signature backfill failed: ${backfillError.message}`);
            }
            await collapseDuplicateArticlesBySourceNumericId();

            // Self-heal any mojibake that slipped into the database before the
            // post-processing guardrails were added. Cheap on small datasets
            // and only writes rows that actually changed.
            try {
                const repairSummary = await repairAllArticlesEncoding();
                if (repairSummary.repaired > 0) {
                    console.log(
                        `[RSS] Encoding repair sweep repaired=${repairSummary.repaired} scanned=${repairSummary.scanned} fields=${JSON.stringify(repairSummary.fieldCounts)}`
                    );
                }
            } catch (repairError) {
                console.error(`[RSS] Encoding repair sweep failed: ${repairError.message}`);
            }

            const sources = await prisma.source.findMany();
            const now = new Date();
            const eligibleSources = sources.filter((source) => source.isActive && !isSourceInCooldown(source, now));
            const skippedInactive = sources.filter((source) => !source.isActive).length;
            const skippedCooldown = sources.length - skippedInactive - eligibleSources.length;
            const results = await runWithConcurrency(eligibleSources, FEED_CONCURRENCY, fetchAndProcessFeed);
            const totalNew = results.reduce((total, result) => total + result, 0);

            feedUpdateStatus.lastNewArticles = totalNew;
            console.log(
                `RSS Update complete. ${totalNew} new articles added. skippedInactive=${skippedInactive} skippedCooldown=${skippedCooldown} concurrency=${FEED_CONCURRENCY}`
            );
            return totalNew;
        } catch (error) {
            feedUpdateStatus.lastError = normalizeErrorMessage(error.message);
            throw error;
        } finally {
            feedUpdateStatus.isRunning = false;
            feedUpdateStatus.lastCompletedAt = new Date().toISOString();
        }
    })();

    try {
        return await activeUpdatePromise;
    } finally {
        activeUpdatePromise = null;
    }
}

async function runWithConcurrency(items, concurrency, worker) {
    const results = new Array(items.length).fill(0);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (nextIndex < items.length) {
            const index = nextIndex;
            nextIndex += 1;
            results[index] = await worker(items[index]);
        }
    });
    await Promise.all(workers);
    return results;
}

function getFeedUpdateStatus() {
    return { ...feedUpdateStatus };
}

function requestFeedRefresh() {
    const alreadyRunning = Boolean(activeUpdatePromise);
    // The caller receives an immediate 202; errors remain visible through /health.
    updateAllFeeds().catch((error) => console.error('[RSS] Manual refresh failed:', error));
    return { alreadyRunning, status: getFeedUpdateStatus() };
}

module.exports = {
    updateAllFeeds,
    requestFeedRefresh,
    getFeedUpdateStatus,
    fetchAndProcessFeed,
    cleanupOldArticles,
    applyKnownSourceCorrections,
    backfillMissingArticleImagesFromSources,
    backfillArticleTitleSignatures,
    collapseDuplicateArticlesBySourceNumericId,
    repairAllArticlesEncoding,
    repairArticleFieldsInPlace,
    persistArticleFieldRepairs
};
