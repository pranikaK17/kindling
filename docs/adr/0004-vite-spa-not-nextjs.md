# ADR 0004 — Vite SPA rather than Next.js App Router

- **Status** Accepted
- **Date** 2026-09-11
- **Deviates from** PRD §8, which specifies Next.js 15 App Router

## Context

The PRD selects Next.js 15 with the App Router, with stated reasons: RSC
boundaries, route handlers for the scraper, the deployment story, and the
learning value in "understanding what *can't* be a server component in a
local-first app".

That last point deserves to be taken seriously, and answered honestly: in this
app, the answer is **almost nothing can be**. Every surface reads from
IndexedDB. The feed ranker needs the full card set in memory. Search runs in a
Web Worker. The image pipeline needs `OffscreenCanvas`. There is no user data on
the server at all — §8 makes that an architectural guarantee, not a policy.

Next.js's server-side capabilities therefore apply to exactly two endpoints,
`/api/metadata` and `/api/images`, neither of which needs a React framework.

## Decision

**Vite + React SPA**, with the two routes deployed as standalone serverless
functions.

## Rationale

- **Budget.** §9.1 caps initial JS at 180KB gzipped. The current shell builds to
  121KB including React, Dexie and Zod, leaving real headroom for the
  virtualiser and the feed. Next.js's client runtime would consume much of that
  before any feature code.
- **Service worker control.** The share target (F-1) is the load-bearing feature
  of the product, and it requires a hand-written `fetch` handler to intercept a
  multipart POST — something no SW generator can produce. Owning `src/sw.ts`
  outright, with `injectManifest`, is materially simpler than fitting a custom
  handler into `@serwist/next`.
- **Honesty about the seam.** An RSC boundary in an app with no server data is a
  boundary that exists to be demonstrated rather than used.

## Consequences

- No SSR, so the first paint is a shell. Acceptable and arguably correct: there
  is nothing to render server-side until IndexedDB is open, and the LCP element
  is a local image either way.
- Routing is client-side. `/save` must be a real server route that returns the
  shell, so the SW's 303 redirect from the share handler lands somewhere — a
  rewrite-to-index rule on the host.
- The RSC learning goal from §8 is not met by this project. Recorded here
  deliberately rather than quietly dropped.

## Revisit when

Public, shareable, server-rendered surfaces are wanted — which today is an
explicit non-goal (§3, "Sharing, social, public boards").
