# ADR 0005 — SSRF defence at connect time, not at validation time

- **Status** Accepted
- **Date** 2026-09-11

## Context

§9.3 names the metadata scraper as the only meaningful attack surface in the
product, and it is a textbook SSRF: a public endpoint takes a URL from anyone
and fetches it from inside our infrastructure. The classic payload is
`http://169.254.169.254/latest/meta-data/`, the cloud instance metadata
endpoint, which on an unhardened host returns credentials.

The PRD lists the required controls: allowlist schemes, resolve DNS and reject
private ranges *before connecting*, cap redirects, cap response size, enforce a
timeout, strip credentials, rate-limit per IP, and Zod-sanitise everything
scraped.

The obvious implementation of "resolve DNS and reject private ranges before
connecting" is also wrong, and that is what this ADR is about.

## The problem with validate-then-fetch

```ts
const ip = await dns.lookup(hostname);   // check
if (isPrivate(ip)) throw;
await fetch(url);                        // use — re-resolves!
```

`fetch` connects by hostname, so it performs its **own** DNS resolution. The
check and the use look at two different answers. An attacker who controls their
own DNS serves a public address with a 0-second TTL for our check, then a
private one for the connection. This is DNS rebinding, it is entirely
practical, and it defeats every guard built this way.

## Decision

**Validate at connect time by owning the resolution.** `api/_lib/ssrf.ts`
issues requests through `node:http`/`node:https` with a custom `lookup` hook:

```ts
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    const safe = addresses.filter((a) => classifyIp(a.address).allowed);
    if (safe.length === 0) return callback(new BlockedRequestError(...), '', 0);
    /* hand back only vetted addresses */
  });
};
```

The socket connects to exactly the address the hook returns. There is no second
resolution, so there is no window. This is the reason the implementation uses
`node:http` directly rather than `fetch` or `undici` — the hook is the control,
and `fetch` does not expose one.

Consequently the route must run on the **Node runtime, not Edge**: the Edge
runtime has no DNS and no socket-level hooks, so this design is impossible
there. That constraint is recorded in each handler's `config`.

## Supporting decisions

**Redirects are followed manually.** Node's automatic follower would happily
redirect to `http://169.254.169.254/`. Each hop goes back through `validateUrl`
from scratch, with a cap of 3 and a loop check. Re-validating every hop is
non-negotiable; a guard applied only to the first URL is not a guard.

**Non-canonical IP notation is rejected, not normalised.** `0177.0.0.1` is
loopback to the OS resolver and `177.0.0.1` (public) to a naive `parseInt`.
Rather than trying to match the resolver's parsing exactly, anything that is not
canonical dotted-quad is refused outright. Default-deny.

**IPv6 embeddings are unwrapped and re-checked against the IPv4 rules.**
`::ffff:169.254.169.254`, `64:ff9b::169.254.169.254` (NAT64) and `2002:a9fe:a9fe::`
(6to4) all reach the metadata endpoint through notations an IPv4-only filter
never sees. Each is decoded to its embedded v4 address and judged by v4 rules.

**Error messages are split in two.** `BlockedRequestError` carries a `reason`
for server logs and a `publicMessage` for the client. Returning the real reason
would turn the endpoint into a port scanner: "connection refused" versus "timed
out" against an internal host distinguishes an open port from a filtered one,
and a *blind* SSRF is still an SSRF. Tests assert the public message contains no
address.

**Ports are allowlisted to 80/443** (and the empty string, which is what the URL
constructor normalises a default port to). Redis on 6379, memcached on 11211
and SSH on 22 are the interesting internal targets, and nothing a web page is
served from needs anything else.

**SVG is excluded from the image proxy.** SVG is a document format that can
carry `<script>`. Proxying it makes it same-origin, which would convert a
hostile SVG into stored XSS against the origin that holds the entire library in
IndexedDB. Excluding it costs a ladder rung; including it would be the worst
decision available in this codebase.

**The rate limiter fails open; the SSRF guard never does.** They protect
different things. The limiter is abuse prevention, and a Redis blip should not
make the user unable to save. The guard is a security control and is entirely
independent of it.

## Consequences

- The scraper cannot reach any private, loopback, link-local, CGNAT, multicast
  or reserved address, by any notation tested, at any redirect depth.
- `tests/ssrf.test.ts` is written as an attacker's checklist rather than for
  coverage, and `tests/ssrf.integration.test.ts` stands up a real server on
  loopback and asserts we refuse to connect to it — verifying the `lookup` hook
  itself, which no unit test of `validateUrl` can do.
- Some legitimate URLs are refused: intranet documentation, anything on a
  non-standard port, `.localhost` development hosts. Correct for a public
  endpoint, and paste capture still records the URL — only enrichment is lost.
- `tsconfig.api.json` compiles `api/` with **no DOM lib**, so an accidental
  `window` or `localStorage` in a route handler is a type error rather than a
  production crash.

## Revisit when

Kindling ever needs to fetch from a user-supplied *internal* host — which would
require an explicit, separately-authenticated allowlist, never a relaxation of
these rules.
