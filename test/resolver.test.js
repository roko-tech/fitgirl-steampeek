'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Resolver, Fmt } = require('../fitgirl-steampeek.user.js');

// ── titleFromPath ────────────────────────────────────────────────────────
test('titleFromPath: slug becomes a spaced title', () => {
    assert.equal(Resolver.titleFromPath('/hades-ii-v1-0/'), 'hades ii v1 0');
});
test('titleFromPath: decodes percent-encoding', () => {
    assert.equal(Resolver.titleFromPath('/caf%C3%A9-game/'), 'café game');
});
test('titleFromPath: malformed encoding keeps the encoded form', () => {
    assert.equal(Resolver.titleFromPath('/bad-%zz-slug/'), 'bad %zz slug');
});
test('titleFromPath: root path yields empty title', () => {
    assert.equal(Resolver.titleFromPath('/'), '');
});

// ── appIdFromHtml (tier-0) ───────────────────────────────────────────────
test('appIdFromHtml: game header asset', () => {
    const html = '<img src="https://cdn.akamai.steamstatic.com/steam/apps/1145360/header.jpg">';
    assert.equal(Resolver.appIdFromHtml(html), '1145360');
});
test('appIdFromHtml: screenshot asset under store_item_assets', () => {
    const html = '<img src="https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1145360/ss_abc123.1920x1080.jpg">';
    assert.equal(Resolver.appIdFromHtml(html), '1145360');
});
test('appIdFromHtml: store_trailers URL', () => {
    const html = '<video src="https://store.akamai.steamstatic.com/store_trailers/2358720/trailer.mp4">';
    assert.equal(Resolver.appIdFromHtml(html), '2358720');
});
test('appIdFromHtml: legacy akamaihd CDN with capsule asset', () => {
    const html = '<img src="https://cdn.steamcdn-a.akamaihd.net/steam/apps/70/capsule_616x353.jpg">';
    assert.equal(Resolver.appIdFromHtml(html), '70');
});
test('appIdFromHtml: movie thumbnail (per-movie id) does NOT match', () => {
    const html = '<img src="https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/257074535/hash123/movie_600x337.jpg">';
    assert.equal(Resolver.appIdFromHtml(html), null);
});
test('appIdFromHtml: no Steam asset yields null', () => {
    assert.equal(Resolver.appIdFromHtml('<p>plain post about a game</p>'), null);
});

// ── pickSearchResult ─────────────────────────────────────────────────────
test('pickSearchResult: exact normalized match beats list order', () => {
    const items = [{ id: 1, name: 'Hades II' }, { id: 2, name: 'Hades' }];
    assert.equal(Resolver.pickSearchResult(items, 'hades').id, 2);
});
test('pickSearchResult: exact match ignores punctuation and case', () => {
    const items = [{ id: 1, name: 'Half-Life 2: Episode One' }, { id: 2, name: 'Half-Life 2' }];
    assert.equal(Resolver.pickSearchResult(items, 'half life 2').id, 2);
});
test('pickSearchResult: a DLC that merely contains the title is rejected (live: Astro Bot)', () => {
    const items = [{ id: 2232520, name: 'Sackboy™: A Big Adventure - ASTRO BOT Costume' }];
    assert.equal(Resolver.pickSearchResult(items, 'astro bot'), null);
});
test('pickSearchResult: unrelated results yield null instead of the first item (live: God of War III)', () => {
    const items = [{ id: 694780, name: 'SUPER ARMY OF TENTACLES 3, Winter Outfit Pack I: War of the Old Gods' }];
    assert.equal(Resolver.pickSearchResult(items, 'god of war 3 remastered'), null);
});
test('pickSearchResult: a name starting with the edition-less title wins, shortest first (live: Witcher 3)', () => {
    const items = [
        { id: 5006530, name: 'The Witcher 3: Wild Hunt — Songs of the Past' },
        { id: 292030, name: 'The Witcher 3: Wild Hunt — Remastered' },
        { id: 1229320, name: 'The Witcher 3: Wild Hunt — Remastered Soundtrack' }
    ];
    assert.equal(Resolver.pickSearchResult(items, 'the witcher 3 wild hunt game of the year edition').id, 292030);
});
test('pickSearchResult: an exact match beats a longer prefix match', () => {
    const items = [{ id: 2138330, name: 'Cyberpunk 2077: Phantom Liberty' }, { id: 1091500, name: 'Cyberpunk 2077' }];
    assert.equal(Resolver.pickSearchResult(items, 'cyberpunk 2077').id, 1091500);
});

// ── matchScore ───────────────────────────────────────────────────────────
test('matchScore: a version tail is dropped from the title', () => {
    assert.equal(Resolver.matchScore('Hades II', 'hades ii v1 0'), 2);
});
test('matchScore: apostrophes and trademark signs do not matter', () => {
    assert.equal(Resolver.matchScore("Assassin's Creed Black Flag Resynced", 'assassins creed black flag resynced'), 3);
    assert.equal(Resolver.matchScore('EA SPORTS FC™ 27', 'ea sports fc 27'), 3);
});
test('matchScore: a numbered title does not accept a different entry of the series', () => {
    assert.equal(Resolver.matchScore('God of War', 'god of war 3 remastered'), 0);
    assert.equal(Resolver.matchScore('Hades II', 'hades'), 0);
});
test('matchScore: the core must keep a real word (no "The …" wildcard)', () => {
    assert.equal(Resolver.matchScore('The Forest', 'the game'), 0);
});
test('matchScore: accented names match their ASCII slugs', () => {
    assert.equal(Resolver.matchScore('God of War Ragnarök', 'god of war ragnarok'), 3);
    assert.equal(Resolver.matchScore('Ōkami HD', 'okami hd'), 3);
    assert.equal(Resolver.matchScore('Sniper Elite: Résistance', 'sniper elite resistance deluxe edition'), 2);
});
test('matchScore: a longer name is accepted only when the extra words name an edition', () => {
    assert.equal(Resolver.matchScore('Dying Light: The Beast', 'dying light'), 0);
    assert.equal(Resolver.matchScore('Persona 5 Tactica', 'persona 5'), 0);
    assert.equal(Resolver.matchScore('Silent Hill f', 'silent hill'), 0);
    assert.equal(Resolver.matchScore("Ghost of Tsushima DIRECTOR'S CUT", 'ghost of tsushima'), 1);
    // The title's own DLC; the base-game redirect then lands on the game (live: HITMAN 3).
    assert.equal(Resolver.matchScore('HITMAN 3 - Deluxe Pack', 'hitman 3'), 1);
});

// ── isConsolePort / isNonGamePost ────────────────────────────────────────
test('isConsolePort: recompiled and emulated posts', () => {
    assert.equal(Resolver.isConsolePort('ASTRO BOT – V1.019.000 (RECOMPILED FOR PC V1.2.33)'), true);
    assert.equal(Resolver.isConsolePort('GRAND THEFT AUTO 6 – XBOX RECOMPILE'), true);
    assert.equal(Resolver.isConsolePort('SOME SWITCH GAME – V1.0.2 + SWITCH EMULATORS'), true);
    assert.equal(Resolver.isConsolePort('CYBERPUNK 2077: ULTIMATE EDITION – V2.5 + ALL DLCS'), false);
    assert.equal(Resolver.isConsolePort(undefined), false);
});
test('isNonGamePost: digest category and digest/upcoming slugs', () => {
    assert.equal(Resolver.isNonGamePost('/updates-digest-for-december-1-2026/', 'post category-updates-digest'), true);
    assert.equal(Resolver.isNonGamePost('/upcoming-repacks-10/', 'post category-uncategorized'), true);
    assert.equal(Resolver.isNonGamePost('/cyberpunk-2077/', 'post category-lossless-repack'), false);
});

// ── Fmt ──────────────────────────────────────────────────────────────────
test('ratingStars: exact verdicts, not substring hits', () => {
    assert.equal(Fmt.ratingStars('Mostly Positive'), '★★★½☆');
    assert.equal(Fmt.ratingStars('Very Negative'), '★☆☆☆☆');
    assert.equal(Fmt.ratingStars('Overwhelmingly Negative'), '☆☆☆☆☆');
    assert.equal(Fmt.ratingStars('3 user reviews'), '☆☆☆☆☆');
});
test('bbcodeToText: strips Steam tags, keeps other brackets, collapses whitespace', () => {
    assert.equal(Fmt.bbcodeToText('[h1]Score[/h1]\n[b]9[/b] [10/10] [1]'), 'Score 9 [10/10] [1]');
    assert.equal(Fmt.bbcodeToText('[list][*]fast[*]fun[/list]'), '• fast • fun');
    assert.equal(Fmt.bbcodeToText('[url=https://x.test]site[/url]'), 'site');
});
test('bbcodeToText: collapsed previews keep spoilers hidden', () => {
    assert.equal(Fmt.bbcodeToText('Great. [spoiler]Aerith dies[/spoiler] Cried.'), 'Great. (spoiler) Cried.');
});
test('bbcodeToHtml: escapes first, then emits only fixed tags', () => {
    assert.equal(Fmt.bbcodeToHtml('[b]<img src=x onerror=alert(1)>[/b]'), '<b>&lt;img src=x onerror=alert(1)&gt;</b>');
    assert.equal(Fmt.bbcodeToHtml('[h2]Title[/h2] [spoiler]twist[/spoiler]'), '<b>Title</b> <span class="se-spoiler" title="Spoiler">twist</span>');
    assert.equal(Fmt.bbcodeToHtml('[url="javascript:alert(1)"]x[/url]'), 'x');
    assert.equal(Fmt.bbcodeToHtml('a[hr][/hr]\n\n\n \nb\n'), 'a\n\nb');
});
test('pickSearchResult: empty or missing items yield null', () => {
    assert.equal(Resolver.pickSearchResult([], 'x'), null);
    assert.equal(Resolver.pickSearchResult(undefined, 'x'), null);
});

// ── appIdFromManualValue ─────────────────────────────────────────────────
test('appIdFromManualValue: full store URL', () => {
    assert.equal(Resolver.appIdFromManualValue('https://store.steampowered.com/app/70/Half-Life/'), '70');
});
test('appIdFromManualValue: bare short appid with whitespace', () => {
    assert.equal(Resolver.appIdFromManualValue('  70 '), '70');
});
test('appIdFromManualValue: bare long appid', () => {
    assert.equal(Resolver.appIdFromManualValue('1145360'), '1145360');
});
test('appIdFromManualValue: garbage yields null', () => {
    assert.equal(Resolver.appIdFromManualValue('not a steam thing'), null);
});

// ── isListPath ───────────────────────────────────────────────────────────
test('isListPath: archive and pagination paths are list pages', () => {
    assert.equal(Resolver.isListPath('/tag/action/', ''), true);
    assert.equal(Resolver.isListPath('/category/updates/', ''), true);
    assert.equal(Resolver.isListPath('/page/2/', ''), true);
    assert.equal(Resolver.isListPath('/author/fitgirl/', ''), true);
});
test('isListPath: search query is a list page', () => {
    assert.equal(Resolver.isListPath('/', '?s=hades'), true);
});
test('isListPath: a game slug is not a list page', () => {
    assert.equal(Resolver.isListPath('/hades-ii/', ''), false);
});
