# Kindling — Product Requirements Document

**Version** 0.1 · Draft
**Type** Local-first PWA · single-user personal tool
**Status** Pre-build

---

## 1. Problem

Saved content dies. Bookmarks, Keep notes, LinkedIn "saved posts", YouTube "Watch later" — all of them accumulate indefinitely and are never revisited, because:

1. **Text is unrecognisable at a glance.** A list of 200 titles is not browsable. You cannot skim it, so you don't.
2. **Retrieval is circular.** To search for something you must remember it exists. The items most worth resurfacing are exactly the ones you've forgotten, and so exactly the ones you will never query for.
3. **Saving is context-free.** A bare URL tells future-you nothing about why it mattered, so re-opening it means re-reading the whole thing to decide if it's relevant.

Existing tools fail at different points. Pinterest solves (1) and (2) but only for content that arrives with imagery and is authored by strangers. Raindrop/Pocket/Keep solve capture and storage but present the result as a list, which is a landfill with a search box.

## 2. Product thesis

> Give every saved item a **user-chosen visual identity**, then present the library as a **browsable, shuffled, mood-filtered feed** rather than a chronological list.

Two mechanisms carry the whole product:

**Keyword-to-image.** On save, the user types one or two keywords — deliberately *associative*, not descriptive — and picks an image from search results. "Octopus" for an article on distributed caching. This does three jobs in one interaction: it produces the visual hook, it creates the tag, and the act of choosing encodes the memory. Self-generated cues are dramatically more retrievable than assigned ones.

**Modes.** A mode is a saved weighted query with a name and a palette — *Build*, *Learn*, *Skim*, *Wander*. It answers the question "why am I opening this app right now", which is the question a notes app has no answer to. Pull-to-refresh reshuffles the feed within the active mode.

Everything is stored on-device. No account, no server-side user data, fully functional offline.

## 3. Non-goals

Explicitly out of scope. Each of these has been considered and rejected for v1.

| Not building | Why |
|---|---|
| Sharing, social, public boards | Changes what the user is willing to save. Kills the value of the tool. |
| Multi-device sync | Large complexity (conflict resolution, auth, hosting). Deferred to v2 with a documented migration path. |
| Spaced-repetition drilling / notifications | Rejected by the user. Revisiting is pull-based and voluntary. |
| Nested folders | Tags plus modes cover it. Nesting becomes a maintenance chore. |
| Full-article archiving / reader mode | Different product. Kindling points at content, it doesn't host it. |
| AI-generated summaries of saved items | Undermines the premise that the user's own compression is the memory hook. |

## 4. Users and jobs

Single persona: the builder-hoarder. Saves project ideas, technical videos, career posts, repos. High save rate, near-zero revisit rate.

Jobs to be done, in priority order:

1. *When I see something worth keeping on my phone, save it in under ten seconds without leaving the app I'm in.*
2. *When I have ten idle minutes, browse my own saved things pleasurably enough that I keep scrolling.*
3. *When I'm about to start a weekend project, see only my buildable ideas.*
4. *When I half-remember something, find it by the association I made, not the title I forgot.*

## 5. Core concepts

**Card** — the atomic unit. Has a title, an optional source URL, an optional note, a set of keywords, and exactly one visual (a chosen image, or a typeset quote card).

**Visual** — mandatory. Resolved through a fallback ladder (§6.2). A card without a visual cannot exist; this is the central constraint that makes the grid work.

**Keyword** — user-authored, doubles as tag and as image query. Arbitrary association is encouraged over accurate description.

**Board** — user-created collection. A card may belong to several. Board sets a palette.

**Mode** — a named set of tag weights + filters + palette. Drives feed ranking. Creatable in one tap from the current filter state.

**Feed** — the home surface. Virtualised masonry grid, ranked and shuffled per §7.1.

---

## 6. Functional requirements

### 6.1 Capture

**F-1 · Share Target capture (P0).** The PWA registers as a Web Share Target so it appears in the Android share sheet from YouTube, LinkedIn, Chrome, and the gallery.

```json
"share_target": {
  "action": "/save",
  "method": "POST",
  "enctype": "multipart/form-data",
  "params": {
    "title": "title", "text": "text", "url": "url",
    "files": [{ "name": "image", "accept": ["image/*"] }]
  }
}
```

POST + multipart is required to accept shared screenshots. This is the load-bearing feature of the entire product — capture volume determines whether the feed is ever worth browsing.

*Acceptance:* sharing a YouTube link from the native app opens the save sheet with title and thumbnail pre-filled in under 1.5s on a mid-tier Android device.

**F-2 · Paste capture (P0).** A single input accepting a URL or free text. Type is inferred from the hostname.

**F-3 · Screenshot-first capture (P0).** A shared image becomes a card immediately with no form. Text is extracted asynchronously (§7.7) so it becomes searchable without typing. This is the primary path for LinkedIn, which blocks scraping.

**F-4 · Metadata enrichment (P1).** A server route fetches OG tags for pasted URLs. Must be rate-limited and SSRF-guarded (§9.3).

### 6.2 Visual resolution ladder

Evaluated in order; the first success wins. The user can always override.

1. **Shared image** — used directly.
2. **YouTube** — `i.ytimg.com/vi/{id}/maxresdefault.jpg`, with fallback to `hqdefault` on 404.
3. **GitHub** — `opengraph.githubassets.com` social card.
4. **OG image** from the scraped page.
5. **Keyword image search** (§6.3) — the primary path for text and for pages with weak OG images.
6. **Typeset quote card** (§6.4).
7. **User upload.**

**F-5 · No dead ends.** Every path terminates in a valid visual. A card with a broken image is a P0 bug.

**F-6 · Visuals are immutable once chosen.** The image *is* the card's identity; if it can change, the card cannot be recognised. Changing it requires an explicit "replace image" action with a confirmation.

### 6.3 Keyword image search

**F-7.** The user enters one or two keywords. Two keywords are intersected, which returns stranger and more specific results than either alone and avoids stock-photo blandness.

**F-8 · Candidate grid.** Exactly 6–9 candidates, one tap to choose. Never auto-assigned silently — the choice is the encoding act.

**F-9 · Convergence guard.** Candidates already visually present in the library are excluded, using perceptual hashing (§7.4). Enforces that the same keyword yields a different image every time. Without this, the grid degrades into wallpaper and recognisability collapses.

**F-10 · Keyword becomes tag.** No separate tagging step exists anywhere in the product. Tagging happens as a side effect of getting a picture — this is how the "nobody tags things" problem is solved.

*Source:* Openverse (CC-licensed, no key, no attribution friction) for v1. Unsplash/Pexels behind a provider interface for v2.

### 6.4 Typeset quote cards

**F-11.** Text-only saves render as a typeset card: a pull quote of ≤140 characters, chosen by the user from their note.

**F-12 · Template set.** Six visually distinct templates, auto-selected by text length, overridable by tap:

| Template | Trigger | Treatment |
|---|---|---|
| `shout` | ≤ 24 chars | Huge type, tight leading, fills the card |
| `field` | 25–60 | Medium type on a saturated ground |
| `essay` | 61–110 | Small serif, light ground, generous margin |
| `depth` | 61–110 | Type over a dark gradient |
| `mark` | any | Oversized opening quote as a graphic element |
| `steps` | contains list markers | Numbered layout |

Template determines aspect ratio, which is what supplies the grid's irregular rhythm.

**F-13 · Render as DOM, not raster.** HTML/CSS in the card. Stays sharp at any density, stays searchable and editable, costs nothing at save time. Rasterise via `satori` only on export.

### 6.5 Feed

**F-14 · Masonry grid.** Native aspect ratios preserved, never cropped to a uniform tile. Uniformity reads as a spreadsheet and defeats browsing.

**F-15 · Image-only by default.** Title revealed on tap/long-press. Text on every card turns the grid back into a list.

**F-16 · Not reverse-chronological.** Ranked and shuffled per §7.1. A chronological feed has a "seen it" boundary that makes revisiting feel like backtracking.

**F-17 · Pull-to-refresh reseeds** the shuffle. Recently-shown suppression (§7.2) prevents immediate repeats.

**F-18 · No counts, timestamps, unread badges, or progress indicators.** Anything that makes browsing feel like an inbox creates obligation, and obligation kills voluntary browsing.

### 6.6 Modes

**F-19.** Four seeded defaults: Build, Learn, Skim, Wander. **Wander is the default surface** and must be the best-tuned.

**F-20.** "Save this view as a mode" from any filter state, so modes accumulate through use rather than through setup.

### 6.7 Search

**F-21.** Client-side full-text over title, note, and keywords, with BM25 ranking (§7.5). Results render in the same masonry grid, not as a list.

**F-22 · Bidirectional association.** Searching a keyword returns the card even when the title is forgotten — the personal symbol system is queryable from either end.

---

## 7. Algorithms

This is where the engineering substance lives. Each subsection names the technique, the reason it's used, and the complexity.

### 7.1 Feed ranking

Not an engagement optimiser. The supply is finite and self-authored, so the objective inverts: **surface what the user has forgotten**, subject to relevance and variety.

**Step 1 — Retrievability decay.** Borrowed from the forgetting-curve model used by FSRS and Anki. For each card, estimate the probability the user currently remembers it:

```
R(t) = exp(-t / S)
```

where `t` is days since `lastSeenAt` and `S` is a per-card stability that grows each time the card is viewed (`S ← S · 1.4`, clamped). Then `staleness = 1 - R(t)`. Cards you've just seen score near 0; cards you saved in March and never opened score near 1.

This is a genuinely better function than linear recency: it saturates, so a 200-day-old card and a 400-day-old card are treated as equally forgotten, which is correct.

**Step 2 — Affinity.** Cosine similarity between the mode's tag-weight vector and the card's tag vector, over a sparse vocabulary.

**Step 3 — Composite score.**

```
score = wA·affinity + wS·staleness + wQ·quality + ε·jitter(seed, cardId)
```

`quality` is a small prior from signals like having a note, having been opened more than once, or belonging to multiple boards. `jitter` is a deterministic hash of `(sessionSeed, cardId)` mapped to [0,1) — deterministic jitter, not `Math.random()`, because pagination must be stable (§7.2).

**Step 4 — Diversity re-ranking (MMR).** Greedy Maximal Marginal Relevance, the standard technique in search and recommender systems for avoiding near-duplicate result sets:

```
MMR(c) = λ·score(c) − (1−λ)·max_{s ∈ selected} sim(c, s)
```

with `sim` as Jaccard over tags (upgraded to embedding cosine in v2). Applied over a sliding window of the last 8 selected cards, so three cards from the same board never sit adjacent. λ ≈ 0.75.

Complexity: `O(n log n)` for scoring, `O(n·k)` for the windowed MMR pass with k=8. At n≈2,000 this is well under a frame budget.

**Design note:** for a library under ~150 cards, ranking barely matters and the feed will feel repetitive within a week regardless. Capture volume is the real dependency. Consider gating the feed surface behind a library-size threshold so its first impression isn't twelve cards on rotation.

### 7.2 Stable shuffle and repeat suppression

Infinite scroll over a shuffled list is a classic correctness trap: if the order is re-randomised on each page fetch, items duplicate across pages and others are never shown.

**Solution:** a seeded PRNG (`mulberry32`, 32-bit state, fast and well-distributed) keyed on a `sessionSeed`. Order is a pure function of `(sessionSeed, filters)`, so page 3 is reproducible without materialising pages 1–2. Pull-to-refresh mints a new seed.

**Repeat suppression:** a rolling LRU of the last ~40 shown card IDs, persisted across refreshes and applied as a score penalty rather than a hard filter (a hard filter starves small libraries). Its absence is instantly noticeable to the user; the fix is cheap.

### 7.3 Masonry layout and virtualisation

**Layout — shortest-column-first greedy packing.** For each card in feed order, place it in whichever column currently has the smallest height, then advance that column by the card's computed height. `O(n · columns)`, single pass, no reflow. This is essentially Pinterest's approach and it beats CSS `column-count`, which fills column-by-column and therefore breaks feed ordering.

Heights are computed from known aspect ratios *before* paint — so store `width`/`height` on every visual at save time. Without this you get cumulative layout shift and the grid jumps while scrolling.

**Virtualisation.** Absolute positioning with a position cache; only cards intersecting the viewport (plus an overscan band) are mounted. Target: constant DOM node count regardless of library size, 60fps scroll on a mid-tier Android device.

**Progressive image loading — ThumbHash.** A ~25-byte perceptual hash stored on the record, decoded to a blurred placeholder that renders instantly with zero network cost. Better than BlurHash: smaller payload, supports alpha, and captures aspect ratio. Combined with `IntersectionObserver`-driven full-image loading and `content-visibility: auto`.

### 7.4 Perceptual hashing for image dedup

Implements F-9. **dHash**, 64-bit:

1. Downsample to 9×8 greyscale on an `OffscreenCanvas`.
2. For each row, compare adjacent pixels → 8 bits × 8 rows = 64-bit fingerprint.
3. Two images are near-duplicates when Hamming distance < 10.

Stored as a `BigInt`; comparison is `popcount(a ^ b)`, single-cycle-ish. Scanning 2,000 hashes is sub-millisecond, so a linear scan is correct here — no index needed.

Gives duplicate-save detection for free: saving the same YouTube video twice is caught even if the URLs differ by tracking params.

### 7.5 Search — inverted index with BM25

Build an in-memory inverted index at boot (`term → postings list`), then rank with Okapi BM25:

```
score(D,Q) = Σ_{q ∈ Q} IDF(q) · ( f(q,D)·(k₁+1) ) / ( f(q,D) + k₁·(1 − b + b·|D|/avgdl) )
```

with `k₁ = 1.2`, `b = 0.75`. Term-frequency saturation and length normalisation are why this beats naive TF-IDF, and implementing it yourself is one of the higher-value learning exercises in the project.

Add a trigram-similarity fallback for typos. Fields are weighted: keywords > title > note.

Index build is `O(total tokens)` and happens in a Web Worker to keep the main thread free. `MiniSearch` is the library escape hatch if you'd rather not hand-roll it — but hand-roll it first.

### 7.6 Semantic search (v2)

`transformers.js` running `all-MiniLM-L6-v2` (quantised, ~23MB, cached by the service worker) → 384-dim embeddings, entirely on-device. Cosine similarity over a few thousand vectors by brute force is under 5ms with a `Float32Array` and a flat layout — **do not reach for HNSW** until well past 50k vectors. Knowing when *not* to add an index is the more impressive judgement call.

Unlocks: "that thing about making APIs faster" finding the caching post, and embedding-based `sim()` in the MMR re-ranker.

### 7.7 Background image and text pipeline

All of this runs in a Web Worker, off the main thread:

- **Decode** via `createImageBitmap`.
- **Resize** to a 600px-wide grid variant plus a 1600px detail variant using `OffscreenCanvas`.
- **Encode** to WebP via `canvas.convertToBlob({ type: 'image/webp', quality: 0.82 })`, with AVIF behind a capability check.
- **Dominant colour** by k-means (k=3) on a downsampled bitmap, for card placeholder tint and board palette derivation.
- **ThumbHash** generation (§7.3).
- **OCR** for shared screenshots via `tesseract.js`, feeding the search index so LinkedIn screenshots become findable without typing.

Queued through a persistent job table so work survives a tab close and resumes on next boot.

### 7.8 Offline and caching strategy

| Asset | Strategy |
|---|---|
| App shell | Precache, cache-first |
| Card images | Cache-first with LRU eviction at a quota ceiling |
| Metadata/search API | Network-first, short timeout, cached fallback |
| Model weights (v2) | Cache-first, immutable |

Quota managed via `navigator.storage.estimate()` with eviction of the least-recently-viewed image blobs. `navigator.storage.persist()` requested on first save to avoid opportunistic eviction.

---

## 8. Tech stack

Chosen for what it teaches as much as for what it does. Rationale matters more than the names.

### Core

| Layer | Choice | Why this one |
|---|---|---|
| Framework | **Next.js 15, App Router** | RSC boundaries, route handlers for the scraper, and the deployment story. The learning value is in understanding what *can't* be a server component in a local-first app. |
| Language | **TypeScript, `strict` + `noUncheckedIndexedAccess`** | Non-negotiable. The second flag is the one most projects skip and the one that catches real bugs. |
| Storage | **IndexedDB via Dexie 4** | Versioned schema with explicit migrations — the local-first equivalent of database migrations, and a genuinely transferable skill. |
| Validation | **Zod** | Parse, don't validate, at every boundary: share-target payloads, scraped metadata, data imported from a backup. |
| Server state | **TanStack Query** | For the scraper and image search routes. Teaches cache invalidation, optimistic updates, retry/backoff. |
| Client state | **Zustand** | Small surface. Avoid Redux ceremony for a single-user app. |
| Styling | **Tailwind + CSS custom properties** | Custom properties carry the per-board/per-mode palettes; Tailwind handles everything else. |
| Workers | **Comlink** | Turns worker `postMessage` plumbing into typed async calls. |
| PWA | **Workbox** via `@serwist/next` | Hand-writing a service worker teaches you more but costs a week. Use Workbox, read its generated output. |

### Quality and tooling

| Concern | Choice | Learning value |
|---|---|---|
| Unit tests | **Vitest** + `fake-indexeddb` | The ranking and BM25 functions are pure — property-test them with `fast-check`. |
| E2E | **Playwright** | Test the share-target flow and offline mode with a real service worker. |
| Lint/format | **Biome** | One tool, fast. |
| Hooks | **Husky + lint-staged** | |
| Commits | **Conventional Commits** + `changesets` | Generates a changelog; makes the repo read like a professional one. |
| CI | **GitHub Actions** | Matrix: typecheck → lint → unit → build → Playwright → Lighthouse CI with a budget gate that fails the build. |
| Monitoring | **Sentry** (errors only) | |
| Decisions | **ADRs** in `/docs/adr` | Short markdown records: "why IndexedDB not SQLite-wasm", "why no sync in v1". This is the single most senior-looking artefact in a repo. |

### Infrastructure

Vercel for the shell and two route handlers (`/api/metadata`, `/api/images`). Upstash Redis for rate limiting and a shared scrape cache. No user data server-side — this is a stated product guarantee and should be enforced architecturally, not by policy.

### Architecture

Feature-sliced, not layer-sliced:

```
src/
  app/                     # routes, share target handler
  features/
    capture/               # share target, paste, enrichment
    visual/                # ladder, templates, image search
    feed/                  # ranking, shuffle, masonry, virtualiser
    search/                # index, BM25, query parsing
    boards/  modes/
  core/
    db/                    # Dexie schema + migrations
    workers/               # image, ocr, index
    algo/                  # pure functions — ranking, mmr, dhash, bm25
  ui/
```

`core/algo` contains no I/O and no framework imports. Everything in it is a pure function with a property test. That separation is what makes the impressive parts of this codebase reviewable — and it's the habit worth building.

---

## 9. Non-functional requirements

### 9.1 Performance budgets (CI-enforced)

| Metric | Target |
|---|---|
| LCP (mid-tier Android, 4G) | < 1.8s |
| INP | < 200ms |
| CLS | < 0.05 (requires stored aspect ratios) |
| Scroll | 60fps at 2,000 cards |
| Initial JS | < 180KB gzipped |
| Save → card visible | < 300ms (optimistic; enrichment async) |

### 9.2 Accessibility

Keyboard-navigable grid with roving tabindex. Visible focus rings. `prefers-reduced-motion` respected. Every card image carries alt text derived from title + keywords. Minimum 4.5:1 contrast on quote-card templates — validate this programmatically, since template ground colours are dynamic.

### 9.3 Security

The metadata scraper is the only meaningful attack surface, and it's a textbook **SSRF** risk. Required controls: allowlist schemes to http/https, resolve DNS and reject private/link-local/loopback ranges before connecting, cap redirects, cap response size, enforce a timeout, strip credentials. Rate-limit per IP. Sanitise all scraped strings through Zod before they reach IndexedDB. Proxy images rather than hotlinking, both for offline caching and to avoid leaking browsing behaviour to third-party hosts.

### 9.4 Data ownership

Export to a single JSON bundle plus an image folder, importable on any device. Since there's no sync, export *is* the backup story and must exist before v1 ships.

---

## 10. Milestones

Each phase is shippable and each teaches something distinct.

**Phase 0 — Foundations (week 1)**
Repo, TS strict, Dexie schema v1, Zod models, CI pipeline, first ADR.
*Learn:* schema design, migrations, CI as a gate.

**Phase 1 — Capture and store (week 2)**
Paste capture, type inference, metadata route handler with SSRF guards, optimistic save.
*Learn:* server/client boundaries, parse-don't-validate, security review.

**Phase 2 — Visuals (weeks 3–4)**
Resolution ladder, keyword image search, candidate picker, quote-card templates, image worker, ThumbHash, dHash dedup.
*Learn:* Web Workers, Canvas/OffscreenCanvas, perceptual hashing, typography as engineering.

**Phase 3 — The feed (weeks 5–6)**
Masonry packing, virtualiser, ranking, seeded shuffle, MMR, modes, pull-to-refresh.
*Learn:* the algorithmic core. Property tests on pure functions.

**Phase 4 — Retrieval (week 7)**
Inverted index, BM25, worker-based indexing, search UI.
*Learn:* information retrieval fundamentals.

**Phase 5 — PWA (week 8)**
Share target, service worker, offline, quota management, export/import.
*Learn:* the platform layer — this is what makes it feel like an app rather than a site.

**Phase 6 — v2 candidates**
On-device embeddings; OCR; sync via a CRDT or an outbox-and-LWW scheme.

---

## 11. Success criteria

Personal-use metrics, measured on yourself over a month post-launch:

- **Capture:** ≥ 5 saves/week sustained. Below this the feed never reaches critical mass and the product fails regardless of quality.
- **Revisit:** ≥ 3 voluntary feed sessions/week, median session > 60s.
- **Retrieval:** at least one instance/week of finding something you'd otherwise have lost.
- **Library health:** > 60% of cards viewed at least once in any 90-day window. This is the real test of the thesis — if most cards are never seen, the feed isn't working and rotation needs revisiting.

## 12. Open questions

1. Does the feed replace the board grid as home, or are they sibling tabs?
2. Does the keyword drive card colour, or is palette purely board-owned?
3. Photographic or typographic dominant register? Mixing real photos and typeset cards in one grid can clash; the more distinctive option is treating *everything* as a typeset card with the link thumbnail as a small inset.
4. Should the feed surface be gated until the library crosses ~150 cards?
5. Minimum viable quality bar for image search results before falling through to a quote card — and can that be measured, or is it a judgement call in the UI?
