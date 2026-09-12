# ADR 0007 — Keyword search is a picker, not an automatic ladder rung

- **Status** Accepted
- **Date** 2026-09-11
- **Deviates from** PRD §6.2 (rung order), §6.3 (the attribution claim), F-8 (the
  lower bound). **Answers** §12.5.

## Context

§6.2 lists keyword image search as rung 5 of a ladder "evaluated in order; the
first success wins". Read literally, that is automatic: a card with keywords and
no better image gets the top search result. F-8 says the opposite — "never
auto-assigned silently — the choice is the encoding act" — and §2 makes that
choice the product's central mechanism.

Measurements against the live Openverse API on 2026-09-11 added constraints:

- Anonymous limits, from response headers: **20 searches/minute and 200/day**,
  plus 1,000 thumbnail fetches/day, per IP. Every request reaches Openverse from
  the deployment's IP.
- An **uncached search took 7–9 seconds** to first byte; a cached one, 0.1s.
- Openverse **ANDs query terms** ("octopus" 240 results, "lighthouse" 240, both
  81), so F-7's intersection needs no client-side logic.
- The `/thumb/` endpoint content-negotiates: an explicit image-type `Accept`
  with no wildcard is answered with **406 and a JSON body**.

## Decision

### 1. Rung 5 is reached by a person, never by a job

After a save, if the card landed on a typeset placeholder and has keywords, the
save sheet opens the candidate picker. One tap chooses and locks the card
(`setVisual` in `user` mode). "Keep the typeset card" leaves it unlocked, so
rung 4 enrichment may still upgrade it. YouTube and GitHub cards do not open the
picker: they already have a recognisable picture, and interrupting that save
would cost the ten-second capture target (§4).

Automatic enrichment covers rungs 2–4 only. Search results never enter a card
without a tap.

### 2. The F-9 guard, and where it goes beyond the PRD

Candidates are fingerprinted with dHash, from their thumbnails, in the image
worker. A candidate is excluded when it is within Hamming distance 10 of:

- **any image already in the library** — F-9 as written; or
- **a candidate already chosen for this picker** — not in the PRD. Providers
  index the same photograph from several sources, and a picker showing it twice
  is a weaker choice that lets the duplicate into the library next time.

Selection is order-preserving, so the provider's relevance ranking survives the
filter. It is property-tested, including idempotence.

The guard also applies to **rung 4**. Sites without per-article images serve the
same default OG image on every page, so five saved posts from one blog would
otherwise become five identical tiles — the wallpaper failure F-9 exists to
prevent, arriving by another rung. A rung 4 image near an existing one is
declined and the card keeps its typeset visual.

Real-browser checks (`npm run check:worker`) confirm the threshold is workable:
a textured test image stays within distance 1 across a 4× downscale, a
non-integer rescale and JPEG recompression at quality 0.4, while a different
image lands at 36.

### 3. Widening, and the 6–9 bound

Two keywords are searched as an intersection first, because that is where the
strange, specific images are (F-7). If fewer than six distinct, usable
candidates survive, each keyword is searched alone and its results are appended
*behind* the intersection's. That is at most three upstream calls.

**Deviation from F-8.** "Exactly 6–9 candidates" is enforced as an upper bound
and as the trigger for widening, not as a floor. If widening still leaves fewer
than six, the picker shows what survived and says why. Hiding three good images
to satisfy a count would be a dead end, which F-5 forbids in spirit.

### 4. The §12.5 quality bar

§12.5 asks for a minimum quality bar before falling through to a quote card, and
whether it can be measured. It can:

- at least **300×150** — half the grid variant's width, below which a tile is
  upscaled on any 2× display; and
- aspect ratio within **3:1** either way, past which an uncropped masonry tile
  (F-14) is a sliver or a banner.

The bar applies to rung 4 images and to search candidates, using the original's
reported dimensions where the provider gives them. It does not apply to a shared
screenshot (the user's own choice) or to YouTube and GitHub, whose sizes are
known. `features/visual/quality.ts`, unit-tested.

### 5. Attribution is stored

**Deviation from §6.3**, which calls Openverse "no attribution friction". That
is true of the API (no key) but not of the licences. CC BY and BY-SA, most of
the index, require attribution whenever the work is shared, and the §9.4 export
is a copy leaving the device. The picker stores the provider's credit line on
the visual (`attribution`) at pick time, because it cannot be reconstructed
later from a URL.

### 6. Proxying details the measurements forced

- `/api/images` gets a **15-second** upstream timeout rather than the guard's
  6-second default, which would have failed every uncached query.
- `/api/image` sends a browser-style `Accept`. The content-type allowlist
  remains the security control; `Accept` is only a preference, and the explicit
  list blanked every picker tile.
- `/api/image` has its own rate limit (150/min per IP). One picker session
  proxies around 70 images, and the scraper's limit of 20 throttled the app's
  own first search.

## Rejected

- **Auto-assigning the top result** as a literal reading of §6.2. It violates
  F-8, and without a person looking there is no quality control at all.
- **Calling Openverse directly from the browser.** Its CORS would allow it, but
  it sends the user's IP and keywords to a third party (§9.3), and the response
  would reach IndexedDB unsanitised.
- **Unsplash as the v1 provider.** It needs an API key, and its API guidelines
  require hotlinking image URLs, which conflicts with §9.3's proxy-not-hotlink
  rule. Worth re-reading before it becomes a v2 provider.

## Consequences

- The picker needs the network. Offline, a card saves on its typeset visual,
  which is valid (F-5), and can be given a picture later.
- **200 searches a day across every user of a deployment** is the binding limit.
  Register Openverse client credentials before real use; see HANDOFF.md.
- The picker decodes up to 60 thumbnails in the worker for one save. They are
  fetched through the same-origin proxy, which the service worker caches, so the
  tiles themselves render from that cache.

## Revisit when

A second provider lands (the provider interface is `ImageSearchProvider`), or if
the picker is skipped more often than used. That would mean the keyword-to-image
thesis in §2 is not holding and needs a different interaction, not a tuned
threshold.
