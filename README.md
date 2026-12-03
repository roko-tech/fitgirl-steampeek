# FitGirl SteamPeek

A userscript that adds a compact Steam info card to FitGirl Repacks pages, giving you ratings, trailers, screenshots, and reviews without leaving the site.

![Violentmonkey](https://img.shields.io/badge/Violentmonkey-compatible-green) ![Tampermonkey](https://img.shields.io/badge/Tampermonkey-compatible-green) ![License](https://img.shields.io/badge/license-MIT-blue)

## Features

- **Steam Ratings** — star rating, review score, positive percentage bar
- **Metacritic Score** — colored badge (green/yellow/red) linked to the Metacritic page
- **Steam Deck & Proton** — ProtonDB community tier and Valve's official Steam Deck verdict (Verified/Playable/Unsupported)
- **PCGamingWiki** — one-click link to the game's fixes, DRM/Denuvo, and anti-cheat info
- **Price & Savings** — current Steam price, live discount, or “Free to Play”
- **System Requirements** — minimum/recommended specs in a dedicated tab
- **DRM & Account Notices** — Denuvo/DRM and third-party-account warnings straight from Steam
- **Wrong Game? Picker** — an inline picker of Steam search candidates (with thumbnails) to fix resolution in one click, plus a paste-a-URL fallback. Your pick is remembered for that page (it survives Refresh, cache expiry, and script updates); **↺ Auto-detect** in the picker forgets it
- **Recently Viewed** — a collapsible list of the games you last looked at, served from the local cache
- **Settings** — a ⚙ panel to toggle sections (compat pills, feature pills, description, PCGamingWiki), pick the default tab/review sort/theme, and start collapsed
- **Game Info Bar** — price, release date, developer, genres, plus platform / controller / co-op / DLC / maturity signals and a short description
- **Trailers** — watch Steam trailers in a fullscreen lightbox with HLS streaming support, navigate between trailers with arrow keys
- **Screenshots** — browse screenshots in a lightbox overlay with keyboard navigation
- **Accessible Lightboxes** — dialog roles, labelled controls, focus trap/restore, and mobile-friendly touch targets
- **Most Helpful Reviews** — filter (Positive/Negative) and sort (Helpful/Recent) the review list inline; Steam's review formatting is rendered, with playtime at review and Steam Deck / Early Access / free-copy flags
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
| `store.steampowered.com` | Fetch game details, reviews, search, and Steam Deck compatibility |
| `cs.rin.ru` | Fallback Steam URL extraction (requires login) |
| `www.protondb.com` | Fetch ProtonDB / Steam Deck Proton compatibility tier |
| `cdn.jsdelivr.net` | Load hls.js for trailer streaming |

## Development

The resolution logic (title extraction, tier-0 appid matching, search-result picking) is pure and unit-tested:

```
node --test
```

## Cache Management

The script caches Steam data in `localStorage` to avoid repeated API calls. Cache entries expire after 7 days.

To manually clear all cached data:
- Click the Violentmonkey/Tampermonkey icon in your browser toolbar
- Select **Purge Steam Enhancer Cache** from the script menu

## License

MIT
