(function () {
    'use strict';
    const id = name => document.getElementById(name);
    const LABEL = { mail_failure:'メール送信失敗', admin_login_failure:'管理者ログイン失敗', otp_failure:'認証コード不一致', duplicate_scan:'重複QR提示', server_error:'サーバーエラー', notification_failure:'外部通知失敗' };
    let fetching = false, heartbeatBusy = false;
    let activeTab = '';
    function token() { try { return localStorage.getItem('jwtToken'); } catch { return null; } }
    async function request(path, options = {}) {
        const auth = token(); if (!auth) throw new Error('not authenticated');
        const response = await fetch(path, { ...options, headers: { Authorization: `Bearer ${auth}`, ...(options.headers || {}) }, cache:'no-store', signal:AbortSignal.timeout(8000) });
        if (!response.ok) throw new Error('request failed');
        return response.json();
    }
    function visible(tab) { return activeTab === tab && document.visibilityState === 'visible' && !!token(); }
    function adminVisible() { return !!activeTab && document.visibilityState === 'visible' && !!token() && !!id('ops-nav-alert'); }
    function time(value) { return value ? new Date(value).toLocaleString('ja-JP', { timeZone:'Asia/Tokyo', hour12:false }) : '—'; }
    function row(values) { const tr = document.createElement('tr'); for (const value of values) { const td = document.createElement('td'); td.textContent = value; tr.append(td); } return tr; }
    function replaceRows(name, rows, empty, colspan) {
        const body = id(name); if (!body) return;
        if (!rows.length) { const el = row([empty]); el.firstChild.colSpan=colspan; rows=[el]; }
        body.replaceChildren(...rows);
    }
    async function refresh() {
        if (!adminVisible() || fetching) return;
        fetching = true;
        try {
            const data = await request('/api/admin/operations');
            if (!adminVisible()) return;
            const alerts=data.signals.filter(s=>s.count>=s.threshold).length;
            id('ops-nav-alert').textContent=alerts ? `要確認 ${alerts}` : '';
            id('ops-updated').textContent = `取得成功 ${time(data.asOf)}（30秒ごとに更新）`;
            id('ops-today').textContent = data.today;
            id('ops-last15').textContent = data.last15;
            id('ops-online').textContent = data.stations.filter(s => s.status === 'online').length;
            id('ops-mail-status').textContent = data.notificationConfigured ? '外部通知先が設定済み（配信成功は保証しません）' : '外部通知先未設定。管理画面で警告を確認してください。';
            replaceRows('ops-stations', data.stations.map(s => row([`受付 ${s.station}`, s.status === 'online' ? '通信中' : '通信途絶・終了の可能性', s.mode === 'manual' ? '手動' : 'QR', time(s.lastSeen)])), 'まだ端末からの稼働信号がありません。', 4);
            replaceRows('ops-signals', data.signals.map(s => row([LABEL[s.type] || s.type, String(s.count), String(s.threshold), s.count >= s.threshold ? '要確認' : '—'])), 'データなし', 4);
            replaceRows('ops-history', data.history.map(s => row([time(s.at), LABEL[s.type] || s.type, String(s.count)])), '警告記録なし', 3);
        } catch { if (adminVisible()) { id('ops-nav-alert').textContent='取得失敗'; id('ops-updated').textContent='監視情報を取得できません。表示されている値は最新ではありません。'; } }
        finally { fetching=false; }
    }
    async function heartbeat() {
        if (!visible('tab-qr') || heartbeatBusy) return;
        const station = Number(id('ops-station-select')?.value);
        if (!Number.isInteger(station) || station < 1 || station > 20) return;
        heartbeatBusy=true;
        try {
            const data=await request('/api/ops/heartbeat', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ station, mode:id('reader-type')?.value === 'manual' ? 'manual' : 'qr' }) });
            if (visible('tab-qr')) id('ops-heartbeat-status').textContent=`端末 ${station} 通信確認 ${time(data.lastSeen)}`;
        } catch { if (visible('tab-qr')) id('ops-heartbeat-status').textContent='通信確認に失敗しました。受付操作はそのまま続けられます。'; }
        finally { heartbeatBusy=false; }
    }
    window.OperationsUI = { tabChanged(tab) { activeTab=tab; refresh(); if(tab==='tab-qr') heartbeat(); } };
    document.addEventListener('DOMContentLoaded', () => {
        const select=id('ops-station-select');
        if(select) for(let n=1;n<=20;n++) { const option=document.createElement('option'); option.value=n; option.textContent=`受付 ${n}`; select.append(option); }
        select?.addEventListener('change', () => { id('ops-heartbeat-status').textContent=select.value ? '通信確認中…' : '未設定（監視しません）'; heartbeat(); });
        id('reader-type')?.addEventListener('change', heartbeat);
        id('ops-refresh')?.addEventListener('click', refresh);
        document.addEventListener('visibilitychange', () => { refresh(); heartbeat(); });
        setInterval(() => { refresh(); heartbeat(); }, 30_000);
    });
})();
