import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const require = createRequire(import.meta.url);
const { selectStep } = require('../server/public/js/student-guide.js');
const { evaluate } = require('../server/public/js/preparation-guide.js');

test('guide follows visible panels without advancing during requests', () => {
    assert.equal(selectStep('login', 0, false, false), 'start');
    assert.equal(selectStep('register', 0, false, false), 'email');
    assert.equal(selectStep('register', 1, false, false), 'profile');
    assert.equal(selectStep('register', 2, false, false), 'privacy');
    assert.equal(selectStep('loading', 2, false, false), null);
    assert.equal(selectStep('otp', 2, false, false), 'otp');
    assert.equal(selectStep('dashboard', 2, false, true), 'invite');
    assert.equal(selectStep('dashboard', 2, true, true), 'share');
    assert.equal(selectStep('dashboard', 2, false, false), 'limit');
});

test('default login form stops onboarding before requesting OTP', async () => {
    const html = readFileSync(new URL('../server/public/student/index.html', import.meta.url), 'utf8');
    const login = html.slice(html.indexOf('async function sendLoginOtp()'), html.indexOf('async function sendRegisterOtp()'));
    const events = [];
    const elements = { 'login-email': { value: 'example@example.invalid' }, 'login-error': { style: {} }, 'otp-email-display': {} };
    const context = {
        window: { StudentGuide: { stop: () => events.push('stop') } },
        document: { getElementById: id => elements[id] },
        isValidSchoolEmail: () => true,
        setLoading: on => events.push(on ? 'loading' : 'loaded'),
        fetch: async (url, options) => {
            assert.equal(url, '/api/student/login-otp');
            assert.equal(options.method, 'POST');
            events.push('request');
            return { ok: true, json: async () => ({ success: true }) };
        },
        studentEmail: '', showOtpStep: () => events.push('otp')
    };
    await runInNewContext(`${login}\nsendLoginOtp()`, context);
    assert.deepEqual(events, ['stop', 'loading', 'request', 'loaded', 'otp']);
});

test('annual preparation validates dates, year, name and slots', () => {
    const settings = { systemName: '梨花祭2027', guestSlotsPerStudent: 3, festivalDates: '2027-07-16,2027-07-17' };
    const today = '2026-12-27';
    assert.deepEqual(evaluate(settings, today), []);
    assert.match(evaluate({ ...settings, festivalDates: '2027-02-30' }, today).join(), /形式/);
    assert.match(evaluate({ ...settings, festivalDates: '2026-07-18' }, today).join(), /過去/);
    assert.match(evaluate({ ...settings, festivalDates: '2028-07-18' }, today).join(), /年度/);
    assert.match(evaluate({ ...settings, festivalDates: '2027-07-18,2028-07-18' }, today).join(), /年度/);
    assert.match(evaluate({ ...settings, guestSlotsPerStudent: 0 }, today).join(), /招待枠/);
    assert.match(evaluate({ ...settings, systemName: '' }, today).join(), /未設定/);
});
