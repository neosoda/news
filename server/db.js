const { PrismaClient } = require('@prisma/client');
const { PrismaBetterSqlite3 } = require('@prisma/adapter-better-sqlite3');
require('dotenv').config();

function normalizeSqliteUrl(rawUrl) {
    if (!rawUrl || rawUrl.trim() === '') {
        return 'file:/app/prisma/dev.db';
    }
    const trimmed = rawUrl.trim();
    return trimmed.startsWith('file:') ? trimmed : `file:${trimmed}`;
}

const sqliteUrl = normalizeSqliteUrl(process.env.SQLITE_URL);
process.env.SQLITE_URL = sqliteUrl;

const adapter = new PrismaBetterSqlite3(
    { url: sqliteUrl },
    { timestampFormat: 'unixepoch-ms' }
);

const prisma = new PrismaClient({
    adapter,
    log: ['error', 'warn'],
});

async function checkConnection() {
    try {
        await prisma.$connect();
        console.log('Successfully connected to the database.');
    } catch (e) {
        console.error('Failed to connect to the database:', e);
        process.exit(1);
    }
}

checkConnection();

module.exports = prisma;
