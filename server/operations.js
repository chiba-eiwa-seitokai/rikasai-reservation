'use strict';

// Bounded operational records in the existing Configs table; no migration or PII.
const INTERVAL = 5 * 60 * 1000;
const MAX_STATIONS = 20;
const SIGNALS = { mail_failure: 1, admin_login_failure: 5, otp_failure: 10, duplicate_scan: 5, server_error: 3, notification_failure: 1 };
const stationKey = station => `ops.station.${station}`;
const signalKey = type => `ops.signal.${type}`;
const stationValid = station => Number.isInteger(station) && station >= 1 && station <= MAX_STATIONS;
const bucketAt = ms => String(Math.floor(ms / INTERVAL));
function stationState(value, now) {
    try {
        const data = JSON.parse(value);
        const age = now - Date.parse(data.lastSeen);
        if (!Number.isFinite(age) || age < 0) return null;
        return { lastSeen: data.lastSeen, mode: data.mode === 'manual' ? 'manual' : 'qr', status: age <= 90_000 ? 'online' : 'offline' };
    } catch { return null; }
}
function signalCount(value, now) {
    const [bucket, count] = String(value || '').split(':');
    return bucket === bucketAt(now) && /^\d+$/.test(count) ? Number(count) : 0;
}
function japanDayStart(ms) {
    const day = new Date(ms + 9 * 3600_000).toISOString().slice(0, 10);
    return Date.parse(`${day}T00:00:00+09:00`);
}
function discordWebhook(value) {
    try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'discord.com' && /^\/api\/webhooks\/\d+\/[\w-]+$/.test(url.pathname) && !url.username && !url.password && !url.search && !url.hash ? url.href : null; } catch { return null; }
}

function createOperations({ Config, AuditLog, GuestSlot, sequelize, Op, webhook, clock = Date.now, fetcher = globalThis.fetch, logger = console }) {
    const destination = discordWebhook(webhook);
    // Atomic increment: concurrent serverless instances share a fixed-size set of counters.
    async function increment(type, now) {
        const bucket = bucketAt(now), key = signalKey(type);
        const [rows] = await sequelize.query(`INSERT INTO "Configs" ("key", "value", "createdAt", "updatedAt") VALUES (:key, :initial, NOW(), NOW())
            ON CONFLICT ("key") DO UPDATE SET "value" = CASE WHEN split_part("Configs"."value", ':', 1) = :bucket
            THEN :bucket || ':' || (split_part("Configs"."value", ':', 2)::integer + 1)::text ELSE :initial END, "updatedAt" = NOW()
            RETURNING "value"`, { replacements: { key, bucket, initial: `${bucket}:1` } });
        return signalCount(rows[0].value, now);
    }
    async function signal(type) {
        if (!Object.hasOwn(SIGNALS, type)) return;
        try {
            const now = clock(), count = await increment(type, now);
            if (count !== SIGNALS[type]) return; // one alert per category and five-minute bucket
            await AuditLog.create({ actor: 'system', actor_role: null, action: `ops.${type}`, detail: `count=${count}`, ip: null, createdAt: new Date(now) });
            if (destination && type !== 'notification_failure') {
                try {
                    const response = await fetcher(destination, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: `梨花祭 運用警告: ${type} (${count}件/5分枠)`, allowed_mentions: { parse: [] } }), signal: AbortSignal.timeout(2500), redirect: 'error' });
                    if (!response.ok) throw new Error('notification failed');
                } catch { await signal('notification_failure'); }
            }
        } catch { logger.warn('operations signal recording failed'); }
    }
    function register(app, authenticateToken, authorizeRole) {
        app.get('/api/health', async (_req, res) => {
            res.set('Cache-Control', 'no-store');
            try { await sequelize.authenticate(); res.json({ status: 'ok' }); }
            catch { res.status(503).json({ status: 'unavailable' }); }
        });
        app.post('/api/ops/heartbeat', authenticateToken, authorizeRole(['admin', 'reception', 'scanner']), async (req, res, next) => {
            const { station, mode } = req.body || {};
            if (!stationValid(station) || !['manual','qr'].includes(mode)) return res.status(400).json({ message: '端末番号またはモードが不正です。' });
            try {
                const now = new Date(clock()).toISOString();
                await Config.upsert({ key: stationKey(station), value: JSON.stringify({ lastSeen: now, mode }) });
                res.set('Cache-Control','no-store').json({ lastSeen: now });
            } catch (error) { next(error); }
        });
        app.get('/api/admin/operations', authenticateToken, authorizeRole(['admin']), async (_req, res, next) => {
            res.set('Cache-Control', 'no-store');
            try {
                const now = clock(), types = Object.keys(SIGNALS), stations = Array.from({ length: MAX_STATIONS }, (_, i) => i + 1);
                const keys = [...stations.map(stationKey), ...types.map(signalKey)];
                const filter = from => ({ used: true, checked_in_at: { [Op.gte]: new Date(from), [Op.lte]: new Date(now) } });
                const [rows, today, last15, history] = await Promise.all([
                    Config.findAll({ where: { key: keys }, attributes: ['key','value'], raw: true }),
                    GuestSlot.count({ where: filter(japanDayStart(now)) }),
                    GuestSlot.count({ where: filter(now - 15 * 60_000) }),
                    AuditLog.findAll({ where: { action: types.map(type => `ops.${type}`) }, attributes: ['action','detail','createdAt'], order: [['createdAt','DESC']], limit: 20, raw:true })
                ]);
                const values = new Map(rows.map(row => [row.key,row.value]));
                res.json({ asOf: new Date(now).toISOString(), today, last15,
                    stations: stations.map(station => ({ station, ...stationState(values.get(stationKey(station)),now) })).filter(device => device.status),
                    signals: types.map(type => ({ type, count: signalCount(values.get(signalKey(type)),now), threshold: SIGNALS[type] })),
                    history: history.map(row => ({ type: row.action.slice(4), count: Number(String(row.detail).split('=')[1]) || 0, at: row.createdAt })),
                    notificationConfigured: !!destination });
            } catch (error) { next(error); }
        });
    }
    return { register, signal };
}
module.exports = { createOperations, stationValid, stationState, signalCount, japanDayStart, discordWebhook, SIGNALS };
