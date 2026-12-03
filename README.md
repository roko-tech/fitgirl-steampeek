# FitGirl SteamPeek

A userscript that adds a compact Steam info card to FitGirl Repacks pages, giving you ratings, trailers, screenshots, and reviews without leaving the site.

![Violentmonkey](https://img.shields.io/badge/Violentmonkey-compatible-green) ![Tampermonkey](https://img.shields.io/badge/Tampermonkey-compatible-green) ![License](https://img.shields.io/badge/license-MIT-blue)

## Features

- **Steam Ratings** — star rating, review score, positive percentage bar, plus Steam's **Recent Reviews** verdict (last 30 days, the same count the store shows; hidden under 10 reviews)
- **Metacritic Score** — colored badge (green/yellow/red) linked to the Metacritic page
- **Steam Deck & Proton** — ProtonDB community tier and Valve's official Steam Deck verdict (Verified/Playable/Unsupported); click a pill to open the ProtonDB reports or the Steam store page
- **PCGamingWiki & SteamDB** — one-click links to the game's fixes, DRM/Denuvo and anti-cheat info, and to its price, player and update history
- **Price & Savings** — current Steam price, live discount, or “Free to Play”
- **System Requirements** — minimum/recommended specs in a dedicated tab
- **DRM & Account Notices** — Denuvo/DRM and third-party-account warnings straight from Steam
- **Wrong Game? Picker** — an inline picker of Steam search candidates (with thumbnails) to fix resolution in one click, plus a paste-a-URL fallback. Your pick is remembered for that page (it survives Refresh, cache expiry, and script updates); **↺ Auto-detect** in the picker forgets it
- **Recently Viewed** — a collapsible list of the games you last looked at, served from the local cache
- **Rating Chips on List Pages** — the home page, tags, categories and search results get a small ★ rating chip under each post title, linking to the Steam store. Chips load as you scroll (two requests at a time), are kept for 24 hours, and reuse anything already known, so a revisit costs no requests. Search results only show excerpts, so there only games you've opened get a chip
- **Settings** — a ⚙ panel to toggle sections (compat pills, feature pills, description, PCGamingWiki/SteamDB links, list-page chips), pick the default tab/review sort/theme, and start collapsed. The panel lives in the card, so open any game page to change the list-page chip setting
- **Game Info Bar** — price, release date, developer, genres, plus platform / controller / co-op / DLC / maturity signals and a short description
- **Trailers** — watch Steam trailers in a fullscreen lightbox with HLS streaming support, navigate between trailers with arrow keys
- **Screenshots** — browse every Steam screenshot in a lightbox overlay with keyboard navigation
- **Compact Media** — one row of trailers and two rows of screenshots, with **Show all N** for the rest; on phones they become a swipe strip
- **Accessible Lightboxes** — dialog roles, labelled controls, focus trap/restore, and mobile-friendly touch targets
- **Most Helpful Reviews** — filter (Positive/Negative) and sort (Helpful/Recent) the review list inline, and **Load more** 15 at a time; Steam's review formatting is rendered, with playtime at review and Steam Deck / Early Access / free-copy flags
- **Smart Caching** — caches Steam data in localStorage (7-day expiry) with automatic quota management
- **3-Tier URL Resolution** — finds the Steam page via the embedded trailer/asset URL on the FitGirl page, then the Steam Search API by URL slug, then CS.RIN.RU as a last resort
- **Light & Dark Mode** — auto-detects the page theme (and re-detects when the page toggles theme) and adapts colors
- **Purge Cache** — menu command in Violentmonkey/Tampermonkey to clear all cached data
- **Auto-Update** — automatically checks GitHub for new versions

## Installation

1. Install [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/)
2. Click the link below to install the script:

   **[Install FitGirl SteamPeek](https://github.com/roko-tech/fitgirl-steampeek/raw/master/fitgirl-steampeek.user.js)**

3. Visit any game page on [FitGirl Repacks](https://fitgirl-repacks.site/) — the Steam info card appears automatically

## Screenshots

### Light Mode

| Trailers | Screenshots | Reviews |
|---|---|---|
| ![Light Trailers](screenshots/light-trailers.png) | ![Light Screenshots](screenshots/light-screenshots.jpg) | ![Light Reviews](screenshots/light-reviews.png) |

### Dark Mode

| Trailers | Screenshots | Reviews |
|---|---|---|
| ![Dark Trailers](screenshots/dark-trailers.png) | ![Dark Screenshots](screenshots/dark-screenshots.jpg) | ![Dark Reviews](screenshots/dark-reviews.png) |

## How It Works

When you open a game page on FitGirl Repacks, the script:

1. Locates an anchor inside the post (the CS.RIN.RU discussion link, falling back to the post body)
2. Resolves the Steam Store URL through a 3-tier chain:
   1. **Page DOM** — extracts the Steam app ID directly from the embedded Steam trailer or screenshot URL that FitGirl hot-links from Steam's CDN (zero network calls)
   2. **Steam Search** — falls back to the Steam store-search API, using the URL slug as the query and progressively shortening it until the API returns results; only a confident name match is accepted, otherwise the card offers the picker instead of guessing
   3. **CS.RIN.RU** — last resort, scrapes the linked discussion thread (requires you to be logged in)

   If the result is a DLC or soundtrack, the card shows its base game. Console ports (recompiled/emulated) are not searched, and Updates Digest / Upcoming Repacks posts get no card.
3. Fetches game details and reviews from the Steam API
4. Renders a compact card with ratings, game info, and tabbed media panels

## Permissions

| Permission | Reason |
|---|---|
| `store.steampowered.com` | Fetch game details, search, and Steam Deck compatibility |
| `api.steampowered.com` | Fetch reviews, rating summaries and recent-review counts |
| `cs.rin.ru` | Fallback Steam URL extraction (requires login) |
| `www.protondb.com` | Fetch ProtonDB / Steam Deck Proton compatibility tier |
| `cdn.jsdelivr.net` | Load hls.js for trailer streaming |

## Development

The resolution and formatting logic (title extraction, tier-0 appid matching, search-result picking, DLC → base game, review BBCode, Steam's verdict thresholds) is pure and unit-tested:

```
node --test
```

## Cache Management

The script caches Steam data in `localStorage` to avoid repeated API calls. Cache entries expire after 7 days.

List-page chips are kept separately for 24 hours (the resolved app id longer). Purging clears them too.

To manually clear all cached data:
- Click the Violentmonkey/Tampermonkey icon in your browser toolbar
- Select **Purge Steam Enhancer Cache** from the script menu

## License

MIT
