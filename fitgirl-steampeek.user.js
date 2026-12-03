// ==UserScript==
// @name         FitGirl SteamPeek
// @namespace    https://github.com/roko-tech/fitgirl-steampeek
// @version      1.18
// @description  Peek at Steam ratings, trailers, screenshots, and reviews directly on FitGirl pages
// @author       roko-tech
// @license      MIT
// @homepage     https://github.com/roko-tech/fitgirl-steampeek
// @supportURL   https://github.com/roko-tech/fitgirl-steampeek/issues
// @icon         https://store.steampowered.com/favicon.ico
// @updateURL    https://github.com/roko-tech/fitgirl-steampeek/raw/master/fitgirl-steampeek.user.js
// @downloadURL  https://github.com/roko-tech/fitgirl-steampeek/raw/master/fitgirl-steampeek.user.js
// @match        https://fitgirl-repacks.site/*
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @grant        GM_info
// @connect      store.steampowered.com
// @connect      api.steampowered.com
// @connect      cs.rin.ru
// @connect      www.protondb.com
// @require      https://cdn.jsdelivr.net/npm/hls.js@1.5.15/dist/hls.min.js#sha256=a91c218fd92b39c2c929b1a08400bc8e85df34a5d474dece920103a2c51675df
// @run-at       document-end
// ==/UserScript==
(function () {
    'use strict';
    const CONFIG = {
        // Derived from @version so the cache-key namespace can't drift from the release version.
        VERSION: (typeof GM_info !== 'undefined' && GM_info.script?.version) || '1.18',
        CACHE_PREFIX: 'se8:',
        CACHE_EXPIRY_DAYS: 7,
        MAX_COMMENTS: 15,            // reviews per page ("Load more" adds another page)
        PREVIEW_TRAILERS: 3,         // one row of the 3-column grid; "Show all" reveals the rest
        PREVIEW_SHOTS: 6,            // two rows
        MAX_CHIPS: 300,              // list-page rating chips kept in their own store
        CHIP_TTL_HOURS: 24,
        MAX_GENRES: 4,
        MAX_CACHE_ENTRIES: 50,
        MAX_PICKER: 6,
        MAX_RECENT: 8,
        OBSERVER_TIMEOUT: 15000
    };
    // ==================== RESOLVER (pure, testable) ====================
    const Resolver = {
        // Tier-0: a Steam CDN URL whose path encodes the GAME's appid (not a movie's).
        // Movie thumbnails use a per-movie ID under steam/apps/<movieId>/<hash>/movie_*.jpg;
        // game-level assets use the real appid under the known prefixes below.
        APPID_RE: /(?:steamstatic\.com|steamcdn-a\.akamaihd\.net)[^"'\s]*?(?:store_trailers\/(\d+)\/|steam\/apps\/(\d+)\/(?:ss_|header|library_|extras\/|capsule_|page_bg))/i,
        appIdFromHtml(html) {
            const m = String(html).match(this.APPID_RE);
            return m ? (m[1] || m[2]) : null;
        },
        titleFromPath(pathname) {
            let path = pathname;
            try { path = decodeURIComponent(path); } catch { /* keep encoded form */ }
            return path.replace(/^\/|\/$/g, '').replace(/-/g, ' ').trim();
        },
        // Archive/search/pagination paths must not be treated as game pages even
        // when they happen to contain exactly one article.
        isListPath(pathname, search) {
            return /^\/(tag|category|page|author)\//.test(pathname)
                || new URLSearchParams(search).has('s');
        },
        // Lowercased words; apostrophes and accents dropped so "Assassin's" / "Ragnarök" match
        // the slugs "assassins" / "ragnarok".
        words(s) {
            // NFD, not NFKD: NFKD turns "™" into "TM", gluing "FC™" into "fctm".
            return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
                .replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
        },
        // Trailing slug words that only name an edition, never a different game.
        EDITION_WORDS: new Set(['edition', 'deluxe', 'ultimate', 'complete', 'goty', 'game', 'of', 'the', 'year',
            'definitive', 'gold', 'premium', 'collectors', 'digital', 'enhanced', 'special', 'standard',
            'extended', 'directors', 'cut', 'bundle', 'remastered', 'pack']),
        // How surely a search hit is the post's game: 3 same name, 2 same name as the title's
        // core (an edition/version tail dropped), 1 the hit's name is the core plus edition words
        // only, 0 no match (a hit merely CONTAINING the title is usually a DLC or another game).
        matchScore(name, title) {
            const t = this.words(title), n = this.words(name);
            if (!t.length || !n.length) return 0;
            if (n.join('') === t.join('')) return 3;
            // Shortest core left after dropping a tail of edition words, optionally ending in a
            // version ("… game of the year edition", "… v1 0"); the core must keep a real word.
            let core = t;
            for (let k = t.length - 1; k >= 1; k--) {
                const tail = t.slice(k), i = tail.findIndex(w => !this.EDITION_WORDS.has(w));
                const droppable = i === -1 || /^v\d|^build$/.test(tail[i]);
                if (droppable && t.slice(0, k).some(w => !this.EDITION_WORDS.has(w))) core = t.slice(0, k);
            }
            if (core !== t && n.join('') === core.join('')) return 2;
            // "Hades" must not become "Hades II", nor "Dying Light" "Dying Light: The Beast".
            return core.every((w, i) => n[i] === w)
                && n.slice(core.length).every(w => this.EDITION_WORDS.has(w)) ? 1 : 0;
        },
        // Only a confident hit, else null: for games not on Steam the fuzzy search returns
        // look-alike DLC, and no card (plus the picker) beats a confidently wrong one.
        pickSearchResult(items, title) {
            let best = null, bestScore = 0;
            for (const it of items || []) {
                const s = this.matchScore(it.name, title);
                if (s > bestScore || (s && s === bestScore && it.name.length < best.name.length)) { best = it; bestScore = s; }
            }
            return best;
        },
        // Console recompiles/emulated releases are not on Steam.
        isConsolePort(postTitle) {
            return /\b(recompiled?|emulated|emulators?)\b/i.test(postTitle || '');
        },
        // Digest/upcoming posts list many games; resolving one Steam game for them is noise.
        isNonGamePost(pathname, articleClass) {
            return /\bcategory-updates-digest\b/.test(articleClass || '')
                || /^\/(upcoming-repacks|updates-digest)/.test(pathname);
        },
        // A DLC/soundtrack's base game (appdetails data), or null when it is the game itself.
        baseAppId(d) {
            const id = (d?.type === 'dlc' || d?.type === 'music') && String(d.fullgame?.appid ?? '');
            return id && /^\d+$/.test(id) && id !== String(d.steam_appid) ? id : null;
        },
        appIdFromManualValue(value) {
            const m = String(value).match(/\/app\/(\d+)/) || String(value).trim().match(/^(\d+)$/);
            return m ? m[1] : null;
        }
    };
    // ==================== FORMATTING (pure, testable) ====================
    const BB_TAG = /\[\/?(?:h[1-6]|b|i|u|s|strike|spoiler|noparse|hr|url|list|olist|quote|code|table|tr|th|td|img|previewyoutube)(?:=[^\]]*)?\]/gi;
    const Fmt = {
        // Attribute-safe: quotes are escaped too, so values may sit inside "..." attributes.
        escHtml(s) {
            if (!s) return '';
            return String(s).replace(/[&<>"']/g, c => (
                { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
            ));
        },
        STARS: {
            'Overwhelmingly Positive': '★★★★★',
            'Very Positive':           '★★★★½',
            'Positive':                '★★★★☆',
            'Mostly Positive':         '★★★½☆',
            'Mixed':                   '★★★☆☆',
            'Mostly Negative':         '★★☆☆☆',
            'Negative':                '★½☆☆☆',
            'Very Negative':           '★☆☆☆☆',
            'Overwhelmingly Negative': '☆☆☆☆☆'
        },
        // Exact lookup: substring matching made "Mostly Positive" hit "Positive" first.
        ratingStars(desc) { return this.STARS[String(desc || '').trim()] || '☆☆☆☆☆'; },
        // Steam's verdict for a positive/total count: the store's thresholds, with the % floored
        // as the store shows it (333 reviews at 94.9% read "94%"). Under 10 reviews: no verdict.
        verdict(pos, total) {
            if (!(total >= 10) || !(pos >= 0)) return null;
            const pct = Math.floor(pos / total * 100);
            const desc = pct >= 80 ? (pct >= 95 && total >= 500 ? 'Overwhelmingly Positive' : total >= 50 ? 'Very Positive' : 'Positive')
                : pct >= 70 ? 'Mostly Positive' : pct >= 40 ? 'Mixed' : pct >= 20 ? 'Mostly Negative'
                : total >= 500 ? 'Overwhelmingly Negative' : total >= 50 ? 'Very Negative' : 'Negative';
            return { desc, pct };
        },
        // Steam review BBCode → one-line plain text (collapsed previews; spoilers stay hidden).
        bbcodeToText(s) {
            return String(s || '').replace(/\[spoiler\][\s\S]*?\[\/spoiler\]/gi, ' (spoiler) ').replace(/\[\*\]/g, ' • ').replace(BB_TAG, ' ').replace(/\s+/g, ' ').trim();
        },
        // Steam review BBCode → safe HTML subset (expanded view; shown with white-space:pre-line).
        // Escapes first, then only emits fixed tags, so review text can't inject markup.
        bbcodeToHtml(s) {
            return this.escHtml(String(s || '').trim())
                .replace(/\[(b|i|u|s)\]/gi, (_, t) => `<${t.toLowerCase()}>`).replace(/\[\/(b|i|u|s)\]/gi, (_, t) => `</${t.toLowerCase()}>`)
                .replace(/\[strike\]/gi, '<s>').replace(/\[\/strike\]/gi, '</s>')
                .replace(/\[h[1-6]\]/gi, '<b>').replace(/\[\/h[1-6]\]/gi, '</b>')
                .replace(/\[spoiler\]/gi, '<span class="se-spoiler" title="Spoiler">').replace(/\[\/spoiler\]/gi, '</span>')
                .replace(/\s*\[\*\]/g, '\n• ')   // one list item per line
                .replace(BB_TAG, '')
                .replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim(); // stripped tags leave blank runs
        }
    };
    // Node test hook: export the pure logic and bail before any DOM/storage access.
    if (typeof document === 'undefined') {
        if (typeof module !== 'undefined') module.exports = { Resolver, Fmt };
        return;
    }
    const DARK = {
        bg0: '#0d1117', bg1: '#161b22', bg2: '#21262d',
        txt: '#e6edf3', txt2: '#8b949e', txt3: '#6e7681',
        border: '#30363d',
        accent: '#66c0f4', accentDark: '#1b2838',
        green: '#3fb950', yellow: '#d29922', red: '#f85149', purple: '#bc8cff'
    };
    const LIGHT = {
        bg0: '#ffffff', bg1: '#f6f8fa', bg2: '#eaeef2',
        txt: '#1f2328', txt2: '#656d76', txt3: '#8b949e',
        border: '#d0d7de',
        accent: '#0969da', accentDark: '#ddf4ff',
        green: '#1a7f37', yellow: '#9a6700', red: '#cf222e', purple: '#8250df'
    };
    // ==================== THEME ====================
    const THEME_KEY = 'se-theme-pref';
    function getThemePref() { return localStorage.getItem(THEME_KEY) || 'auto'; }
    function setThemePref(v) { localStorage.setItem(THEME_KEY, v); }
    // ==================== SETTINGS ====================
    const SETTINGS_KEY = 'se-settings';
    const SETTINGS_DEFAULTS = {
        showCompat: true, showFeaturePills: true, showBlurb: true, showPcgw: true, showRecent: true, showListChips: true,
        defaultMediaTab: 'trailers', defaultReviewSort: 'helpful', collapseByDefault: false
    };
    const Settings = {
        _cache: null,
        all() {
            if (!this._cache) {
                let stored = {};
                try { stored = JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch {}
                this._cache = { ...SETTINGS_DEFAULTS, ...stored };
            }
            return this._cache;
        },
        get(k) { return this.all()[k]; },
        set(k, v) {
            this._cache = { ...this.all(), [k]: v };
            try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this._cache)); } catch {}
        }
    };
    const SETTINGS_UI = [
        { key: 'theme',            label: 'Theme',                              type: 'select', options: ['auto', 'light', 'dark'], proxy: true },
        { key: 'showCompat',       label: 'ProtonDB / Steam Deck pills',        type: 'toggle' },
        { key: 'showFeaturePills', label: 'Platform / controller / DLC pills',  type: 'toggle' },
        { key: 'showBlurb',        label: 'Game description',                   type: 'toggle' },
        { key: 'showPcgw',         label: 'PCGamingWiki / SteamDB links',       type: 'toggle' },
        { key: 'showRecent',       label: 'Recently viewed list',               type: 'toggle' },
        { key: 'showListChips',    label: 'Rating chips on list pages',         type: 'toggle' },
        { key: 'defaultMediaTab',  label: 'Default tab',                        type: 'select', options: ['trailers', 'screenshots', 'reviews', 'sysreq'] },
        { key: 'defaultReviewSort',label: 'Default review sort',                type: 'select', options: ['helpful', 'recent'] },
        { key: 'collapseByDefault',label: 'Start collapsed (on reload)',        type: 'toggle' }
    ];
    // ==================== MANUAL OVERRIDES ====================
    // "Wrong game?" picks live outside the versioned 7-day cache, so Refresh, expiry and
    // script updates can't silently bring the wrong game back.
    const OVERRIDES_KEY = 'se-overrides';
    const Overrides = {
        all() {
            const raw = localStorage.getItem(OVERRIDES_KEY);
            if (raw === null) return this._migrate();
            try { return JSON.parse(raw) || {}; } catch { return {}; }
        },
        get(path) { return this.all()[path] || null; },
        set(path, id) { // falsy id = back to auto-detect
            const o = this.all();
            if (id) o[path] = String(id); else delete o[path];
            try { localStorage.setItem(OVERRIDES_KEY, JSON.stringify(o)); } catch {}
        },
        // One-time carry-over of picks that older versions stored inside cache entries.
        _migrate() {
            const o = {};
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (!k || !k.startsWith(CONFIG.CACHE_PREFIX)) continue;
                try {
                    const d = JSON.parse(localStorage.getItem(k))?.data;
                    const id = d?.manual && Resolver.appIdFromManualValue(d.steamUrl);
                    const path = k.slice(k.indexOf(':', CONFIG.CACHE_PREFIX.length) + 1);
                    if (id && path.startsWith('/')) o[path] = id;
                } catch { /* unreadable entry — skip */ }
            }
            try { localStorage.setItem(OVERRIDES_KEY, JSON.stringify(o)); } catch {}
            return o;
        }
    };
    // ==================== RECENTLY VIEWED ====================
    // Its own newest-first list (one row per page), so it is ordered by last view and
    // survives cache expiry and version bumps without duplicates.
    const RECENT_KEY = 'se-recent';
    const Recent = {
        list() {
            try { const l = JSON.parse(localStorage.getItem(RECENT_KEY)); if (Array.isArray(l)) return l; } catch {}
            return this._seedFromCache();
        },
        touch(path, name, desc) {
            const l = this.list().filter(r => r.path !== path);
            l.unshift({ path, name, desc: desc || '' });
            // +1: the current page is listed but never shown on itself.
            try { localStorage.setItem(RECENT_KEY, JSON.stringify(l.slice(0, CONFIG.MAX_RECENT + 1))); } catch {}
        },
        // Before the list exists, rebuild it from cache entries (any version), newest per path.
        _seedFromCache() {
            const byPath = new Map();
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (!k || !k.startsWith(CONFIG.CACHE_PREFIX)) continue;
                const path = k.slice(k.indexOf(':', CONFIG.CACHE_PREFIX.length) + 1);
                if (!path.startsWith('/')) continue;
                try {
                    const d = JSON.parse(localStorage.getItem(k));
                    const name = d?.data?.detailsData?.name;
                    const ts = d.ts || '';
                    if (name && (byPath.get(path)?.ts || '') <= ts) {
                        byPath.set(path, { path, name, desc: d.data.ratingData?.review_score_desc || '', ts });
                    }
                } catch { /* unreadable entry — skip */ }
            }
            return [...byPath.values()].sort((a, b) => b.ts.localeCompare(a.ts)).map(({ ts, ...r }) => r);
        }
    };
    // ==================== LIST-PAGE CHIP STORE ====================
    // Per post path: { id, desc, pct, n, ts }. The resolved app id (DLC already mapped to its
    // base game) is kept for good; the rating is refetched after CHIP_TTL_HOURS.
    const CHIPS_KEY = 'se-chips';
    const ChipStore = {
        all() { try { return JSON.parse(localStorage.getItem(CHIPS_KEY)) || {}; } catch { return {}; } },
        get(path) { return this.all()[path] || null; },
        // Fresh = a rating, or a known "no chip" (not public / no reviews), younger than the TTL.
        fresh(rec) { return !!(rec?.desc || rec?.none) && Date.now() - (rec.ts || 0) < CONFIG.CHIP_TTL_HOURS * 3600e3; },
        remove(path) {
            const o = this.all();
            if (!(path in o)) return;
            delete o[path];
            try { localStorage.setItem(CHIPS_KEY, JSON.stringify(o)); } catch {}
        },
        set(path, rec) {
            const o = this.all();
            o[path] = rec;
            const keys = Object.keys(o);
            if (keys.length > CONFIG.MAX_CHIPS) {
                keys.sort((a, b) => (o[a].ts || 0) - (o[b].ts || 0))
                    .slice(0, keys.length - CONFIG.MAX_CHIPS).forEach(k => delete o[k]);
            }
            try { localStorage.setItem(CHIPS_KEY, JSON.stringify(o)); } catch {}
        }
    };
    function detectTheme() {
        const contentEl = document.querySelector('.entry-content, .post-content, article, .site-content, main, #content')
                       || document.body;
        let el = contentEl;
        while (el) {
            const bg = getComputedStyle(el).backgroundColor;
            if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
                const match = bg.match(/\d+/g);
                if (match) {
                    const brightness = (parseInt(match[0]) + parseInt(match[1]) + parseInt(match[2])) / 3;
                    return brightness > 127 ? 'light' : 'dark';
                }
            }
            el = el.parentElement;
        }
        return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    function resolveTheme() {
        const pref = getThemePref();
        return pref === 'auto' ? detectTheme() : pref;
    }
    let C = resolveTheme() === 'light' ? LIGHT : DARK;
    // Rating tone → color for the current theme (Utils.ratingTone names the tone).
    function toneColors() { return { none: C.txt3, good: C.green, fair: '#7bc96f', mixed: C.yellow, bad: C.red }; }
    // ==================== DYNAMIC STYLES ====================
    let styleEl = null;
    function injectStyles() {
        if (styleEl) styleEl.remove();
        styleEl = Object.assign(document.createElement('style'), { textContent: buildCSS() });
        document.head.appendChild(styleEl);
    }
    function buildCSS() {
        return `
            #se-card {
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
                font-size: 13px;
                color: ${C.txt};
            }
            #se-card * { box-sizing: border-box; }
            #se-card a  { color: ${C.accent}; }
            @keyframes se-spin { to { transform: rotate(360deg); } }
            @keyframes se-in   { from { opacity:0; transform:translateY(6px); } to { opacity:1; transform:none; } }
            @keyframes se-shimmer {
                0%   { background-position: -200% 0; }
                100% { background-position: 200% 0; }
            }
            .se-spinner {
                display: inline-block;
                width: 13px; height: 13px;
                border: 2px solid ${C.border};
                border-top-color: ${C.accent};
                border-radius: 50%;
                animation: se-spin .8s linear infinite;
                vertical-align: middle;
                margin-right: 6px;
            }
            .se-skeleton {
                background: linear-gradient(90deg, ${C.bg2} 25%, ${C.border} 50%, ${C.bg2} 75%);
                background-size: 200% 100%;
                animation: se-shimmer 1.5s ease infinite;
                border-radius: 6px;
            }
            /* Host isolation: the site's button rules (uppercase Lato, 10px 30px padding, green
               :hover/:focus) outrank bare class selectors, so ours are scoped under #se-card /
               .se-lightbox to win on specificity. */
            #se-card button, .se-lightbox button {
                font-family: inherit; text-transform: none; letter-spacing: normal;
                text-shadow: none; box-shadow: none; vertical-align: middle;
            }
            #se-card button:focus-visible, #se-card .se-img-card:focus-visible, #se-card .rv-text:focus-visible {
                outline: 2px solid ${C.accent}; outline-offset: 2px;
            }
            .se-lightbox button:focus-visible { outline: 2px solid ${DARK.accent}; outline-offset: 2px; }
            #se-card .se-tab {
                padding: 4px 11px;
                background: ${C.bg2};
                color: ${C.txt2};
                border: 1px solid ${C.border};
                border-radius: 5px;
                cursor: pointer;
                font-size: 12px;
                font-weight: 600;
                transition: .2s;
            }
            #se-card .se-tab:hover  { color: ${C.txt}; border-color: ${C.accent}; }
            #se-card .se-tab.active { background: ${C.accentDark}; color: ${C.accent}; border-color: ${C.accent}; }
            .se-spoiler { background: ${C.txt2}; color: transparent; border-radius: 3px; cursor: help; }
            .se-spoiler:hover { background: none; color: inherit; }
            .se-img-card {
                border-radius: 6px;
                overflow: hidden;
                cursor: pointer;
                border: 1px solid ${C.border};
                transition: .2s;
            }
            .se-img-card:hover { border-color: ${C.accent}; transform: scale(1.03); }
            /* Media grids: 3 columns, extra tiles hidden until "Show all" (a swipe strip on phones). */
            #se-card .se-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
            #se-card .se-grid.se-collapsed > .se-extra { display: none; }
            #se-card .se-show-all { margin-top: 8px; }
            #se-card a.se-genre-pill { text-decoration: none; cursor: pointer; }
            #se-card a.se-genre-pill:hover { background: ${C.border}; }
            /* List-page rating chips sit in the host's .entry-meta, outside #se-card, so the
               host's link/meta rules (uppercase, gray, underline) are overridden explicitly. */
            a.se-chip {
                display: inline-flex; align-items: center; gap: 4px; margin-right: 10px;
                padding: 1px 7px; border-radius: 10px; border: 1px solid; vertical-align: middle;
                font: 600 11px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif !important;
                text-transform: none !important; letter-spacing: normal !important;
                text-decoration: none !important; white-space: nowrap;
            }
            a.se-chip:hover { background: ${C.bg2}; }
            a.se-chip .se-chip-stars { color: #ffd700; letter-spacing: 1px; }
            ${Object.entries(toneColors()).map(([t, c]) => `a.se-chip--${t} { color: ${c} !important; border-color: ${c}88; }`).join('\n            ')}
            .se-review {
                padding: 10px 12px;
                border-radius: 8px;
                background: ${C.bg1};
                border-left: 3px solid;
                margin-bottom: 8px;
                animation: se-in .25s ease;
            }
            .se-review:hover { background: ${C.bg2}; }
            .se-panel { transition: opacity .2s ease; }
            .se-genre-pill {
                display: inline-block;
                padding: 2px 8px;
                border-radius: 10px;
                font-size: 11px;
                font-weight: 600;
                background: ${C.bg2};
                color: ${C.txt2};
                border: 1px solid ${C.border};
            }
            .se-lightbox {
                position: fixed; inset: 0; z-index: 99999;
                background: rgba(0,0,0,.92);
                display: flex; align-items: center; justify-content: center;
                animation: se-in .2s ease; cursor: pointer;
            }
            .se-lightbox img {
                max-width: 92vw; max-height: 90vh; object-fit: contain;
                border-radius: 6px; cursor: default; animation: se-in .25s ease;
            }
            /* The overlay is always black, so its controls always use the DARK palette. */
            .se-lightbox .se-lb-btn {
                position: absolute; top: 50%; transform: translateY(-50%);
                background: rgba(22,27,34,.85); color: ${DARK.txt};
                border: 1px solid ${DARK.border}; border-radius: 50%; padding: 0;
                width: 40px; height: 40px; font-size: 20px; cursor: pointer;
                display: flex; align-items: center; justify-content: center; transition: .2s;
            }
            .se-lightbox .se-lb-btn:hover { background: ${DARK.bg2}; border-color: ${DARK.accent}; color: ${DARK.accent}; }
            .se-lightbox .se-lb-close {
                position: absolute; top: 16px; right: 20px;
                background: rgba(22,27,34,.85); color: ${DARK.txt};
                border: 1px solid ${DARK.border}; border-radius: 50%; padding: 0;
                width: 36px; height: 36px; font-size: 18px; cursor: pointer;
                display: flex; align-items: center; justify-content: center; transition: .2s;
            }
            .se-lightbox .se-lb-close:hover { background: ${DARK.bg2}; border-color: ${DARK.red}; color: ${DARK.red}; }
            .se-lb-counter {
                position: absolute; bottom: 20px; left: 50%; transform: translateX(-50%);
                font-size: 13px; color: ${DARK.txt2};
                background: rgba(22,27,34,.85); padding: 4px 14px;
                border-radius: 20px; border: 1px solid ${DARK.border};
            }
            #se-card .se-theme-btn {
                background: none; border: none; color: ${C.txt2};
                cursor: pointer; font-size: 14px; padding: 2px 7px;
                border-radius: 4px; line-height: 1; transition: .2s;
            }
            #se-card .se-theme-btn:hover { color: ${C.accent}; }
            #se-card::-webkit-scrollbar       { width: 4px; }
            #se-card::-webkit-scrollbar-thumb { background: ${C.accent}; border-radius: 2px; }
            @media (max-width: 480px) {
                #se-toggle, #se-refresh, .se-theme-btn { font-size: 18px !important; padding: 7px 10px !important; }
                #se-card .se-tab { padding: 6px 12px; }
                #se-card .se-grid { display: flex; overflow-x: auto; scroll-snap-type: x mandatory; padding-bottom: 6px; }
                #se-card .se-grid > * { flex: 0 0 72%; scroll-snap-align: start; }
                #se-card .se-grid.se-collapsed > .se-extra { display: block; }
                #se-card .se-show-all { display: none; }
                .se-lightbox .se-lb-btn   { width: 48px; height: 48px; }
                .se-lightbox .se-lb-close { width: 44px; height: 44px; }
            }
            @media (prefers-reduced-motion: reduce) {
                .se-spinner   { animation: none; border-top-color: ${C.txt2}; }
                .se-skeleton  { animation: none; background: ${C.bg2}; }
                .se-review,
                .se-lightbox,
                .se-lightbox img { animation: none; }
                #se-card *    { transition: none !important; }
            }
        `;
    }
    injectStyles();
    // ==================== UTILS ====================
    const Utils = {
        cKey(k) { return CONFIG.CACHE_PREFIX + `v${CONFIG.VERSION}:` + k; },
        getCache(key) {
            try {
                const d = JSON.parse(localStorage.getItem(this.cKey(key)));
                if (!d) return null;
                const exp = new Date(d.ts);
                exp.setDate(exp.getDate() + CONFIG.CACHE_EXPIRY_DAYS);
                if (new Date() > exp) { localStorage.removeItem(this.cKey(key)); return null; }
                return d.data;
            } catch { return null; }
        },
        setCache(key, data) {
            this._evictIfOverLimit();
            try {
                localStorage.setItem(this.cKey(key), JSON.stringify({ data, ts: new Date().toISOString() }));
            } catch {
                this._evictOldest();
                try {
                    localStorage.setItem(this.cKey(key), JSON.stringify({ data, ts: new Date().toISOString() }));
                } catch {}
            }
        },
        clearCache(key) { localStorage.removeItem(this.cKey(key)); },
        _listEntries() {
            const entries = [];
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.startsWith(CONFIG.CACHE_PREFIX)) {
                    try {
                        const d = JSON.parse(localStorage.getItem(k));
                        entries.push({ key: k, ts: d.ts || '' });
                    } catch { entries.push({ key: k, ts: '' }); }
                }
            }
            return entries;
        },
        _evictIfOverLimit() {
            const entries = this._listEntries();
            if (entries.length < CONFIG.MAX_CACHE_ENTRIES) return;
            entries.sort((a, b) => a.ts.localeCompare(b.ts));
            const toRemove = entries.length - CONFIG.MAX_CACHE_ENTRIES + 1; // make room for one more
            for (let i = 0; i < toRemove; i++) localStorage.removeItem(entries[i].key);
        },
        _evictOldest() {
            const entries = this._listEntries();
            entries.sort((a, b) => a.ts.localeCompare(b.ts));
            const toRemove = Math.max(1, entries.length - CONFIG.MAX_CACHE_ENTRIES);
            for (let i = 0; i < toRemove; i++) localStorage.removeItem(entries[i].key);
        },
        escHtml(s) { return Fmt.escHtml(s); },
        forceHttps(url) {
            return url ? url.replace(/^http:\/\//i, 'https://') : '';
        },
        formatMins(m) {
            if (m < 60) return `${m}m`;
            const h = Math.floor(m / 60);
            return h < 1000 ? `${h}h` : `${(h / 1000).toFixed(1)}k h`;
        },
        formatDate(ts) {
            const d = Math.floor((Date.now() - ts * 1000) / 86400000);
            if (d <= 0) return 'Today';
            if (d === 1) return '1d ago';
            if (d < 7) return `${d}d ago`;
            if (d < 30) return `${Math.floor(d / 7)}w ago`;
            if (d < 365) return `${Math.floor(d / 30)}mo ago`;
            return `${Math.floor(d / 365)}y ago`;
        },
        ratingStars(desc) { return Fmt.ratingStars(desc); },
        // Named tones (not colors) so list-page chips can be recolored by CSS on a theme change.
        ratingTone(desc) {
            // "No user reviews" / "3 user reviews": too few for a verdict — neutral, not red.
            if (!desc || /user reviews/i.test(desc)) return 'none';
            if (desc.includes('Overwhelmingly Positive') || desc.includes('Very Positive')) return 'good';
            if (desc.includes('Positive')) return 'fair';
            if (desc.includes('Mixed')) return 'mixed';
            return 'bad';
        },
        ratingColor(desc) { return toneColors()[this.ratingTone(desc)]; },
        metacriticColor(score) {
            if (score >= 75) return '#6c3';
            if (score >= 50) return '#fc3';
            return '#f33';
        }
    };
    // ==================== API ====================
    const API = {
        req(cfg) {
            return new Promise((res, rej) => GM_xmlhttpRequest({
                ...cfg,
                timeout: 15000,
                onload:    r => (r.status >= 200 && r.status < 300) ? res(r) : rej(new Error(`HTTP ${r.status}`)),
                onerror:   () => rej(new Error('Network error')), // GM passes a response object, not an Error
                ontimeout: () => rej(new Error('Request timed out'))
            }));
        },
        async csrin(url) {
            return this.req({
                method: 'GET', url, anonymous: false,
                headers: { 'Referer': 'https://cs.rin.ru/', 'User-Agent': navigator.userAgent }
            });
        },
        async appDetails(id) {
            const r = await this.req({ method: 'GET', url: `https://store.steampowered.com/api/appdetails?appids=${id}&l=en` });
            return JSON.parse(r.responseText);
        },
        async reviews(id, n = CONFIG.MAX_COMMENTS, opts = {}) {
            // Valve retired store.steampowered.com/appreviews on 2026-10-22 (now 302s to the homepage);
            // GetAppReviews is the keyless replacement. Enums verified 2026-10-28:
            // filter 0=helpful 1=recent · review_type 0=all 1=positive 2=negative · purchase_type 1=all.
            const filter = opts.filter === 'recent' ? 1 : 0;
            const reviewType = opts.review_type === 'positive' ? 1 : opts.review_type === 'negative' ? 2 : 0;
            const cursor = opts.cursor ? `&cursor=${encodeURIComponent(opts.cursor)}` : '';
            const r = await this.req({ method: 'GET', url: `https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/?appid=${id}&filter=${filter}&review_type=${reviewType}&purchase_type=1&languages%5B0%5D=english&num_per_page=${n}${cursor}` });
            return JSON.parse(r.responseText).response || {};
        },
        // Steam's "Recent Reviews" counts: last 30 days, all languages, Steam purchasers
        // (purchase_type=0). That scope reproduces the store's own count (verified 2026-12-03).
        async recentReviews(id) {
            const count = async type => {
                const r = await this.req({ method: 'GET', url: `https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/?appid=${id}&filter=0&day_range=30&review_type=${type}&purchase_type=0&languages%5B0%5D=all&num_per_page=1` });
                const res = JSON.parse(r.responseText).response;
                // With none in 30 days Steam silently widens the window (90 days, then all-time)
                // and reports it in day_range_used: a widened count means 0 recent reviews.
                if (!Number.isFinite(res?.total_matching)) return undefined;
                return res.day_range_used === 30 ? res.total_matching : 0;
            };
            const [total, pos] = await Promise.all([count(0), count(1)]);
            return Number.isFinite(total) && Number.isFinite(pos) ? { total, pos } : null;
        },
        // ~10 KB instead of ~25 KB: enough to tell a DLC/soundtrack from its base game.
        async appBasics(id) {
            const r = await this.req({ method: 'GET', url: `https://store.steampowered.com/api/appdetails?appids=${id}&filters=basic` });
            return JSON.parse(r.responseText)?.[id]?.data || null;
        },
        async steamSearch(title) {
            // cc is mandatory: without it storesearch returns zero results (verified 2026-07-02).
            const r = await this.req({ method: 'GET', url: `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(title)}&l=en&cc=US` });
            return JSON.parse(r.responseText);
        },
        async deckCompat(id) {
            const r = await this.req({ method: 'GET', url: `https://store.steampowered.com/saleaction/ajaxgetdeckappcompatibilityreport?nAppID=${id}&l=english` });
            return JSON.parse(r.responseText);
        },
        async protonDb(id) {
            const r = await this.req({ method: 'GET', url: `https://www.protondb.com/api/v1/reports/summaries/${id}.json` });
            return JSON.parse(r.responseText);
        }
    };
    // ==================== MAIN CLASS ====================
    class SteamCard {
        constructor() {
            this.path       = location.pathname;
            this.link       = null;
            this.anchor     = null;
            this.appId      = null;
            this._reviews   = null;
            this._reviewsCursor = null;
            this._collapsed = (() => {
                if (Settings.get('collapseByDefault')) return true; // the setting wins on every load
                return localStorage.getItem('se-collapsed') === '1';
            })();
            this._settingsOpen = false;
            this._reviewsReady = null;
            this._reviewsResolve = null;
            this._screenshotUrls = [];
            this._cachedRating  = null;
            this._cachedReviews = null;
            this._cachedDetails = null;
            this._ratingForCache  = null;
            this._reviewsForCache = null;
            this._detailsForCache = null;
            this._cachedCompat    = null;
            this._compatForCache  = null;
            this._gen = 0;
        }
        init() {
            this._findAnchor(({ csrin, anchor }) => {
                this.link   = csrin || null;
                this.anchor = anchor;
                this._build();
                this._load();
            });
        }
        // ── DOM watcher ─────────────────────────────────────────────────────
        _findAnchor(cb) {
            const find = () => {
                const csrin = [...document.querySelectorAll('a[href*="cs.rin.ru"]')]
                    .find(a => /discussion|cs\.rin\.ru/i.test(a.textContent));
                const anchor = csrin
                    || document.querySelector('.entry-content')
                    || document.querySelector('article.post');
                return anchor ? { csrin: csrin || null, anchor } : null;
            };
            const result = find();
            if (result) { cb(result); return; }
            const tid = setTimeout(() => {
                obs.disconnect();
                console.warn('[SE] Timed out finding a card anchor');
            }, CONFIG.OBSERVER_TIMEOUT);
            const obs = new MutationObserver(() => {
                const r = find();
                if (r) { clearTimeout(tid); obs.disconnect(); cb(r); }
            });
            obs.observe(document.body, { childList: true, subtree: true });
        }
        // ── Card shell ──────────────────────────────────────────────────────
        _build() {
            const card = document.createElement('div');
            card.id = 'se-card';
            card.style.cssText = `
                border: 1px solid ${C.border};
                border-radius: 10px;
                margin: 14px 0;
                max-width: 680px;
                background: ${C.bg1};
                overflow: hidden;
                animation: se-in .3s ease;
            `;
            card.insertAdjacentHTML('afterbegin',
                `<div style="height:2px;background:linear-gradient(90deg,${C.accent},${C.purple},${C.accent});"></div>`
            );
            const pref = getThemePref();
            const themeIcon = pref === 'auto' ? '◐' : pref === 'light' ? '☀' : '🌙';
            const themeTitle = pref === 'auto' ? 'Theme: Auto' : pref === 'light' ? 'Theme: Light' : 'Theme: Dark';
            const hdr = document.createElement('div');
            hdr.style.cssText = `
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 9px 14px;
                border-bottom: 1px solid ${C.border};
            `;
            hdr.innerHTML = `
                <span style="font-weight:700;font-size:14px;color:${C.accent};display:flex;align-items:center;gap:7px;">
                    <svg width="15" height="15" viewBox="0 0 24 24">
                        <circle cx="12" cy="12" r="10" fill="none" stroke="${C.accent}" stroke-width="2"/>
                        <circle cx="12" cy="12" r="4"  fill="${C.accent}"/>
                    </svg>
                    Steam Info
                    <span id="se-badge" style="font-size:10px;padding:1px 6px;border-radius:4px;font-weight:600;"></span>
                </span>
                <div style="display:flex;gap:4px;">
                    <button id="se-settings" title="Settings"
                        class="se-theme-btn">⚙</button>
                    <button id="se-theme"  title="${themeTitle}"
                        class="se-theme-btn">${themeIcon}</button>
                    <button id="se-toggle"  title="Collapse"
                        style="background:none;border:none;color:${C.txt2};cursor:pointer;font-size:15px;padding:2px 7px;border-radius:4px;line-height:1;">▾</button>
                    <button id="se-refresh" title="Refresh"
                        style="background:none;border:none;color:${C.txt2};cursor:pointer;font-size:15px;padding:2px 7px;border-radius:4px;line-height:1;">⟳</button>
                </div>
            `;
            const body = document.createElement('div');
            body.id = 'se-body';
            body.style.cssText = 'padding:12px 14px;';
            const settingsPanel = document.createElement('div');
            settingsPanel.id = 'se-settings-panel';
            settingsPanel.style.cssText = `display:${this._settingsOpen ? 'block' : 'none'};padding:11px 14px;border-bottom:1px solid ${C.border};background:${C.bg0};`;
            this._renderSettingsPanel(settingsPanel);
            card.appendChild(hdr);
            card.appendChild(settingsPanel);
            card.appendChild(body);
            hdr.querySelector('#se-settings').onclick = () => {
                this._settingsOpen = !this._settingsOpen;
                settingsPanel.style.display = this._settingsOpen ? 'block' : 'none';
            };
            hdr.querySelector('#se-toggle').onclick = () => {
                this._collapsed = !this._collapsed;
                body.style.display = this._collapsed ? 'none' : 'block';
                hdr.querySelector('#se-toggle').textContent = this._collapsed ? '▸' : '▾';
                localStorage.setItem('se-collapsed', this._collapsed ? '1' : '0');
            };
            if (this._collapsed) {
                body.style.display = 'none';
                hdr.querySelector('#se-toggle').textContent = '▸';
            }
            hdr.querySelector('#se-refresh').onclick = () => this._refresh();
            hdr.querySelector('#se-theme').onclick = () => this._cycleTheme();
            this.card = card;
            this.body = body;
            if (this.link) {
                this.link.parentNode.insertBefore(card, this.link.nextSibling);
            } else {
                this.anchor.insertBefore(card, this.anchor.firstChild);
            }
            this._setBody(`<span class="se-spinner"></span> Loading Steam data…`);
        }
        // ── Settings panel ──────────────────────────────────────────────────
        _renderSettingsPanel(panel) {
            panel.innerHTML = `<div style="font-weight:700;color:${C.accent};font-size:12px;margin-bottom:9px;">⚙ Settings</div>`;
            const rows = document.createElement('div');
            rows.style.cssText = 'display:flex;flex-direction:column;gap:8px;';
            SETTINGS_UI.forEach(s => {
                const cur = s.proxy ? getThemePref() : Settings.get(s.key);
                const row = document.createElement('label');
                row.style.cssText = `display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px;color:${C.txt2};cursor:pointer;`;
                row.innerHTML = `<span>${s.label}</span>`;
                let control;
                if (s.type === 'toggle') {
                    control = document.createElement('input');
                    control.type = 'checkbox';
                    control.checked = !!cur;
                    control.style.cssText = `width:15px;height:15px;cursor:pointer;accent-color:${C.accent};flex-shrink:0;`;
                    control.onchange = () => this._onSettingChange(s, control.checked);
                } else {
                    control = document.createElement('select');
                    control.style.cssText = `font-size:12px;padding:2px 6px;border-radius:5px;background:${C.bg2};color:${C.txt};border:1px solid ${C.border};cursor:pointer;`;
                    s.options.forEach(o => {
                        const opt = document.createElement('option');
                        opt.value = o; opt.textContent = o;
                        if (o === cur) opt.selected = true;
                        control.appendChild(opt);
                    });
                    control.onchange = () => this._onSettingChange(s, control.value);
                }
                row.appendChild(control);
                rows.appendChild(row);
            });
            panel.appendChild(rows);
            const purge = document.createElement('button');
            purge.textContent = '🗑 Purge cache & reload';
            purge.style.cssText = `margin-top:10px;padding:4px 10px;background:${C.bg2};color:${C.txt};border:1px solid ${C.border};border-radius:5px;cursor:pointer;font-size:12px;`;
            purge.onclick = () => {
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const k = localStorage.key(i);
                    if (k && k.startsWith(CONFIG.CACHE_PREFIX)) localStorage.removeItem(k);
                }
                localStorage.removeItem(RECENT_KEY);
                localStorage.removeItem(CHIPS_KEY);
                location.reload();
            };
            panel.appendChild(purge);
        }
        _onSettingChange(s, val) {
            if (s.proxy) { setThemePref(val); this._settingsOpen = true; this._applyTheme(); return; }
            Settings.set(s.key, val);
            if (s.key === 'collapseByDefault' || s.key === 'showListChips') return; // applies on the next page load
            this._load(); // re-render body from cache with the new gates (panel stays open)
        }
        _setBody(html) { this.body.innerHTML = html; }
        _setBadge(label, color, tooltip) {
            const b = this.card?.querySelector('#se-badge');
            if (!b || !label) { if (b) { b.textContent = ''; b.title = ''; } return; }
            b.textContent = label;
            b.title = tooltip || '';
            b.style.cssText = `
                background: ${color}22; color: ${color};
                border: 1px solid ${color}55;
                font-size: 10px; padding: 1px 6px;
                border-radius: 4px; font-weight: 600;
                vertical-align: middle; margin-left: 6px;
                cursor: ${tooltip ? 'help' : 'default'};
            `;
        }
        // ── Theme toggle ─────────────────────────────────────────────────────
        _applyTheme() {
            C = resolveTheme() === 'light' ? LIGHT : DARK;
            injectStyles();
            const parent  = this.card.parentNode;
            const sibling = this.card.nextSibling;
            this.card.remove();
            this._build();
            if (sibling) parent.insertBefore(this.card, sibling);
            else         parent.appendChild(this.card);
            this._reviews = null;
            this._cachedRating  = null;
            this._cachedReviews = null;
            this._cachedDetails = null;
            this._cachedCompat  = null;
            this._screenshotUrls = [];
            this._load();
        }
        _cycleTheme() {
            const order = ['auto', 'light', 'dark'];
            const cur = getThemePref();
            setThemePref(order[(order.indexOf(cur) + 1) % order.length]);
            this._applyTheme();
        }
        // ── Load orchestrator ───────────────────────────────────────────────
        async _load() {
            const gen = ++this._gen;
            this._ratingForCache  = null;
            this._reviewsForCache = null;
            this._detailsForCache = null;
            this._compatForCache  = null;
            try {
                const ovId  = Overrides.get(this.path);
                const ovUrl = ovId ? `https://store.steampowered.com/app/${ovId}/` : null;
                this._manual = !!ovUrl;
                const cached = Utils.getCache(this.path);
                let entry;
                // A cache entry is only reused when it agrees with the user's pick (if any).
                if (cached?.steamUrl && (!ovUrl || cached.steamUrl === ovUrl)) {
                    this._setBadge(ovUrl ? 'manual' : 'cached', ovUrl ? C.accent : C.txt3, ovUrl ? 'Manually set Steam app ID' : 'Loaded from local cache (7-day TTL)');
                    if (cached.ratingData)  this._cachedRating  = cached.ratingData;
                    if (cached.reviewsData) this._cachedReviews = cached.reviewsData;
                    if (cached.detailsData) this._cachedDetails = cached.detailsData;
                    if (cached.compatData)  this._cachedCompat  = cached.compatData;
                    entry = { ...cached };
                    await this._display(cached.steamUrl, gen);
                } else {
                    const res = ovUrl ? { url: ovUrl, tier: 'manual' } : await this._fetchUrl();
                    if (gen !== this._gen) return;
                    if (res.authWall) { this._authWall(); return; }
                    const { url, tier } = res;
                    if (!url) return;
                    const badgeMap = {
                        manual: [C.accent, 'manual', 'Manually set Steam app ID'],
                        page:  [C.green,  'page',   'Steam app ID extracted from the FitGirl page DOM'],
                        steam: [C.accent, 'search', 'Resolved via Steam store search by title'],
                        csrin: [C.yellow, 'cs.rin', 'Resolved via the CS.RIN.RU discussion thread']
                    };
                    const [col, label, tip] = badgeMap[tier] || [C.txt3, tier, ''];
                    this._setBadge(label, col, tip);
                    entry = { steamUrl: url };
                    Utils.setCache(this.path, entry);
                    await this._display(url, gen);
                }
                if (gen !== this._gen) return;
                // Persist any rating/review/details data freshly fetched during display.
                let dirty = false;
                if (this._ratingForCache  && entry.ratingData  !== this._ratingForCache)  { entry.ratingData  = this._ratingForCache;  dirty = true; }
                if (this._reviewsForCache && entry.reviewsData !== this._reviewsForCache) { entry.reviewsData = this._reviewsForCache; dirty = true; }
                if (this._detailsForCache && entry.detailsData !== this._detailsForCache) { entry.detailsData = this._detailsForCache; dirty = true; }
                if (this._compatForCache  && entry.compatData  !== this._compatForCache)  { entry.compatData  = this._compatForCache;  dirty = true; }
                if (dirty) Utils.setCache(this.path, entry);
                if (entry.detailsData?.name) Recent.touch(this.path, entry.detailsData.name, entry.ratingData?.review_score_desc);
            } catch (e) {
                if (gen !== this._gen) return; // a newer load owns the card
                if (e.noMatch) { this._showNoMatch(e.message); return; }
                console.error('[SE]', e);
                this._setBody(`
                    <div style="color:${C.red};font-size:13px;margin-bottom:8px;">⚠ ${Utils.escHtml(e.message)}</div>
                    <button id="se-retry"
                        style="padding:4px 12px;background:${C.bg2};color:${C.txt};
                               border:1px solid ${C.border};border-radius:5px;cursor:pointer;font-size:12px;">
                        Retry
                    </button>
                    <button id="se-manual"
                        style="margin-left:6px;padding:4px 12px;background:${C.bg2};color:${C.txt};
                               border:1px solid ${C.border};border-radius:5px;cursor:pointer;font-size:12px;">
                        Pick the right game
                    </button>
                `);
                this.body.querySelector('#se-retry')?.addEventListener('click', () => this._refresh());
                this.body.querySelector('#se-manual')?.addEventListener('click', () => this._showPicker());
            }
        }
        // ── 3-Tier URL resolution ────────────────────────────────────────────
        async _fetchUrl() {
            const domUrl = this._fromPageDom();
            if (domUrl) return { url: domUrl, tier: 'page' };
            // A search would only surface look-alike DLC for a game that isn't on Steam.
            if (Resolver.isConsolePort(document.querySelector('.entry-title')?.textContent)) {
                throw this._noMatch('This is a console port (recompiled/emulated), so it is most likely not on Steam.');
            }
            let searchErr = null;
            try {
                const title = Resolver.titleFromPath(this.path);
                if (title) {
                    const url = await this._fromSteamSearch(title);
                    if (url) return { url, tier: 'steam' };
                }
            } catch (e) {
                searchErr = e; // a network failure stays a retryable error, not "no match"
                console.warn('[SE] Steam search failed:', e.message);
            }
            if (!this.link) throw searchErr || this._noMatch('No confident Steam match for this post.');
            try {
                const r = await API.csrin(this.link.href);
                const m = r.responseText.match(/https?:\/\/store\.steampowered\.com\/app\/\d+[^\s"']*/i);
                if (!m) throw new Error('Steam URL not found on CS.RIN.RU');
                return { url: m[0], tier: 'csrin' };
            } catch (e) {
                if (/HTTP (401|403)/.test(e.message)) return { authWall: true }; // shown by _load if still current
                throw e;
            }
        }
        _fromPageDom() {
            // Scan only the post content: comments below it must not steer resolution.
            const root = document.querySelector('.entry-content') || document.body;
            const id = Resolver.appIdFromHtml(root.innerHTML);
            return id ? `https://store.steampowered.com/app/${id}/` : null;
        }
        // Progressive shortening: retry with fewer words until the API returns anything.
        async _searchCandidates(title) {
            if (!title) return [];
            const words = title.split(/\s+/);
            for (let n = words.length; n >= 1; n--) {
                if (n < words.length) await new Promise(r => setTimeout(r, 200));
                const json = await API.steamSearch(words.slice(0, n).join(' '));
                if (json.items?.length) return json.items;
            }
            return [];
        }
        async _fromSteamSearch(title) {
            const best = Resolver.pickSearchResult(await this._searchCandidates(title), title);
            return best ? `https://store.steampowered.com/app/${best.id}/` : null;
        }
        // ── Display ─────────────────────────────────────────────────────────
        async _display(steamUrl, gen) {
            const idMatch = steamUrl.match(/app\/(\d+)/);
            if (!idMatch) return;
            this.appId = idMatch[1];
            const isLight = C === LIGHT;
            this._setBody(`
                <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
                    <span style="display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px 10px;">
                        <a href="${Utils.escHtml(steamUrl)}" target="_blank" rel="noopener noreferrer"
                           style="display:inline-flex;align-items:center;gap:6px;padding:5px 14px;
                                  background:linear-gradient(135deg,${C.accentDark},${isLight ? '#b6d4f0' : '#2a475e'});
                                  color:${isLight ? C.accent : 'white'};text-decoration:none;border-radius:6px;
                                  font-weight:700;font-size:13px;border:1px solid ${C.accent};">
                            <svg width="13" height="13" viewBox="0 0 24 24">
                                <path fill="${isLight ? C.accent : 'white'}" d="M12,2C6.48,2,2,6.48,2,12s4.48,10,10,10s10-4.48,10-10S17.52,2,12,2z"/>
                            </svg>
                            Steam Store
                        </a>
                        <button id="se-copy" title="Copy Steam link"
                           style="background:none;border:none;color:${C.txt3};cursor:pointer;font-size:14px;padding:0 2px;line-height:1;">⧉</button>
                        ${Settings.get('showPcgw') ? `<a href="https://www.pcgamingwiki.com/api/appid.php?appid=${this.appId}" target="_blank" rel="noopener noreferrer"
                           title="Fixes, DRM/Denuvo & anti-cheat info on PCGamingWiki"
                           style="font-size:11px;color:${C.txt3};text-decoration:underline;">🔧 PCGamingWiki</a>
                        <a href="https://steamdb.info/app/${this.appId}/" target="_blank" rel="noopener noreferrer"
                           title="Price history, player counts & update history on SteamDB"
                           style="font-size:11px;color:${C.txt3};text-decoration:underline;">📊 SteamDB</a>` : ''}
                        <a id="se-wrong" href="#" title="Not the right game? Enter the correct Steam URL"
                           style="font-size:11px;color:${C.txt3};text-decoration:underline;cursor:pointer;">Wrong game?</a>
                    </span>
                    <span id="se-rating-inline" style="font-size:12px;color:${C.txt2};display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <span class="se-skeleton" style="width:180px;height:14px;display:inline-block;"></span>
                    </span>
                </div>
                <div id="se-rating-bar" style="margin-bottom:12px;">
                    <div class="se-skeleton" style="height:4px;"></div>
                </div>
                <div id="se-compat-bar"></div>
                <div id="se-info-bar"></div>
                <div id="se-blurb"></div>
                <div id="se-media-wrap">
                    <div style="display:flex;gap:6px;margin-bottom:10px;">
                        <div class="se-skeleton" style="width:100px;height:28px;"></div>
                        <div class="se-skeleton" style="width:110px;height:28px;"></div>
                        <div class="se-skeleton" style="width:120px;height:28px;"></div>
                    </div>
                    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(165px,1fr));gap:8px;">
                        <div class="se-skeleton" style="height:105px;"></div>
                        <div class="se-skeleton" style="height:105px;"></div>
                        <div class="se-skeleton" style="height:105px;"></div>
                    </div>
                </div>
                <div id="se-recent"></div>
            `);
            this._reviewsReady = new Promise(resolve => { this._reviewsResolve = resolve; });
            this.body.querySelector('#se-wrong')?.addEventListener('click', (e) => {
                e.preventDefault();
                this._showPicker();
            });
            this.body.querySelector('#se-copy')?.addEventListener('click', () => {
                const b = this.body.querySelector('#se-copy');
                const flash = t => { if (b) { b.textContent = t; setTimeout(() => { b.textContent = '⧉'; }, 1200); } };
                if (!navigator.clipboard) { flash('✗'); return; }
                navigator.clipboard.writeText(steamUrl).then(() => flash('✓'), () => flash('✗'));
            });
            this._renderRecent();
            await Promise.allSettled([
                this._loadRatingAndReviews(this.appId, gen),
                this._loadMedia(this.appId, gen),
                this._loadCompat(this.appId, gen)
            ]);
        }
        // ── Rating + Reviews ────────────────────────────────────────────────
        async _loadRatingAndReviews(id, gen) {
            const resolve = this._reviewsResolve;
            try {
                if (this._cachedRating && this._cachedReviews) {
                    const cr = this._cachedRating;
                    this._reviews = this._cachedReviews;
                    this._reviewsCursor = null; // a cached first page has no cursor; "Load more" refetches
                    this._renderRating(cr);
                    resolve?.();
                    this._cachedRating = null;
                    this._cachedReviews = null;
                    // No `recent` key means its fetch failed when this was cached: fill it in now.
                    if (!('recent' in cr)) {
                        const recent = await API.recentReviews(id).catch(() => null);
                        if (gen !== this._gen || !recent) return;
                        this._renderRecentVerdict(recent);
                        this._ratingForCache = { ...cr, recent };
                    }
                    return;
                }
                const recentP = API.recentReviews(id).catch(() => null); // in parallel; optional
                const data = await API.reviews(id, CONFIG.MAX_COMMENTS);
                if (gen !== this._gen) return;
                this._reviews = data.reviews || [];
                this._reviewsCursor = data.cursor || null;
                const qs = data.query_summary;
                if (qs) {
                    this._renderRating(qs);
                    resolve?.(); // the tabs needn't wait for the recent line
                    const recent = await recentP;
                    if (gen !== this._gen) return;
                    if (recent) this._renderRecentVerdict(recent);
                    // Stash for the single cache write performed by _load() at the end.
                    this._ratingForCache  = recent ? { ...qs, recent } : qs;
                    this._reviewsForCache = this._reviews;
                } else {
                    this._ratingUnavailable(); // e.g. a nonexistent app id: no summary at all
                }
            } catch (e) {
                if (gen !== this._gen) return;
                console.error('[SE] rating error:', e);
                this._ratingUnavailable();
            } finally {
                resolve?.();
            }
        }
        // Replaces both loading skeletons, so nothing shimmers forever.
        _ratingUnavailable() {
            const ratingEl = this.body.querySelector('#se-rating-inline');
            if (ratingEl) ratingEl.innerHTML = `<span style="color:${C.txt3};font-size:12px;">Rating unavailable</span>`;
            const barEl = this.body.querySelector('#se-rating-bar');
            if (barEl) barEl.innerHTML = '';
        }
        _renderRating(qs) {
            const pct = qs.total_reviews > 0
                ? Math.round((qs.total_positive / qs.total_reviews) * 100) : 0;
            const col = Utils.ratingColor(qs.review_score_desc);
            const ratingEl = this.body.querySelector('#se-rating-inline');
            const barEl    = this.body.querySelector('#se-rating-bar');
            if (!ratingEl || !barEl) return;
            ratingEl.innerHTML = `
                <span style="color:#ffd700;letter-spacing:1px;">${Utils.ratingStars(qs.review_score_desc)}</span>
                <span style="color:${col};font-weight:700;">${Utils.escHtml(qs.review_score_desc)}</span>
                <span style="color:${C.txt3};">${qs.total_reviews.toLocaleString()} reviews · ${pct}%</span>
                <span id="se-recent-slot"></span>
                <span id="se-metacritic-slot"></span>
            `;
            if (qs.recent) this._renderRecentVerdict(qs.recent);
            barEl.innerHTML = `
                <div style="height:4px;background:${C.bg2};border-radius:2px;overflow:hidden;">
                    <div style="height:100%;width:${pct}%;background:${col};
                                border-radius:2px;transition:width 1s ease;"></div>
                </div>
            `;
        }
        // Steam's "Recent Reviews" verdict; hidden under 10 reviews in the last 30 days, as on the store.
        _renderRecentVerdict(recent) {
            const slot = this.body.querySelector('#se-recent-slot');
            const v = Fmt.verdict(recent.pos, recent.total);
            if (!slot || !v) return;
            slot.title = `${v.pct}% of the ${recent.total.toLocaleString()} user reviews in the last 30 days are positive (all languages, Steam purchasers)`;
            slot.style.cursor = 'help';
            slot.innerHTML = `<span style="color:${C.txt3};">Recent:</span> <span style="color:${Utils.ratingColor(v.desc)};font-weight:700;">${v.desc}</span> <span style="color:${C.txt3};">${v.pct}%</span>`;
        }
        // ── Metacritic badge ────────────────────────────────────────────────
        _renderMetacritic(mc) {
            if (!mc?.score) return;
            const slot = this.body.querySelector('#se-metacritic-slot');
            if (!slot) return;
            const col = Utils.metacriticColor(mc.score);
            const badge = document.createElement('a');
            badge.href = (mc.url && /^https?:\/\//i.test(mc.url)) ? mc.url : '#';
            badge.target = '_blank';
            badge.rel = 'noopener noreferrer';
            badge.title = `Metacritic: ${mc.score}`;
            badge.style.cssText = `
                display:inline-flex;align-items:center;gap:4px;
                padding:2px 8px;border-radius:4px;font-size:12px;font-weight:800;
                background:${col};color:#000;text-decoration:none;
                border:1px solid ${col};transition:.2s;
            `;
            badge.textContent = mc.score;
            badge.addEventListener('mouseenter', () => { badge.style.opacity = '0.85'; });
            badge.addEventListener('mouseleave', () => { badge.style.opacity = '1'; });
            slot.appendChild(badge);
        }
        // ── Game info bar ───────────────────────────────────────────────────
        _renderInfoBar(d) {
            const bar = this.body.querySelector('#se-info-bar');
            if (!bar) return;
            const parts = [];
            if (d.is_free) {
                parts.push(`<span class="se-genre-pill" style="border-color:${C.green};color:${C.green};">🆓 Free to Play</span>`);
            } else if (d.price_overview) {
                const p = d.price_overview;
                const price = p.discount_percent > 0
                    ? `<span style="color:${C.green};font-weight:700;">-${p.discount_percent}%</span> <s style="color:${C.txt3};">${Utils.escHtml(p.initial_formatted)}</s> <b>${Utils.escHtml(p.final_formatted)}</b>`
                    : `<b>${Utils.escHtml(p.final_formatted)}</b>`;
                parts.push(`<span style="color:${C.txt2};">💲 ${price}</span>`);
            }
            if (d.release_date?.date) {
                parts.push(`<span style="color:${C.txt2};">📅 ${Utils.escHtml(d.release_date.date)}</span>`);
            }
            const dev = d.developers?.[0];
            if (dev) {
                parts.push(`<span style="color:${C.txt2};">🏢 ${Utils.escHtml(dev)}</span>`);
            }
            const genres = (d.genres || []).slice(0, CONFIG.MAX_GENRES);
            if (genres.length) {
                const pills = genres.map(g =>
                    `<span class="se-genre-pill">${Utils.escHtml(g.description)}</span>`
                ).join(' ');
                parts.push(pills);
            }
            // DRM / third-party-account notices straight from appdetails — never gated by a
            // setting: for this audience they outrank every other pill.
            const notice = s => {
                const t = String(s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
                return Utils.escHtml(t.length > 90 ? t.slice(0, 90) + '…' : t);
            };
            if (d.drm_notice) {
                parts.push(`<span class="se-genre-pill" style="border-color:${C.red};color:${C.red};" title="DRM notice from Steam">🔒 ${notice(d.drm_notice)}</span>`);
            }
            if (d.ext_user_account_notice) {
                parts.push(`<span class="se-genre-pill" style="border-color:${C.yellow};color:${C.yellow};" title="Third-party account required (Steam notice)">👤 ${notice(d.ext_user_account_notice)}</span>`);
            }
            // Platform / feature / DLC / maturity signals — all from the already-fetched appdetails.
            if (Settings.get('showFeaturePills')) {
            const plat = d.platforms || {};
            const platIcons = [plat.windows && '🪟', plat.mac && '🍎', plat.linux && '🐧'].filter(Boolean).join(' ');
            if (platIcons) parts.push(`<span class="se-genre-pill" title="Available platforms">${platIcons}</span>`);
            const cats = (d.categories || []).map(c => c.description || '');
            const hasCat = re => cats.some(c => re.test(c));
            const feats = [];
            if (d.controller_support === 'full' || hasCat(/full controller/i)) feats.push('🎮 Controller');
            else if (hasCat(/partial controller/i)) feats.push('🎮 Partial pad');
            if (hasCat(/co-?op/i)) feats.push('👥 Co-op');
            else if (hasCat(/multi-?player|pvp/i)) feats.push('🌐 Multiplayer');
            else if (hasCat(/single-?player/i)) feats.push('👤 Single-player');
            if (hasCat(/cloud/i)) feats.push('☁ Cloud');
            feats.forEach(f => parts.push(`<span class="se-genre-pill">${f}</span>`));
            if (d.dlc?.length) parts.push(`<span class="se-genre-pill" title="DLC on Steam">🧩 ${d.dlc.length} DLC</span>`);
            if (d.recommendations?.total) parts.push(`<span class="se-genre-pill" title="Steam recommendations">👍 ${d.recommendations.total.toLocaleString()}</span>`);
            if (d.required_age >= 17 || d.content_descriptors?.ids?.length) {
                parts.push(`<span class="se-genre-pill" style="border-color:${C.yellow};color:${C.yellow};" title="Mature content">🔞 Mature</span>`);
            }
            } // end showFeaturePills
            if (!parts.length) return;
            bar.style.cssText = `
                display:flex;align-items:center;gap:8px;flex-wrap:wrap;
                padding:8px 10px;margin-bottom:12px;
                background:${C.bg0};border-radius:8px;
                border:1px solid ${C.border};
                font-size:12px;
            `;
            bar.innerHTML = parts.join(`<span style="color:${C.txt3};">·</span>`);
        }
        // ── Short description blurb ──────────────────────────────────────────
        _renderBlurb(d) {
            if (!Settings.get('showBlurb')) return;
            const el = this.body.querySelector('#se-blurb');
            if (!el || !d.short_description) return;
            el.style.cssText = `font-size:12px;color:${C.txt2};line-height:1.5;margin:-2px 0 12px;
                display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;`;
            el.textContent = d.short_description;
        }
        // ── Steam Deck / Proton compatibility ───────────────────────────────
        async _loadCompat(id, gen) {
            if (!Settings.get('showCompat')) return;
            if (this._cachedCompat) { this._renderCompat(this._cachedCompat); this._cachedCompat = null; return; }
            const [proton, deck] = await Promise.allSettled([API.protonDb(id), API.deckCompat(id)]);
            if (gen !== this._gen) return;
            const compat = { proton: null, deck: null };
            if (proton.status === 'fulfilled' && proton.value?.tier) {
                compat.proton = { tier: proton.value.tier, total: proton.value.total || 0 };
            }
            if (deck.status === 'fulfilled') {
                const cat = deck.value?.results?.resolved_category;
                if (cat) compat.deck = cat;
            }
            // Stash for the single cache write in _load() so cached pageviews don't re-hit the network.
            if (compat.proton || compat.deck) this._compatForCache = compat;
            this._renderCompat(compat);
        }
        _renderCompat(compat) {
            const bar = this.body.querySelector('#se-compat-bar');
            if (!bar || !compat) return;
            const pills = [];
            if (compat.proton?.tier) {
                const t = compat.proton;
                const map = { platinum: '#dfe6ee', gold: '#cfb53b', silver: '#9aa4ad', bronze: '#cd7f32', borked: C.red, native: C.green, pending: C.txt3 };
                const col = map[t.tier] || C.txt2;
                const label = t.tier.charAt(0).toUpperCase() + t.tier.slice(1);
                pills.push(`<a class="se-genre-pill" href="https://www.protondb.com/app/${this.appId}" target="_blank" rel="noopener noreferrer" title="ProtonDB community rating${Number(t.total) ? ` · ${Number(t.total)} reports` : ''} · open the reports on ProtonDB" style="border-color:${col};color:${col};">🐧 Proton: ${Utils.escHtml(label)} ↗</a>`);
            }
            if (compat.deck) {
                const dmap = { 1: ['Unsupported', C.red], 2: ['Playable', C.yellow], 3: ['Verified', C.green] };
                if (dmap[compat.deck]) {
                    const [txt, col] = dmap[compat.deck];
                    pills.push(`<a class="se-genre-pill" href="https://store.steampowered.com/app/${this.appId}/" target="_blank" rel="noopener noreferrer" title="Steam Deck compatibility (Valve) · the store page lists Valve's test results" style="border-color:${col};color:${col};">🎮 Deck: ${txt} ↗</a>`);
                }
            }
            if (!pills.length) return;
            bar.style.cssText = `display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:12px;`;
            bar.innerHTML = pills.join('');
        }
        // ── System requirements (sanitized to text) ─────────────────────────
        _renderSysReq(req) {
            const out = document.createElement('div');
            out.style.cssText = `font-size:12px;color:${C.txt2};line-height:1.6;`;
            const fmt = (html) => {
                // Parse inert: DOMParser never loads resources or runs handlers,
                // unlike a live innerHTML assignment.
                const doc = new DOMParser().parseFromString(
                    String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(li|p|div|ul)>/gi, '\n'),
                    'text/html'
                );
                return (doc.body.textContent || '').replace(/\n{2,}/g, '\n').trim();
            };
            const parts = [];
            if (req.minimum) parts.push(fmt(req.minimum));
            if (req.recommended) parts.push(fmt(req.recommended));
            out.innerHTML = `<pre style="white-space:pre-wrap;font-family:inherit;margin:0;">${Utils.escHtml(parts.join('\n\n'))}</pre>`;
            return out;
        }
        // ── Media panels ─────────────────────────────────────────────────────
        async _loadMedia(id, gen) {
            try {
                let d;
                if (this._cachedDetails) {
                    d = this._cachedDetails;
                    this._cachedDetails = null;
                } else {
                    const det   = await API.appDetails(id);
                    const entry = det && det[id];
                    if (!entry?.success || !entry.data) {
                        const wrap = this.body.querySelector('#se-media-wrap');
                        if (wrap) wrap.innerHTML = `<span style="color:${C.txt3};font-size:12px;">⚠ This Steam app is not publicly accessible.</span>`;
                        return;
                    }
                    d = entry.data;
                    // Page assets or a search hit can belong to a DLC/soundtrack; show the base game
                    // instead, unless the user deliberately picked it.
                    const baseId = Resolver.baseAppId(d);
                    if (baseId && baseId !== String(id) && !this._manual) {
                        if (gen !== this._gen) return;
                        Utils.setCache(this.path, { steamUrl: `https://store.steampowered.com/app/${baseId}/` });
                        this._load();
                        return;
                    }
                    if (gen !== this._gen) return; // before the stash: a newer load owns the cache entry
                    this._detailsForCache = d;
                }
                if (gen !== this._gen) return;
                const wrap = this.body.querySelector('#se-media-wrap');
                if (!d || !wrap) return;
                this._renderInfoBar(d);
                this._renderBlurb(d);
                const movies = d.movies || [];
                const shots  = d.screenshots || []; // all of them: the grid shows a preview, the lightbox steps through every one
                this._screenshotUrls = shots.map(s => s.path_full);
                await this._reviewsReady;
                if (gen !== this._gen) return;
                // Render Metacritic after the rating renders its #se-metacritic-slot (created in _renderRating).
                this._renderMetacritic(d.metacritic);
                const revs = this._reviews || [];
                const sysReq = d.pc_requirements?.minimum ? d.pc_requirements : null;
                const tabs = [
                    movies.length && { id: 'se-trailers',    label: `🎬 Trailers (${movies.length})` },
                    shots.length  && { id: 'se-screenshots', label: `📸 Screenshots (${shots.length})` },
                    revs.length   && { id: 'se-reviews',     label: `💬 Reviews` }, // no count: "Load more" grows the list
                    sysReq        && { id: 'se-sysreq',      label: `🖥 System Reqs` }
                ].filter(Boolean);
                if (!tabs.length) {
                    wrap.innerHTML = `<span style="color:${C.txt3};font-size:12px;">No media available.</span>`;
                    return;
                }
                const wantId = 'se-' + Settings.get('defaultMediaTab');
                const activeId = tabs.some(t => t.id === wantId) ? wantId : tabs[0].id;
                wrap.innerHTML = '';
                const tabBar = document.createElement('div');
                tabBar.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;';
                let activePanel = null;
                tabs.forEach((t, i) => {
                    const btn = document.createElement('button');
                    btn.className = 'se-tab' + (t.id === activeId ? ' active' : '');
                    btn.textContent = t.label;
                    btn.onclick = () => {
                        tabBar.querySelectorAll('.se-tab').forEach(b => b.classList.remove('active'));
                        btn.classList.add('active');
                        const target = wrap.querySelector('#' + t.id);
                        if (activePanel && activePanel !== target) {
                            activePanel.style.opacity = '0';
                            const prev = activePanel;
                            const delay = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200;
                            setTimeout(() => {
                                prev.style.display = 'none';
                                target.style.display = 'block';
                                requestAnimationFrame(() => { target.style.opacity = '1'; });
                            }, delay);
                        } else {
                            wrap.querySelectorAll('.se-panel').forEach(p => { p.style.display = 'none'; p.style.opacity = '0'; });
                            target.style.display = 'block';
                            requestAnimationFrame(() => { target.style.opacity = '1'; });
                        }
                        activePanel = target;
                    };
                    tabBar.appendChild(btn);
                });
                wrap.appendChild(tabBar);
                // ── Trailers ──
                if (movies.length) {
                    // Keep _trailers index-aligned with `movies` (and the grid) so a click maps by index, not by name.
                    this._trailers = movies.map((m, i) => ({
                        url: Utils.forceHttps(m.hls_h264 || m.dash_h264 || m.webm?.max || m.mp4?.max || m.webm?.['480'] || m.mp4?.['480'] || ''),
                        name: m.name || `Trailer ${i + 1}`
                    }));
                    const panel = this._panel('se-trailers', activeId === 'se-trailers');
                    if (activeId === 'se-trailers') activePanel = panel;
                    const grid  = document.createElement('div');
                    grid.className = 'se-grid';
                    movies.forEach((m, i) => {
                        const card = document.createElement('div');
                        card.className = 'se-img-card';
                        const trailerName = Utils.escHtml(m.name) || `Trailer ${i + 1}`;
                        const videoUrl = m.hls_h264 || m.dash_h264 || m.webm?.max || m.mp4?.max || m.webm?.['480'] || m.mp4?.['480'];
                        card.innerHTML = `
                            <div class="se-trailer-container" style="position:relative;padding-bottom:56.25%;background:#000;overflow:hidden;">
                                <img src="${Utils.escHtml(m.thumbnail)}" alt="${trailerName}" loading="lazy"
                                     style="position:absolute;top:0;left:0;width:100%;height:100%;object-fit:cover;transition:.3s;">
                                <div class="se-play-overlay" style="position:absolute;inset:0;display:flex;align-items:center;
                                            justify-content:center;background:rgba(0,0,0,.3);">
                                    <div style="width:42px;height:42px;background:rgba(27,40,56,.9);
                                                border-radius:50%;display:flex;align-items:center;
                                                justify-content:center;border:2px solid ${C.accent};">
                                        <svg width="15" height="15" viewBox="0 0 24 24">
                                            <path fill="${C.accent}" d="M8,5.14V19.14L19,12.14Z"/>
                                        </svg>
                                    </div>
                                </div>
                            </div>
                            <div style="padding:6px 10px;font-size:12px;font-weight:600;color:${C.txt};
                                        white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                                ${trailerName}
                            </div>
                        `;
                        card.addEventListener('click', (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            if (!videoUrl) return;
                            this._showVideoLightbox(i);
                        });
                        this._activatable(card, `Play trailer: ${m.name || `Trailer ${i + 1}`}`);
                        grid.appendChild(card);
                    });
                    this._collapsibleGrid(panel, grid, CONFIG.PREVIEW_TRAILERS, 'trailers');
                    wrap.appendChild(panel);
                }
                // ── Screenshots ──
                if (shots.length) {
                    const panel = this._panel('se-screenshots', activeId === 'se-screenshots');
                    if (activeId === 'se-screenshots') activePanel = panel;
                    const grid  = document.createElement('div');
                    grid.className = 'se-grid';
                    shots.forEach((s, idx) => {
                        const card = document.createElement('div');
                        card.className = 'se-img-card';
                        card.innerHTML = `
                            <img src="${Utils.escHtml(s.path_thumbnail)}" loading="lazy" alt="Screenshot"
                                 style="width:100%;aspect-ratio:16/9;object-fit:cover;display:block;">
                        `;
                        card.onclick = () => this._showLightbox(idx);
                        this._activatable(card, `Open screenshot ${idx + 1}`);
                        grid.appendChild(card);
                    });
                    this._collapsibleGrid(panel, grid, CONFIG.PREVIEW_SHOTS, 'screenshots');
                    wrap.appendChild(panel);
                }
                // ── Most Helpful Reviews ──
                if (revs.length) {
                    const panel = this._panel('se-reviews', activeId === 'se-reviews');
                    if (activeId === 'se-reviews') activePanel = panel;
                    panel.style.maxHeight   = '400px';
                    panel.style.overflowY   = 'auto';
                    panel.style.paddingRight = '4px';
                    this._buildReviewsPanel(panel, revs, gen);
                    wrap.appendChild(panel);
                }
                // ── System Requirements ──
                if (sysReq) {
                    const visible = activeId === 'se-sysreq';
                    const panel = this._panel('se-sysreq', visible);
                    if (visible) activePanel = panel;
                    panel.style.maxHeight   = '400px';
                    panel.style.overflowY   = 'auto';
                    panel.style.paddingRight = '4px';
                    panel.appendChild(this._renderSysReq(sysReq));
                    wrap.appendChild(panel);
                }
            } catch (e) {
                console.error('[SE] media error:', e);
                const wrap = this.body.querySelector('#se-media-wrap');
                if (wrap) {
                    wrap.innerHTML = `<span style="color:${C.txt3};font-size:12px;">⚠ Failed to load media: ${Utils.escHtml(e.message)}</span>`;
                }
            }
        }
        // ── Reviews panel (filter/sort + render) ─────────────────────────────
        _buildReviewsPanel(panel, revs, gen) {
            const state = { filter: Settings.get('defaultReviewSort'), review_type: 'all' };
            const chipRow = document.createElement('div');
            chipRow.style.cssText = `display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:8px;
                position:sticky;top:0;background:${C.bg1};padding-bottom:6px;z-index:1;`;
            const list = document.createElement('div');
            const moreBtn = document.createElement('button');
            moreBtn.className = 'se-tab';
            moreBtn.style.marginTop = '2px';
            // Chips can be clicked faster than Steam answers: only the newest request may render.
            // `seq` also voids a "Load more" still in flight when a chip changes the list.
            let seq = 0, cursor = null, shown = new Set();
            const append = (reviews, requested) => {
                const fresh = reviews.filter(r => !shown.has(r.recommendationid)); // a cursor page may overlap
                fresh.forEach(r => { shown.add(r.recommendationid); list.appendChild(this._buildReviewEl(r)); });
                moreBtn.textContent = 'Load more reviews ▾';
                moreBtn.style.display = reviews.length >= requested && fresh.length ? '' : 'none';
            };
            const reset = (reviews, nextCursor) => {
                list.innerHTML = '';
                shown = new Set();
                cursor = nextCursor || null;
                moreBtn.disabled = false;
                if (!reviews.length) {
                    list.innerHTML = `<span style="color:${C.txt3};font-size:12px;">No reviews match this filter.</span>`;
                    moreBtn.style.display = 'none';
                    return;
                }
                append(reviews, CONFIG.MAX_COMMENTS);
            };
            const load = async () => {
                const my = ++seq;
                moreBtn.style.display = 'none';
                list.innerHTML = `<span class="se-spinner"></span> Loading reviews…`;
                try {
                    const data = await API.reviews(this.appId, CONFIG.MAX_COMMENTS, state);
                    if (my === seq && gen === this._gen) reset(data.reviews || [], data.cursor);
                } catch {
                    if (my === seq && gen === this._gen) list.innerHTML = `<span style="color:${C.txt3};font-size:12px;">Could not load reviews.</span>`;
                }
            };
            moreBtn.onclick = async () => {
                const my = seq;
                moreBtn.disabled = true;
                moreBtn.textContent = 'Loading…';
                // A cached first page has no cursor: refetch from the top once, then page by cursor.
                // Extra pages are never written to the cache.
                const n = cursor ? CONFIG.MAX_COMMENTS : Math.min(100, shown.size + CONFIG.MAX_COMMENTS);
                try {
                    const data = await API.reviews(this.appId, n, cursor ? { ...state, cursor } : state);
                    if (my !== seq || gen !== this._gen) return;
                    cursor = data.cursor || null;
                    append(data.reviews || [], n);
                } catch {
                    if (my === seq && gen === this._gen) moreBtn.textContent = 'Could not load more · retry';
                } finally {
                    if (my === seq) moreBtn.disabled = false; // else reset() already re-enabled it
                }
            };
            const mkChip = (label, key, val) => {
                const b = document.createElement('button');
                b.className = 'se-tab' + (state[key] === val ? ' active' : '');
                b.textContent = label;
                b.dataset.k = key;
                b.onclick = () => {
                    if (state[key] === val) return;
                    state[key] = val;
                    chipRow.querySelectorAll(`[data-k="${key}"]`).forEach(x => x.classList.remove('active'));
                    b.classList.add('active');
                    load();
                };
                return b;
            };
            [['👍 Helpful', 'filter', 'helpful'], ['🕒 Recent', 'filter', 'recent']]
                .forEach(([l, k, v]) => chipRow.appendChild(mkChip(l, k, v)));
            const sep = document.createElement('span');
            sep.style.cssText = `width:1px;align-self:stretch;background:${C.border};margin:0 3px;`;
            chipRow.appendChild(sep);
            [['All', 'review_type', 'all'], ['👍 Positive', 'review_type', 'positive'], ['👎 Negative', 'review_type', 'negative']]
                .forEach(([l, k, v]) => chipRow.appendChild(mkChip(l, k, v)));
            panel.appendChild(chipRow);
            panel.appendChild(list);
            panel.appendChild(moreBtn);
            // The prefetched `revs` are the 'helpful' set; if the default sort differs, fetch it.
            if (state.filter === 'helpful' && state.review_type === 'all') {
                reset(revs, this._reviewsCursor);
            } else {
                load();
            }
        }
        _buildReviewEl(rv) {
            const col         = rv.voted_up ? C.green : C.red;
            const plain       = Fmt.bbcodeToText(rv.review);
            const full        = Fmt.bbcodeToHtml(rv.review);
            const short       = plain.length > 180;
            const clip        = Utils.escHtml(plain.slice(0, 180)) + '…';
            const helpScore   = rv.votes_up ?? 0;
            let expanded      = false;
            const div = document.createElement('div');
            div.className = 'se-review';
            div.style.borderLeftColor = col;
            // GetAppReviews has no reviewer name/avatar; these flags and playtimes are what it has.
            const author = rv.author || {};
            const flags = [
                rv.primarily_steam_deck        && '🎮 Steam Deck',
                rv.written_during_early_access && '🚧 Early Access',
                rv.received_for_free           && '🆓 Free copy'
            ].filter(Boolean).map(f => `<span class="se-genre-pill" style="font-size:10px;padding:1px 6px;">${f}</span>`).join('');
            div.innerHTML = `
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:6px;">
                    <span style="font-size:11px;font-weight:700;padding:2px 7px;border-radius:10px;
                                 color:${col};background:${rv.voted_up ? 'rgba(63,185,80,.18)' : 'rgba(248,81,73,.18)'};">
                        ${rv.voted_up ? '✓ Recommended' : '✗ Not Recommended'}
                    </span>
                    ${flags}
                    <span style="font-size:11px;color:${C.txt3};margin-left:auto;"
                          title="Total playtime: ${Utils.formatMins(author.playtime_forever ?? 0)}">
                        ⏱ ${Utils.formatMins(author.playtime_at_review ?? author.playtime_forever ?? 0)} at review
                        · ${Utils.formatDate(rv.timestamp_created)}
                    </span>
                </div>
                <div class="rv-text" style="font-size:12px;line-height:1.6;color:${C.txt2};white-space:pre-line;word-break:break-word;cursor:${short ? 'pointer' : 'default'};" title="${short ? 'Click to expand' : ''}"></div>
                <div style="margin-top:7px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <div style="display:flex;align-items:center;gap:4px;font-size:11px;padding:3px 8px;
                                border-radius:5px;background:rgba(63,185,80,.12);
                                border:1px solid rgba(63,185,80,.25);color:${C.green};">
                        👍 <strong>${helpScore.toLocaleString()}</strong> found this helpful
                    </div>
                    ${rv.votes_funny > 0 ? `
                    <div style="font-size:11px;padding:3px 8px;border-radius:5px;
                                background:rgba(88,166,255,.1);border:1px solid rgba(88,166,255,.2);color:${C.txt2};">
                        😄 ${rv.votes_funny.toLocaleString()} funny
                    </div>` : ''}
                    <span style="font-size:11px;color:${C.txt3};margin-left:auto;">
                        💬 ${rv.comment_count ?? 0} comments
                    </span>
                </div>
            `;
            // Filled apart from the template, so an unclosed [b]/[i]/… can't spill into the rows below.
            const rvText = div.querySelector('.rv-text');
            rvText.innerHTML = short ? clip : full;
            if (short) {
                rvText.tabIndex = 0;
                rvText.setAttribute('role', 'button');
                rvText.setAttribute('aria-expanded', 'false');
                const toggle = () => {
                    expanded = !expanded;
                    rvText.innerHTML = expanded ? full : clip;
                    rvText.title = expanded ? 'Click to collapse' : 'Click to expand';
                    rvText.setAttribute('aria-expanded', String(expanded));
                };
                rvText.onclick = toggle;
                rvText.onkeydown = (e) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
                };
            }
            return div;
        }
        // ── Video lightbox with navigation ──────────────────────────────────
        _showVideoLightbox(index) {
            const trailers = this._trailers || [];
            if (!trailers.length) return;
            let current = index;
            let hlsInstance = null;
            const prevFocus = document.activeElement;
            document.querySelector('.se-lightbox')?.remove();
            const overlay = document.createElement('div');
            overlay.className = 'se-lightbox';
            overlay.tabIndex = -1;
            overlay.setAttribute('role', 'dialog');
            overlay.setAttribute('aria-modal', 'true');
            overlay.setAttribute('aria-label', 'Trailer viewer');
            const video = document.createElement('video');
            video.controls = true;
            video.playsInline = true;
            video.style.cssText = `
                max-width:92vw;max-height:90vh;width:auto;height:auto;
                border-radius:6px;background:#000;cursor:default;
                animation:se-in .25s ease;`;
            video.addEventListener('click', (e) => e.stopPropagation());
            const errMsg = document.createElement('div');
            errMsg.style.cssText = `
                display:none;flex-direction:column;align-items:center;gap:10px;
                color:${DARK.txt3};font-size:13px;`;
            const titleBar = document.createElement('div');
            titleBar.style.cssText = `
                position:absolute;top:16px;left:50%;transform:translateX(-50%);
                font-size:13px;color:${DARK.txt2};background:rgba(22,27,34,.85);
                padding:4px 14px;border-radius:20px;border:1px solid ${DARK.border};
                white-space:nowrap;max-width:calc(100vw - 150px);overflow:hidden;text-overflow:ellipsis;`;
            const counter = document.createElement('div');
            counter.className = 'se-lb-counter';
            const loadTrailer = (idx) => {
                if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
                video.pause();
                video.removeAttribute('src');
                video.load();
                video.style.display = 'block';
                errMsg.style.display = 'none';
                current = idx;
                const t = trailers[current];
                const url = t.url;
                titleBar.textContent = t.name;
                counter.textContent = `${current + 1} / ${trailers.length}`;
                errMsg.innerHTML = `
                    <span>Video failed to load</span>
                    <a href="${Utils.escHtml(url)}" target="_blank" rel="noopener noreferrer"
                       style="padding:5px 14px;background:${DARK.bg2};color:${DARK.accent};
                              border:1px solid ${DARK.accent};border-radius:5px;font-size:12px;
                              text-decoration:none;" onclick="event.stopPropagation();">
                        Open in new tab
                    </a>`;
                const isHls = url.includes('.m3u8');
                if (isHls && typeof Hls !== 'undefined' && Hls.isSupported()) {
                    hlsInstance = new Hls();
                    hlsInstance.loadSource(url);
                    hlsInstance.attachMedia(video);
                    hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => video.play());
                    hlsInstance.on(Hls.Events.ERROR, (_, data) => {
                        if (data.fatal) {
                            hlsInstance.destroy(); hlsInstance = null;
                            video.style.display = 'none';
                            errMsg.style.display = 'flex';
                        }
                    });
                } else if (isHls && video.canPlayType('application/vnd.apple.mpegurl')) {
                    video.src = url;
                    video.play();
                } else {
                    video.src = url;
                    video.play();
                }
            };
            const navigate = (dir) => {
                const next = (current + dir + trailers.length) % trailers.length;
                loadTrailer(next);
            };
            video.addEventListener('error', () => {
                if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
                video.style.display = 'none';
                errMsg.style.display = 'flex';
            });
            const closeBtn = document.createElement('button');
            closeBtn.className = 'se-lb-close';
            closeBtn.textContent = '✕';
            const cleanup = () => {
                if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
                video.pause();
                video.removeAttribute('src');
                video.load();
                overlay.remove();
                document.removeEventListener('keydown', onKey);
                prevFocus?.focus?.();
            };
            closeBtn.onclick = (e) => { e.stopPropagation(); cleanup(); };
            overlay.onclick = cleanup;
            if (trailers.length > 1) {
                const prevBtn = document.createElement('button');
                prevBtn.className = 'se-lb-btn';
                prevBtn.style.left = '16px';
                prevBtn.textContent = '‹';
                prevBtn.onclick = (e) => { e.stopPropagation(); navigate(-1); };
                const nextBtn = document.createElement('button');
                nextBtn.className = 'se-lb-btn';
                nextBtn.style.right = '16px';
                nextBtn.textContent = '›';
                nextBtn.onclick = (e) => { e.stopPropagation(); navigate(1); };
                overlay.appendChild(prevBtn);
                overlay.appendChild(nextBtn);
            }
            const onKey = (e) => {
                if (e.key === 'Escape') cleanup();
                // Leave arrow keys to the focused <video>: they seek there natively.
                const arrowsFree = e.target !== video;
                if (arrowsFree && trailers.length > 1 && e.key === 'ArrowLeft')  navigate(-1);
                if (arrowsFree && trailers.length > 1 && e.key === 'ArrowRight') navigate(1);
                if (e.key === 'Tab') {
                    const f = overlay.querySelectorAll('button, a[href], video');
                    if (f.length) {
                        const first = f[0], last = f[f.length - 1];
                        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
                        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
                    }
                }
            };
            document.addEventListener('keydown', onKey);
            overlay.appendChild(video);
            overlay.appendChild(errMsg);
            overlay.appendChild(titleBar);
            overlay.appendChild(closeBtn);
            overlay.appendChild(counter);
            overlay.querySelector('.se-lb-close')?.setAttribute('aria-label', 'Close');
            overlay.querySelectorAll('.se-lb-btn').forEach((b, i) => b.setAttribute('aria-label', i === 0 ? 'Previous trailer' : 'Next trailer'));
            document.body.appendChild(overlay);
            closeBtn.focus();
            loadTrailer(current);
        }
        // ── Screenshot lightbox ─────────────────────────────────────────────
        _showLightbox(index) {
            const urls = this._screenshotUrls;
            if (!urls.length) return;
            let current = index;
            let navigating = false;
            const prevFocus = document.activeElement;
            document.querySelector('.se-lightbox')?.remove();
            const overlay = document.createElement('div');
            overlay.className = 'se-lightbox';
            overlay.tabIndex = -1;
            overlay.setAttribute('role', 'dialog');
            overlay.setAttribute('aria-modal', 'true');
            overlay.setAttribute('aria-label', 'Screenshot viewer');
            const spinner = document.createElement('div');
            spinner.className = 'se-spinner';
            spinner.style.cssText = 'width:28px;height:28px;position:absolute;';
            const img = document.createElement('img');
            img.style.transition = 'opacity .15s ease';
            img.style.opacity = '0';
            img.alt = `Screenshot ${current + 1}`;
            const preload = (idx) => {
                const u = urls[((idx % urls.length) + urls.length) % urls.length];
                if (!u) return;
                const p = new Image();
                p.src = u;
            };
            const loadImage = (url) => {
                img.style.opacity = '0';
                spinner.style.display = 'inline-block';
                img.src = url;
                if (urls.length > 1) { preload(current + 1); preload(current - 1); }
            };
            img.addEventListener('load', () => {
                spinner.style.display = 'none';
                img.style.opacity = '1';
                navigating = false;
            });
            img.addEventListener('error', () => {
                spinner.style.display = 'none';
                img.style.opacity = '1';
                navigating = false;
            });
            loadImage(urls[current]);
            const counter = document.createElement('div');
            counter.className = 'se-lb-counter';
            const updateCounter = () => { counter.textContent = `${current + 1} / ${urls.length}`; };
            updateCounter();
            const navigate = (dir) => {
                if (navigating) return;
                navigating = true;
                current = (current + dir + urls.length) % urls.length;
                img.alt = `Screenshot ${current + 1}`;
                loadImage(urls[current]);
                updateCounter();
            };
            const cleanup = () => {
                document.removeEventListener('keydown', onKey);
                overlay.remove();
                prevFocus?.focus?.();
            };
            const onKey = (e) => {
                if (e.key === 'Escape')     cleanup();
                if (e.key === 'ArrowLeft')  navigate(-1);
                if (e.key === 'ArrowRight') navigate(1);
                if (e.key === 'Tab') {
                    const f = overlay.querySelectorAll('button, a[href]');
                    if (f.length) {
                        const first = f[0], last = f[f.length - 1];
                        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
                        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
                    }
                }
            };
            const closeBtn = document.createElement('button');
            closeBtn.className = 'se-lb-close';
            closeBtn.textContent = '✕';
            closeBtn.onclick = (e) => { e.stopPropagation(); cleanup(); };
            if (urls.length > 1) {
                const prevBtn = document.createElement('button');
                prevBtn.className = 'se-lb-btn';
                prevBtn.style.left = '16px';
                prevBtn.textContent = '‹';
                prevBtn.onclick = (e) => { e.stopPropagation(); navigate(-1); };
                const nextBtn = document.createElement('button');
                nextBtn.className = 'se-lb-btn';
                nextBtn.style.right = '16px';
                nextBtn.textContent = '›';
                nextBtn.onclick = (e) => { e.stopPropagation(); navigate(1); };
                overlay.appendChild(prevBtn);
                overlay.appendChild(nextBtn);
            }
            img.onclick = (e) => e.stopPropagation();
            overlay.onclick = cleanup;
            overlay.appendChild(spinner);
            overlay.appendChild(img);
            overlay.appendChild(closeBtn);
            overlay.appendChild(counter);
            overlay.querySelector('.se-lb-close')?.setAttribute('aria-label', 'Close');
            overlay.querySelectorAll('.se-lb-btn').forEach((b, i) => b.setAttribute('aria-label', i === 0 ? 'Previous screenshot' : 'Next screenshot'));
            document.body.appendChild(overlay);
            document.addEventListener('keydown', onKey);
            closeBtn.focus();
        }
        // ── Helpers ──────────────────────────────────────────────────────────
        // Every tile is built (lightbox indices stay aligned); past `preview` they stay hidden
        // until "Show all". On phones the CSS turns the grid into a swipe strip with no button.
        _collapsibleGrid(panel, grid, preview, noun) {
            panel.appendChild(grid);
            const n = grid.children.length;
            if (n <= preview) return;
            [...grid.children].slice(preview).forEach(el => el.classList.add('se-extra'));
            grid.classList.add('se-collapsed');
            const btn = document.createElement('button');
            btn.className = 'se-tab se-show-all';
            const sync = () => {
                const collapsed = grid.classList.contains('se-collapsed');
                btn.textContent = collapsed ? `Show all ${n} ${noun} ▾` : 'Show fewer ▴';
                btn.setAttribute('aria-expanded', String(!collapsed));
            };
            btn.onclick = () => { grid.classList.toggle('se-collapsed'); sync(); };
            sync();
            panel.appendChild(btn);
        }
        _panel(id, visible) {
            const p = document.createElement('div');
            p.id = id;
            p.className = 'se-panel';
            p.style.display = visible ? 'block' : 'none';
            p.style.opacity = visible ? '1' : '0';
            return p;
        }
        // Click-only <div> thumbnails become reachable by Tab and openable with Enter/Space.
        _activatable(el, label) {
            el.tabIndex = 0;
            el.setAttribute('role', 'button');
            el.setAttribute('aria-label', label);
            // Space acts on keyup like a native button; on keydown, its keyup would land on the
            // lightbox's freshly focused close button.
            el.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); el.click(); }
                else if (e.key === ' ') e.preventDefault(); // no page scroll
            });
            el.addEventListener('keyup', (e) => { if (e.key === ' ') { e.preventDefault(); el.click(); } });
        }
        _noMatch(msg) { return Object.assign(new Error(msg), { noMatch: true }); }
        // Neutral (not an error, nothing to retry): the post has no confident Steam match.
        _showNoMatch(msg) {
            this._setBadge('', '');
            this._setBody(`
                <div style="color:${C.txt2};font-size:13px;margin-bottom:8px;">ℹ ${Utils.escHtml(msg)}</div>
                <button id="se-manual"
                    style="padding:4px 12px;background:${C.bg2};color:${C.txt};
                           border:1px solid ${C.border};border-radius:5px;cursor:pointer;font-size:12px;">
                    Pick the right game
                </button>
            `);
            this.body.querySelector('#se-manual')?.addEventListener('click', () => this._showPicker());
        }
        _authWall() {
            this._setBody(`
                <div style="padding:10px 12px;background:rgba(210,153,34,.1);
                            border-radius:8px;border-left:3px solid ${C.yellow};">
                    <div style="font-weight:700;color:${C.yellow};margin-bottom:5px;">🔒 Login Required</div>
                    <p style="margin:0 0 10px;font-size:12px;color:${C.txt2};">
                        Please login to CS.RIN.RU to access Steam data.
                    </p>
                    <button id="se-auth"
                        style="padding:4px 12px;background:${C.accent};color:#000;border:none;
                               border-radius:5px;cursor:pointer;font-weight:700;font-size:12px;margin-right:6px;">
                        Open CS.RIN.RU
                    </button>
                    <button id="se-reload"
                        style="padding:4px 12px;background:${C.bg2};color:${C.txt};
                               border:1px solid ${C.border};border-radius:5px;cursor:pointer;font-size:12px;">
                        Reload
                    </button>
                    <button id="se-manual"
                        style="margin-left:6px;padding:4px 12px;background:${C.bg2};color:${C.txt};
                               border:1px solid ${C.border};border-radius:5px;cursor:pointer;font-size:12px;">
                        Pick the right game
                    </button>
                </div>
            `);
            this.body.querySelector('#se-auth')?.addEventListener('click',
                () => GM_openInTab(this.link.href, { active: true }));
            this.body.querySelector('#se-reload')?.addEventListener('click',
                () => location.reload());
            // Search now refuses weak matches, so this wall is reached more often: offer the picker too.
            this.body.querySelector('#se-manual')?.addEventListener('click', () => this._showPicker());
        }
        _applyManual(value) {
            const id = Resolver.appIdFromManualValue(value);
            if (!id) {
                alert('Not a valid Steam URL or app ID.\nPaste e.g. https://store.steampowered.com/app/12345/… or just the numeric ID.');
                return;
            }
            this._applyAppId(id);
        }
        _applyAppId(id) { // null = drop the pick and auto-detect again
            Overrides.set(this.path, id);
            Utils.clearCache(this.path);
            ChipStore.remove(this.path); // else a list chip could bring back a forgotten pick
            this._reviews = null;
            this._cachedRating    = null;
            this._cachedReviews   = null;
            this._cachedDetails   = null;
            this._ratingForCache  = null;
            this._reviewsForCache = null;
            this._detailsForCache = null;
            this._screenshotUrls = [];
            this._setBadge('', '');
            this._setBody(`<span class="se-spinner"></span> Loading Steam data…`);
            this._load();
        }
        // ── Wrong-game recovery: inline candidate picker ────────────────────
        async _showPicker() {
            const gen = ++this._gen; // cancels in-flight loads so they can't stomp the picker
            this._setBody(`<span class="se-spinner"></span> Searching Steam…`);
            let items = [];
            try { items = await this._searchCandidates(Resolver.titleFromPath(this.path)); }
            catch { /* no results — manual entry below still works */ }
            if (gen !== this._gen) return;
            this._setBody('');
            const box = document.createElement('div');
            box.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
            const head = document.createElement('div');
            head.style.cssText = `font-weight:700;font-size:13px;color:${C.txt};`;
            head.textContent = items.length ? 'Which game is this?' : 'No Steam matches found.';
            box.appendChild(head);
            items.slice(0, CONFIG.MAX_PICKER).forEach(it => {
                const row = document.createElement('button');
                row.style.cssText = `display:flex;align-items:center;gap:10px;padding:6px 8px;width:100%;
                    background:${C.bg0};border:1px solid ${C.border};border-radius:6px;
                    cursor:pointer;text-align:left;color:${C.txt};font-size:12px;`;
                if (it.tiny_image) {
                    const img = document.createElement('img');
                    img.src = Utils.forceHttps(it.tiny_image);
                    img.alt = '';
                    img.loading = 'lazy';
                    img.style.cssText = 'width:60px;height:23px;object-fit:cover;border-radius:3px;flex-shrink:0;';
                    img.addEventListener('error', () => { img.style.display = 'none'; });
                    row.appendChild(img);
                }
                const name = document.createElement('span');
                name.textContent = it.name;
                name.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
                const idTag = document.createElement('span');
                idTag.textContent = `#${it.id}`;
                idTag.style.cssText = `color:${C.txt3};font-size:11px;flex-shrink:0;`;
                row.appendChild(name);
                row.appendChild(idTag);
                row.onclick = () => this._applyAppId(String(it.id));
                box.appendChild(row);
            });
            const foot = document.createElement('div');
            foot.style.cssText = 'display:flex;gap:6px;margin-top:4px;';
            const paste = document.createElement('button');
            paste.className = 'se-tab';
            paste.textContent = '⌨ Paste URL / app ID…';
            paste.onclick = () => {
                const v = prompt('Paste the correct Steam store URL or appID:');
                if (v) this._applyManual(v);
            };
            const cancel = document.createElement('button');
            cancel.className = 'se-tab';
            cancel.textContent = 'Cancel';
            cancel.onclick = () => this._load();
            foot.appendChild(paste);
            if (Overrides.get(this.path)) {
                const auto = document.createElement('button');
                auto.className = 'se-tab';
                auto.textContent = '↺ Auto-detect';
                auto.title = 'Forget your pick for this page';
                auto.onclick = () => this._applyAppId(null);
                foot.appendChild(auto);
            }
            foot.appendChild(cancel);
            box.appendChild(foot);
            this.body.appendChild(box);
        }
        // ── Recently viewed (own list, zero network) ────────────────────────
        _renderRecent() {
            if (!Settings.get('showRecent')) return;
            const slot = this.body.querySelector('#se-recent');
            if (!slot) return;
            const rows = Recent.list().filter(r => r.path !== this.path).slice(0, CONFIG.MAX_RECENT);
            if (!rows.length) return;
            const det = document.createElement('details');
            det.style.cssText = `margin-top:12px;border-top:1px solid ${C.border};padding-top:8px;`;
            const sum = document.createElement('summary');
            sum.textContent = `🕘 Recently viewed (${rows.length})`;
            sum.style.cssText = `cursor:pointer;font-size:12px;font-weight:600;color:${C.txt2};`;
            det.appendChild(sum);
            const list = document.createElement('div');
            list.style.cssText = 'display:flex;flex-direction:column;gap:4px;margin-top:8px;';
            rows.forEach(r => {
                const line = document.createElement('div');
                line.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:12px;';
                const a = document.createElement('a');
                a.href = r.path;
                a.textContent = r.name;
                a.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
                const stars = document.createElement('span');
                stars.textContent = r.desc ? Utils.ratingStars(r.desc) : '';
                stars.title = r.desc;
                stars.style.cssText = 'color:#ffd700;flex-shrink:0;letter-spacing:1px;font-size:11px;';
                line.appendChild(a);
                line.appendChild(stars);
                list.appendChild(line);
            });
            det.appendChild(list);
            slot.replaceChildren(det);
        }
        _refresh() {
            Utils.clearCache(this.path);
            this._reviews = null;
            this._cachedRating    = null;
            this._cachedReviews   = null;
            this._cachedDetails   = null;
            this._ratingForCache  = null;
            this._reviewsForCache = null;
            this._detailsForCache = null;
            this._screenshotUrls = [];
            this._setBadge('', '');
            this._setBody(`<span class="se-spinner"></span> Refreshing…`);
            this._load();
        }
    }
    // ==================== LIST-PAGE RATING CHIPS ====================
    // A small rating chip under each post title on list pages (home, tags, search, …). It reuses
    // what is already known (manual pick, card cache, chip store); otherwise it takes the post's
    // own Steam asset id, checks it once (DLC → base game) and fetches only the rating summary.
    // Chips load as posts near the viewport, two requests at a time, and stop on HTTP 429.
    const ListChips = {
        jobs: new Map(), queue: [], active: 0, stopped: false,
        init() {
            const io = new IntersectionObserver(entries => {
                for (const e of entries) {
                    if (!e.isIntersecting) continue;
                    io.unobserve(e.target);
                    const job = this.jobs.get(e.target);
                    if (!this.jobs.delete(e.target)) continue; // one batch can report a post twice
                    this.queue.push(job);
                    this._pump();
                }
            }, { rootMargin: '300px 0px' });
            document.querySelectorAll('article.post').forEach(art => {
                const job = this._job(art);
                if (!job) return;
                if (job.rec) this._render(job, job.rec); // already known: no request
                else { this.jobs.set(art, job); io.observe(art); }
            });
        },
        _job(art) {
            const title = art.querySelector('.entry-title');
            const a = title?.querySelector('a[href]');
            if (!a) return null;
            let path;
            try { path = new URL(a.href, location.href).pathname; } catch { return null; }
            if (Resolver.isNonGamePost(path, art.className)) return null;
            const job = { title, path, id: Overrides.get(path) };
            // The card's cache already holds the redirected (base-game) id, often with its rating.
            const cached = Utils.getCache(path);
            const done = cached?.detailsData || cached?.ratingData; // a bare steamUrl may still be a DLC
            const cachedId = done && cached.steamUrl && Resolver.appIdFromManualValue(cached.steamUrl);
            if (cachedId && (!job.id || job.id === cachedId)) {
                job.id = cachedId;
                if (cached.ratingData?.review_score_desc) { job.rec = this._rec(cachedId, cached.ratingData); return job; }
            }
            const stored = ChipStore.get(path);
            if (stored && !stored.id && !job.id && ChipStore.fresh(stored)) return null; // known: not a public app
            if (stored?.id && (!job.id || job.id === stored.id)) {
                job.id = stored.id;
                if (ChipStore.fresh(stored)) { job.rec = stored; return job; }
            }
            // Search result pages show excerpts without assets, so only known posts get a chip there.
            if (!job.id) job.assetId = Resolver.appIdFromHtml(art.querySelector('.entry-content')?.innerHTML || '');
            return job.id || job.assetId ? job : null;
        },
        _rec(id, qs) {
            const pct = qs.total_reviews > 0 ? Math.round(qs.total_positive / qs.total_reviews * 100) : 0;
            return { id: String(id), desc: qs.review_score_desc, pct, n: qs.total_reviews || 0, ts: Date.now() };
        },
        _pump() {
            while (!this.stopped && this.active < 2 && this.queue.length) {
                const job = this.queue.shift();
                this.active++;
                this._run(job)
                    .catch(e => {
                        if (/HTTP 429/.test(e.message)) this.stopped = true; // rate-limited: leave Steam alone
                        console.warn('[SE] chip:', e.message);
                    })
                    .finally(() => { this.active--; this._pump(); });
            }
        },
        async _run(job) {
            let id = job.id;
            if (!id) {
                const d = await API.appBasics(job.assetId);
                if (!d) { ChipStore.set(job.path, { none: true, ts: Date.now() }); return; } // not a public app
                id = Resolver.baseAppId(d) || String(job.assetId);
                ChipStore.set(job.path, { id, ts: 0 }); // keep the id even if the reviews call fails
            }
            const qs = (await API.reviews(id, 1)).query_summary;
            const rec = qs ? this._rec(id, qs) : { id: String(id), none: true, ts: Date.now() };
            ChipStore.set(job.path, rec);
            this._render(job, rec);
        },
        _render(job, rec) {
            if (!Fmt.STARS[rec.desc]) return; // no reviews, or "3 user reviews": too few for a verdict
            const chip = document.createElement('a');
            chip.className = `se-chip se-chip--${Utils.ratingTone(rec.desc)}`;
            chip.href = `https://store.steampowered.com/app/${rec.id}/`;
            chip.target = '_blank';
            chip.rel = 'noopener noreferrer';
            chip.title = `Steam: ${rec.desc} · ${rec.pct}% of ${Number(rec.n).toLocaleString()} reviews`;
            chip.innerHTML = `<span class="se-chip-stars">${Fmt.ratingStars(rec.desc)}</span>${Number(rec.pct)}%`;
            const meta = job.title.nextElementSibling;
            if (meta?.classList.contains('entry-meta')) meta.prepend(chip);
            else job.title.after(chip);
        }
    };
    // ==================== PURGE MENU ====================
    GM_registerMenuCommand('🗑️ Purge Steam Enhancer Cache', () => {
        let count = 0;
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k.startsWith(CONFIG.CACHE_PREFIX)) keysToRemove.push(k);
        }
        keysToRemove.forEach(k => { localStorage.removeItem(k); count++; });
        localStorage.removeItem(RECENT_KEY); // derived from the cache before v1.17; purge it too
        localStorage.removeItem(CHIPS_KEY);
        const msg = count > 0
            ? `Purged ${count} cached entries. Reload the page to fetch fresh data.`
            : 'Cache is already empty.';
        if (typeof GM_notification === 'function') {
            GM_notification({ text: msg, title: 'Steam Enhancer', timeout: 3000 });
        } else {
            alert(msg);
        }
    });
    // ==================== BOOT ====================
    const isSinglePost = (document.body.classList.contains('single')
                          || (!Resolver.isListPath(location.pathname, location.search)
                              && document.querySelectorAll('article.post').length === 1))
                      && !Resolver.isNonGamePost(location.pathname, document.querySelector('article.post')?.className);
    let activeCard = null;
    if (isSinglePost) {
        activeCard = new SteamCard();
        activeCard.init();
    } else if (Settings.get('showListChips')) {
        ListChips.init();
    }
    // ── Auto-theme: re-detect when the host page changes its body class.
    //    Coalesce bursts of mutations into one check per animation frame to
    //    avoid running detectTheme() on every class toggle.
    let themeRaf = 0;
    new MutationObserver(() => {
        if (themeRaf) return;
        themeRaf = requestAnimationFrame(() => {
            themeRaf = 0;
            if (getThemePref() !== 'auto') return;
            const next = detectTheme();
            const cur  = (C === LIGHT) ? 'light' : 'dark';
            if (next === cur) return;
            if (activeCard) activeCard._applyTheme();
            else { C = next === 'light' ? LIGHT : DARK; injectStyles(); } // list pages: chips recolor via CSS
        });
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
})();
