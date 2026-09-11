/**
 * Type inference from a URL (F-2) and canonicalisation for dedup.
 *
 * Pure functions, no I/O — this module is the input to the visual resolution
 * ladder (§6.2) and runs on the save path, where the budget is 300ms.
 */

export type SourceType =
  | 'youtube'
  | 'github'
  | 'linkedin'
  | 'x'
  | 'reddit'
  | 'image'
  | 'article'
  | 'text';

export interface YouTubeRef {
  kind: 'youtube';
  videoId: string;
}

export interface GitHubRef {
  kind: 'github';
  owner: string;
  repo: string;
}

export type SourceRef = YouTubeRef | GitHubRef | { kind: 'none' };

/**
 * Tracking parameters stripped during canonicalisation.
 *
 * This is what buys duplicate detection for free (§7.4): the same YouTube video
 * shared from the app and from a browser arrives with different query strings,
 * and without stripping these the library accumulates invisible duplicates that
 * the perceptual hash would only catch after the image pipeline has run.
 */
const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'igshid',
  'igsh',
  'mc_cid',
  'mc_eid',
  'si', // YouTube/Spotify share-sheet attribution
  'ref',
  'ref_src',
  'ref_url',
  'source',
  'spm',
  'trk',
  'trkCampaign',
  'originalSubdomain',
  'rdt_cid',
  'share_id',
  'usp',
  '_hsenc',
  '_hsmi',
  'vero_id',
  'yclid',
  'ttclid',
  'twclid',
  'li_fat_id',
]);

const isTracking = (key: string): boolean =>
  TRACKING_PARAMS.has(key) || key.startsWith('utm_') || key.startsWith('at_');

/**
 * Strip the leading `www.` / `m.` / `mobile.` labels so host matching does not
 * need three cases, and so `m.youtube.com` dedups against `youtube.com`.
 *
 * The `+` is load-bearing. Stripping a *single* label is not idempotent —
 * "m.m.aa" would become "m.aa" and then "aa" on a second application — and
 * canonicalUrl rewrites the hostname with this, so a canonical form that
 * changes when reapplied is not canonical. Collapsing the whole run in one
 * pass makes it a fixed point. Property-tested.
 */
function baseHost(host: string): string {
  return host.toLowerCase().replace(/^(?:(?:www|m|mobile)\.)+/, '');
}

export function parseUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  // A bare `example.com/x` is what people actually paste. Assume https rather
  // than rejecting it, but only when it plausibly looks like a host.
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
    ? trimmed
    : /^[\w-]+(\.[\w-]+)+(\/|$|\?)/.test(trimmed)
      ? `https://${trimmed}`
      : trimmed;

  try {
    const url = new URL(candidate);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

const IMAGE_EXT = /\.(?:jpe?g|png|gif|webp|avif|bmp|svg)$/i;

export function inferType(url: URL): SourceType {
  const host = baseHost(url.hostname);

  if (host === 'youtube.com' || host === 'youtu.be' || host === 'music.youtube.com') {
    return 'youtube';
  }
  if (host === 'github.com' || host === 'gist.github.com') return 'github';
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin';
  if (host === 'twitter.com' || host === 'x.com') return 'x';
  if (host === 'reddit.com' || host === 'redd.it') return 'reddit';
  if (IMAGE_EXT.test(url.pathname)) return 'image';
  return 'article';
}

/** Every shape YouTube actually hands out from a share sheet. */
export function youtubeId(url: URL): string | null {
  const host = baseHost(url.hostname);
  const segments = url.pathname.split('/').filter((s) => s.length > 0);

  if (host === 'youtu.be') {
    const id = segments[0];
    return id && isVideoId(id) ? id : null;
  }

  if (host !== 'youtube.com' && host !== 'music.youtube.com') return null;

  const v = url.searchParams.get('v');
  if (v && isVideoId(v)) return v;

  // /shorts/ID, /embed/ID, /live/ID, /v/ID
  const [first, second] = segments;
  if (first && second && ['shorts', 'embed', 'live', 'v'].includes(first) && isVideoId(second)) {
    return second;
  }
  return null;
}

/** YouTube ids are exactly 11 chars of base64url. Validating avoids storing junk. */
const isVideoId = (s: string): boolean => /^[\w-]{11}$/.test(s);

export function githubRepo(url: URL): GitHubRef | null {
  if (baseHost(url.hostname) !== 'github.com') return null;
  const [owner, repo] = url.pathname.split('/').filter((s) => s.length > 0);
  if (!owner || !repo) return null;

  // Reserved first segments that are not user accounts.
  if (['orgs', 'topics', 'sponsors', 'settings', 'features', 'about'].includes(owner)) return null;

  return { kind: 'github', owner, repo: repo.replace(/\.git$/, '') };
}

export function sourceRef(url: URL, type: SourceType): SourceRef {
  if (type === 'youtube') {
    const videoId = youtubeId(url);
    return videoId ? { kind: 'youtube', videoId } : { kind: 'none' };
  }
  if (type === 'github') return githubRepo(url) ?? { kind: 'none' };
  return { kind: 'none' };
}

/**
 * A stable identity for a URL, used to detect a re-save of something already in
 * the library before any network work happens.
 *
 * Rules: lowercase host, drop `www.`, drop tracking params, sort the remainder
 * (so param order cannot fork the identity), drop the fragment, and drop a
 * trailing slash. YouTube collapses to its canonical watch URL regardless of
 * which surface it was shared from.
 */
export function canonicalUrl(url: URL): string {
  const type = inferType(url);

  if (type === 'youtube') {
    const id = youtubeId(url);
    if (id) return `https://youtube.com/watch?v=${id}`;
  }

  const out = new URL(url.toString());
  out.protocol = 'https:';
  out.hostname = baseHost(out.hostname);
  out.hash = '';
  out.username = '';
  out.password = '';
  if ((out.port === '80' && url.protocol === 'http:') || out.port === '443') out.port = '';

  const kept = [...out.searchParams.entries()]
    .filter(([k]) => !isTracking(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  // Rebuild rather than mutate: deleting while iterating searchParams skips entries.
  out.search = '';
  for (const [k, v] of kept) out.searchParams.append(k, v);

  // Strip *all* trailing slashes in one pass. Removing only the last one is
  // not idempotent — "https://a.aa///" would need three calls to settle, and a
  // canonical form that changes when reapplied is not a canonical form.
  if (out.pathname.length > 1) {
    const trimmed = out.pathname.replace(/\/+$/, '');
    out.pathname = trimmed.length > 0 ? trimmed : '/';
  }

  return out.toString();
}

/**
 * Android share sheets frequently send `text` as "Some title https://url",
 * or send the URL in `text` with `url` empty. Pull the first http(s) URL out.
 */
export function extractUrl(text: string): URL | null {
  const match = text.match(/https?:\/\/[^\s<>"')\]]+/i);
  if (!match?.[0]) return null;
  // Trailing punctuation is almost never part of the URL.
  return parseUrl(match[0].replace(/[.,;:!?]+$/, ''));
}
