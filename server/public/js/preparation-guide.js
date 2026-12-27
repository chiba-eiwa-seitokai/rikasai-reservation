(function () {
    'use strict';
    function japanDate() {
        const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
        const get = type => parts.find(p => p.type === type).value;
        return `${get('year')}-${get('month')}-${get('day')}`;
    }
    function evaluate(settings, today = japanDate()) {
        const warnings = [];
        const name = String(settings.systemName || '').trim();
        const dates = String(settings.festivalDates || '').split(',').map(d => d.trim());
        const slots = Number(settings.guestSlotsPerStudent);
        if (!name) warnings.push('システム名が未設定です。');
        if (!Number.isInteger(slots) || slots < 1 || slots > 50) warnings.push('既定招待枠は1〜50の整数にしてください。');
        const validDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
        if (!dates.every(validDate)) warnings.push('開催日を YYYY-MM-DD 形式で設定してください。');
        else {
            const years = new Set(dates.map(d => d.slice(0, 4)));
            const nameYear = name.match(/(?:^|\D)(20\d{2})(?:\D|$)/)?.[1];
            if (years.size > 1 || (nameYear && !years.has(nameYear))) warnings.push('開催日の年度とシステム名の年を確認してください。');
            if (dates.some(d => d < today)) warnings.push('過去の開催日があります。次回開催日として正しいか確認してください。');
        }
        return warnings;
    }
    if (typeof module !== 'undefined') module.exports = { evaluate, japanDate };
    if (typeof document === 'undefined') return;
    const id = name => document.getElementById(name);
    let saved = null, readState = '未取得', mailState = '未確認';
    const draft = () => ({ systemName: id('set-system-name').value.trim(), guestSlotsPerStudent: id('set-slots-per-student').value, festivalDates: id('set-festival-dates').value.trim() });
    const key = s => JSON.stringify([s.systemName, Number(s.guestSlotsPerStudent), s.festivalDates]);
    function render() {
        if (!id('prep-status')) return;
        const editing = saved && key(saved) !== key(draft());
        const warnings = saved ? evaluate(editing ? draft() : saved) : [];
        id('prep-status').textContent = editing ? `${readState}・未保存の変更あり` : readState;
        id('prep-warnings').replaceChildren(...warnings.map(w => { const li = document.createElement('li'); li.textContent = w; return li; }));
        id('prep-summary').textContent = !saved ? '設定を取得してから確認してください。' : editing ? '入力中の値を確認しています。保存後に再確認してください。' : warnings.length ? '保存済みですが、設定の確認が必要です。' : '保存済みの基本設定に問題は見つかりませんでした。';
        id('prep-mail').textContent = mailState;
    }
    window.PreparationGuide = {
        loading() { saved = null; readState = '取得中'; render(); },
        failed() { saved = null; readState = '取得失敗'; render(); },
        saving() { readState = '保存中'; render(); },
        saveFailed() { readState = '保存失敗'; render(); },
        saved(settings) { saved = { ...settings }; readState = '保存済み'; render(); },
        emailConfigured(configured) { mailState = configured ? '有効な送信元あり・受信確認は未実施' : '有効な送信元なし'; render(); },
        emailFailed() { mailState = '送信元の取得失敗'; render(); },
        emailSent() { mailState = 'テスト送信成功・受信箱で確認してください'; render(); }
    };
    document.addEventListener('DOMContentLoaded', () => {
        ['set-system-name', 'set-slots-per-student', 'set-festival-dates'].forEach(name => id(name)?.addEventListener('input', render));
        document.querySelectorAll('[data-prep-target]').forEach(button => button.addEventListener('click', () => {
            const target = id(button.dataset.prepTarget);
            if (target) { target.scrollIntoView({ block: 'center' }); target.focus(); }
        }));
        id('prep-open-qr')?.addEventListener('click', () => document.querySelector('[data-target="tab-qr"]')?.click());
        render();
    });
})();
