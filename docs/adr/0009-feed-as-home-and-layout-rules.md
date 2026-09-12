# ADR 0009 — The feed is home, ungated, and laid out from stored geometry

- **Status** Accepted
- **Date** 2026-09-12
- **Deviates from** F-14 (tall tiles are clamped), §7.3 (no `IntersectionObserver`
  or `content-visibility`). **Answers** §12.1, §12.4.

## Context

Phase 3 needed a home screen, and two of the PRD's open questions decide what it
is: whether the feed replaces the board grid or sits beside it (§12.1), and
whether the feed is withheld until the library reaches ~150 cards (§12.4).

The layout rules left edges open too. F-14 says native ratios, never cropped,
which one kind of input cannot survive. §7.3 suggests `IntersectionObserver`
and `content-visibility: auto` for loading, in a design where the packer
already knows where every tile is. And the card view needed a focus trap,
Escape handling and a URL, without a dialog library.

## Decision

### 1. The feed replaces the diagnostic home (§12.1)

There is no board grid to be a sibling of: boards have no UI yet. The feed is
F-19's answer to "why am I opening this app now", and a tab beside it would put
a list back on the first screen. A card opens over the feed at `/card/{id}`, so
Back closes it and the feed underneath keeps its place and its epoch.

The Phase 0–2 diagnostics moved to `/diagnostics`, linked from the view sheet,
because library counts on home are what F-18 forbids.

### 2. No library-size gate (§12.4)

A gate is a dead end for exactly the user it is meant to protect: someone with
ten cards, in the first sessions, when a habit forms or does not. The ranking
already degrades gracefully. Repeat suppression is a penalty rather than a
filter (§7.2), so a tiny library still has an order; in the Wander simulation a
150-card library is fully covered, with new saves shown within 1.5 days. An
empty library gets an empty state that says how to save, and nothing else.

### 3. Tile ratios clamp between 1:2 and 3:1 (deviation from F-14)

Everything that passes the §12.5 quality bar (ADR 0007) is already inside
3:1, so the clamp only ever changes one input: a shared scrolling screenshot
(F-3), which is the user's own image and bypasses the bar. At 1080×6000, an
uncropped tile in a 194px phone column is 1,078px tall — one card taller than
the screen. Tiles past 1:2 crop from the top (`object-position: center top`),
where a screenshot's content starts; the card view shows the whole image.
Pinterest truncates very tall pins in its home feed for the same reason.

### 4. Geometry, not observers (deviation from §7.3)

`core/algo/masonry.ts` places every card before any image loads, so what is on
screen is a binary search per column over boxes the feed already holds. The
virtualiser, the overscan band, dwell-based views (`seen.ts`) and spatial
keyboard navigation all read that one geometry. An `IntersectionObserver` per
tile would re-derive the same answer at the cost of a callback per tile.

Each tile is `contain: strict`, which is correct only because its size is known
before paint. `content-visibility: auto` was not used: it needs
`contain-intrinsic-size` per element and skips rendering the virtualiser has
already skipped by not mounting. Images use `loading="lazy"` and
`decoding="async"` on the synthetic blob URL (ADR 0003).

Heights come **only** from stored ratios, never from a decoded image. A tile
that waited for its image would shift everything below it in its column.

### 5. A late ratio change never moves what is on screen

Enrichment or a pick can change a card's ratio after the epoch was ranked and
packed. The new ratio is applied only when the card is wholly below the
viewport, which `tests/masonry.test.ts` proves moves nothing above it. A tile
at or above the viewport keeps its box until the next epoch; its new picture is
shown in the old box with `object-fit: cover`. Re-packing it would move every
tile below it in its column — layout shift against §9.1's 0.05, and the tile
the user is looking at jumping away.

### 6. Native modal `<dialog>` for the card view and the view sheet

`showModal()` puts the dialog in the top layer, makes the page behind it inert
and turns Escape into a `cancel` event: the focus trap §9.2 needs, from the
platform. The route owns open and closed. The dialog is unmounted rather than
`close()`d, so the view and the URL cannot disagree, and `cancel` is
intercepted so Escape steps back a stage before it leaves the card.

Unmounting a modal dialog drops focus to `<body>`, so the feed returns it to the
tile that opened the card. Both of the first implementation's bugs here were
invisible to unit tests and found by `scripts/check-feed.mjs` in Chromium:

- **Focus did not return.** The tile was already the active one, so setting it
  active again caused no render, and the focus waited for a render that never
  came. A mounted tile is now focused directly.
- **The feed jumped back to a closed card.** The return effect depended on the
  layout, so every new epoch re-ran it. After a pull-to-refresh or a mode switch
  the page scrolled to `scrollY` 241,515 — the card closed minutes earlier, at
  its position in the new order. Each return request is now honoured once.

## Verified

`npm run check:feed`, 2,000 cards, emulated 412×915 phone at 4× CPU, three
runs: CLS 0 on load every time; at most 150 elements (101 at the top) and 24
mounted tiles (16) across a 20,900px touch scroll; a tile with a deleted variant
renders typeset; Tab, arrows, Enter, Escape and focus return; tap, long press
and pull-to-refresh; F-6's confirmation; reduced motion.

## Rejected

- **Feed and boards as sibling tabs.** Nothing to put in the second tab yet, and
  a list-shaped tab one tap from home works against F-18.
- **A gate at ~150 cards.** See §2.
- **CSS `column-count` masonry.** Fills column by column, which discards the
  ranked order (§7.3).
- **A virtualisation library.** Masonry needs the position cache anyway, the
  libraries that do masonry spend initial-JS budget (§9.1), and the geometry
  here is ~200 lines of property-tested pure functions.
- **A focus-trap library.** The platform's modal dialog is the trap.

## Revisit when

Boards get a UI (the §12.1 question returns); new users with small libraries
churn in the first week (§12.4); or scrolling screenshots turn out to be
recognised by a part other than their top.
