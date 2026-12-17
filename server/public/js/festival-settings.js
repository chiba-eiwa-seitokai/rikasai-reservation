const festivalDateFormatter = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'short'
});

function formatFestivalDates(value) {
    if (typeof value !== 'string') return [];
    return [...new Set(value.split(',').map(date => date.trim()))].sort()
        .map(date => new Date(date))
        .filter(date => Number.isFinite(date.getTime()))
        .map(date => festivalDateFormatter.format(date));
}

function applyFestivalName(name) {
    if (!name) return;
    for (const element of document.querySelectorAll('[data-festival-name]')) {
        element.textContent = name;
    }
    const title = document.querySelector('title[data-festival-page]');
    if (title) title.textContent = `${title.dataset.festivalPage} - ${name}`;
}

async function loadFestivalName() {
    const initialTitle = document.title;
    try {
        const response = await fetch('/api/festival-settings', { cache: 'no-store' });
        if (!response.ok) return;
        const settings = await response.json();
        if (document.title === initialTitle) applyFestivalName(settings.systemName);
    } catch {
        // 表示名を取得できなくてもページは利用できる。
    }
}

if (document.currentScript.hasAttribute('data-load-festival-name')) loadFestivalName();
