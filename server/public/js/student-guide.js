(function () {
    'use strict';
    const DONE = 'rikasai-student-guide-v1';
    const steps = {
        start: ['新規登録', '初めての方は「新規登録」を押してください。登録済みならログインしてください。'],
        email: ['学校メール', '学校から配布された @biblos.ac.jp のアドレスを、先頭の英字から入力してください。'],
        profile: ['氏名・学年・クラス', '自分の氏名を入力し、現在の学年・クラスを選択してください。'],
        privacy: ['確認とコード送信', 'プライバシーポリシーを読み、同意できる場合にチェックして「認証コードを送信」を押してください。'],
        otp: ['メール認証', '学校メールに届いた6桁のコードを入力して認証してください。'],
        invite: ['招待リンクを作成', 'ゲストの名前を入力し、招待リンクを生成してください。'],
        share: ['招待リンクを共有', 'コピーまたはLINE送信で、作成したリンクを本人に渡してください。'],
        limit: ['招待枠の確認', '利用できる招待枠と発行済みのリンクを確認してください。']
    };
    function selectStep(page, registrationStep, hasCopy, canInvite) {
        if (page === 'loading') return null;
        if (page === 'dashboard') return hasCopy ? 'share' : canInvite ? 'invite' : 'limit';
        if (page === 'otp') return 'otp';
        if (page === 'register') return ['email', 'profile', 'privacy'][registrationStep] || 'email';
        return page === 'login' ? 'start' : null;
    }
    if (typeof module !== 'undefined') module.exports = { selectStep };
    if (typeof document === 'undefined') return;
    const byId = id => document.getElementById(id);
    const visible = el => !!el && el.getClientRects().length > 0;
    let active = false, registrationStep = 0, bubble, anchor, current;
    function remember() { try { localStorage.setItem(DONE, '1'); } catch {} }
    function clear() {
        if (anchor) anchor.classList.remove('student-guide-target');
        if (bubble) bubble.remove();
        anchor = bubble = current = null;
    }
    function stop() { active = false; remember(); clear(); }
    function refresh(scroll = false) {
        if (!active) return;
        const copy = [...document.querySelectorAll('[id^="copy-btn-"]')].find(visible);
        const canInvite = visible(byId('input-guest-name'));
        const page = visible(byId('page-dashboard')) ? 'dashboard'
            : visible(byId('step-loading')) ? 'loading'
            : visible(byId('step-otp')) ? 'otp'
            : visible(byId('form-register')) ? 'register'
            : visible(byId('form-login')) ? 'login' : null;
        const step = selectStep(page, registrationStep, !!copy, canInvite);
        const target = { start: byId('tab-register'), email: byId('reg-email'),
            profile: byId('reg-name'), privacy: byId('reg-privacy-agree'), otp: byId('input-otp'),
            invite: byId('input-guest-name'), share: copy, limit: byId('dash-count-label') }[step];
        if (!visible(target)) { clear(); return; }
        if (current === step && anchor === target && bubble?.isConnected) return;
        clear(); current = step; anchor = target;
        const group = target.closest('.form-group') || target.parentElement;
        anchor.classList.add('student-guide-target');
        bubble = document.createElement('aside');
        bubble.className = 'student-guide-bubble';
        bubble.setAttribute('aria-label', '操作ガイド');
        const title = document.createElement('strong'); title.textContent = `${({ start: '1/7', email: '2/7', profile: '3/7', privacy: '4/7', otp: '5/7', invite: '6/7', share: '7/7', limit: '7/7' })[step]} ${steps[step][0]}`;
        const desc = document.createElement('p'); desc.textContent = steps[step][1]; desc.setAttribute('role', 'status');
        const buttons = document.createElement('div'); buttons.className = 'student-guide-actions';
        const close = document.createElement('button'); close.type = 'button';
        close.textContent = ['share', 'limit'].includes(step) ? '完了' : 'ガイドを閉じる'; close.addEventListener('click', stop);
        buttons.append(close);
        if (step === 'profile' || step === 'privacy') {
            const back = document.createElement('button'); back.type = 'button'; back.textContent = '戻る';
            back.addEventListener('click', () => { registrationStep--; refresh(true); anchor?.focus(); });
            buttons.append(back);
        }
        if (step === 'email' || step === 'profile') {
            const next = document.createElement('button'); next.type = 'button'; next.textContent = '次へ';
            next.addEventListener('click', () => { registrationStep++; refresh(true); anchor?.focus(); });
            buttons.append(next);
        }
        bubble.append(title, desc, buttons);
        group.insertAdjacentElement('afterend', bubble);
        if (scroll) anchor.scrollIntoView({ block: 'center', behavior: 'instant' });
    }
    function start() { active = true; registrationStep = 0; refresh(true); }
    window.StudentGuide = { refresh, stop };
    document.addEventListener('DOMContentLoaded', () => {
        document.querySelectorAll('[data-open-student-guide]').forEach(el => el.addEventListener('click', start));
        byId('tab-login')?.addEventListener('click', () => { if (active) stop(); });
        document.addEventListener('keydown', e => { if (active && e.key === 'Escape') stop(); });
        try { if (!localStorage.getItem(DONE) && !localStorage.getItem('student_token')) start(); } catch {}
    });
})();
