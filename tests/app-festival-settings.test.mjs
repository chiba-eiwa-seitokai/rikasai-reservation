import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const source = process.env.FACTORY_SOURCE_ROOT || fileURLToPath(new URL('..', import.meta.url));
const requireFromSource = createRequire(path.join(source, 'package.json'));
const rows = new Map([['internalSetting', 'private value']]);
const writes = [];
const messages = [];
const audit = [];
const models = {
    Config: {
        findAll: async ({ where }) => where.key.filter(key => rows.has(key)).map(key => ({ key, value: rows.get(key) })),
        bulkCreate: async (settings, options) => {
            writes.push({ settings, options });
            for (const { key, value } of settings) rows.set(key, value);
        }
    },
    Student: {
        count: async () => 0,
        findOne: async () => ({ name: 'Test Student', save: async () => {} })
    },
    GuestSlot: {
        count: async () => 0,
        findOne: async () => ({ guest_name: 'Test Guest', student_name: 'Test Student', used: false })
    },
    AuditLog: { create: async entry => audit.push(entry) }
};
const jwtSecret = 'synthetic-festival-settings-test-secret';
const env = {
    NODE_ENV: 'production',
    JWT_SECRET: jwtSecret,
    EMAIL_USER_1: 'sender@example.test',
    EMAIL_PASSWORD_1: 'mock-only',
    SYSTEM_NAME: '既定の梨花祭',
    FESTIVAL_DATES: '2026-07-17,2026-07-18'
};

function loadModule(filename, stubs) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(source, filename), 'utf8'), {
        module,
        require: name => stubs[name] ?? requireFromSource(name),
        __dirname: source,
        process: { env },
        console: { log() {}, warn() {}, error() {} },
        Buffer, URL, setTimeout, clearTimeout
    }, { filename, timeout: 5000 });
    return module.exports;
}

const sequelize = {
    ...requireFromSource('sequelize'),
    Sequelize: class {
        define(name) { return { addHook() {}, ...models[name] }; }
    }
};
const db = loadModule('server/db-postgres.js', { sequelize });
const secondInstance = loadModule('server/db-postgres.js', { sequelize });

function loadApp(database) {
    return loadModule('app.js', {
        './server/db-postgres': database,
        dotenv: { config() {} },
        nodemailer: {
            createTransport: () => ({
                sendMail: async mail => {
                    messages.push(mail);
                    return { messageId: 'mock-only' };
                }
            })
        }
    });
}

const apps = [loadApp(db), loadApp(secondInstance)];
const servers = [];
const bases = [];
const { sign } = requireFromSource('jsonwebtoken');
const adminToken = sign({ role: 'admin', username: 'test-admin' }, jwtSecret);
const settingsPath = '/api/admin/settings';

before(async () => {
    for (const app of apps) {
        const server = app.listen(0, '127.0.0.1');
        servers.push(server);
        await new Promise(resolve => server.once('listening', resolve));
        bases.push(`http://127.0.0.1:${server.address().port}`);
    }
});

after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    })));
});

const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
const save = body => fetch(bases[0] + settingsPath, {
    method: 'PUT', headers, body: JSON.stringify(body)
});

test('invalid festival date leaves all settings untouched', async () => {
    const response = await save({ systemName: '変更されない名前', guestSlotsPerStudent: 8, festivalDates: '2027-02-29' });
    assert.equal(response.status, 400);
    assert.equal(writes.length, 0);
    assert.equal(audit.length, 0);
});

test('saved festival settings appear immediately on another instance, tickets and OTP mail', async () => {
    const publicPath = '/api/festival-settings';
    const beforeSave = await fetch(bases[1] + publicPath);
    assert.deepEqual(await beforeSave.json(), { systemName: '既定の梨花祭', festivalDates: '2026-07-17,2026-07-18' });

    const response = await save({ systemName: ' 梨花祭2027 ', guestSlotsPerStudent: '5', festivalDates: '2027-07-24, 2027-07-23,2027-07-24' });
    assert.equal(response.status, 200);
    const expected = { systemName: '梨花祭2027', festivalDates: '2027-07-23,2027-07-24' };
    assert.deepEqual((await response.json()).settings, { ...expected, guestSlotsPerStudent: 5 });
    assert.equal(writes.length, 1);
    assert.deepEqual(Array.from(writes[0].options.updateOnDuplicate), ['value', 'updatedAt']);

    const publicSettings = await fetch(bases[1] + publicPath);
    assert.equal(publicSettings.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await publicSettings.json(), expected);
    assert.equal((await fetch(bases[1] + settingsPath)).status, 401);
    const adminSettings = await fetch(bases[1] + settingsPath, { headers });
    assert.equal((await adminSettings.json()).guestSlotsPerStudent, 5);

    const ticket = await fetch(bases[1] + '/api/guest-entry/synthetic-token');
    assert.equal(ticket.status, 200);
    assert.deepEqual((await ticket.json()).festivalSettings, expected);

    const email = 'synthetic@biblos.ac.jp';
    for (const [route, details] of [['login-otp', {}], ['request-otp', { name: 'Test Student', grade_class: '1-1' }]]) {
        const otp = await fetch(`${bases[1]}/api/student/${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, ...details })
        });
        assert.equal(otp.status, 200);
    }
    assert.deepEqual(messages.map(({ subject }) => subject), [
        '梨花祭2027 ログイン認証コード',
        '梨花祭2027 生徒認証コード'
    ]);
});
