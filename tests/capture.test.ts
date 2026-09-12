import { db } from '@/core/db/db';
import { newId } from '@/core/db/ids';
import { jobs } from '@/core/db/jobs';
import { LIVE } from '@/core/db/models';
import { repo } from '@/core/db/repo';
import { draftFromInbox, draftFromText } from '@/features/capture/draft';
import {
  canonicalUrl,
  extractUrl,
  githubRepo,
  inferType,
  parseUrl,
  youtubeId,
} from '@/features/capture/infer';
import { findDuplicate, saveCard } from '@/features/capture/save';
import { contrastRatio, inkFor, meetsAA, relativeLuminance } from '@/features/visual/contrast';
import { YOUTUBE_RATIO, altFor, resolveVisual, youtubeThumbUrl } from '@/features/visual/ladder';
import { buildQuoteVisual, selectTemplate, truncateQuote } from '@/features/visual/quote';
import fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';

const url = (s: string): URL => {
  const u = parseUrl(s);
  if (!u) throw new Error(`unparseable in test: ${s}`);
  return u;
};

describe('URL parsing and type inference', () => {
  it('accepts a bare host as https', () => {
    expect(parseUrl('example.com/post')?.toString()).toBe('https://example.com/post');
  });

  it('rejects non-web schemes', () => {
    expect(parseUrl('file:///etc/passwd')).toBeNull();
    expect(parseUrl('javascript:alert(1)')).toBeNull();
    expect(parseUrl('just some words')).toBeNull();
  });

  it('infers type from the hostname', () => {
    expect(inferType(url('https://youtube.com/watch?v=dQw4w9WgXcQ'))).toBe('youtube');
    expect(inferType(url('https://youtu.be/dQw4w9WgXcQ'))).toBe('youtube');
    expect(inferType(url('https://github.com/facebook/react'))).toBe('github');
    expect(inferType(url('https://www.linkedin.com/posts/x'))).toBe('linkedin');
    expect(inferType(url('https://x.com/a/status/1'))).toBe('x');
    expect(inferType(url('https://example.com/a.jpg'))).toBe('image');
    expect(inferType(url('https://example.com/post'))).toBe('article');
  });

  it('extracts YouTube ids from every share shape', () => {
    const id = 'dQw4w9WgXcQ';
    for (const link of [
      `https://youtube.com/watch?v=${id}`,
      `https://www.youtube.com/watch?v=${id}&t=42s`,
      `https://m.youtube.com/watch?v=${id}`,
      `https://music.youtube.com/watch?v=${id}`,
      `https://youtu.be/${id}`,
      `https://youtube.com/shorts/${id}`,
      `https://youtube.com/embed/${id}`,
      `https://youtube.com/live/${id}`,
    ]) {
      expect(youtubeId(url(link)), link).toBe(id);
    }
  });

  it('rejects things that are not video ids', () => {
    expect(youtubeId(url('https://youtube.com/watch?v=tooshort'))).toBeNull();
    expect(youtubeId(url('https://youtube.com/feed/subscriptions'))).toBeNull();
  });

  it('extracts owner/repo but not reserved GitHub paths', () => {
    expect(githubRepo(url('https://github.com/facebook/react'))).toEqual({
      kind: 'github',
      owner: 'facebook',
      repo: 'react',
    });
    expect(githubRepo(url('https://github.com/facebook/react.git'))?.repo).toBe('react');
    expect(githubRepo(url('https://github.com/facebook'))).toBeNull();
    expect(githubRepo(url('https://github.com/topics/react'))).toBeNull();
  });

  it('pulls a URL out of a share-sheet text blob', () => {
    expect(extractUrl('Check this out https://example.com/post it is good')?.pathname).toBe(
      '/post',
    );
    // Trailing sentence punctuation is not part of the URL.
    expect(extractUrl('see https://example.com/post.')?.toString()).toBe(
      'https://example.com/post',
    );
    expect(extractUrl('no link here')).toBeNull();
  });
});

describe('canonicalisation (the free half of dedup)', () => {
  it('collapses every YouTube surface to one identity', () => {
    const canonical = 'https://youtube.com/watch?v=dQw4w9WgXcQ';
    for (const link of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s&si=abc123',
      'https://youtu.be/dQw4w9WgXcQ?si=xyz',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtube.com/shorts/dQw4w9WgXcQ',
    ]) {
      expect(canonicalUrl(url(link)), link).toBe(canonical);
    }
  });

  it('strips tracking parameters but keeps meaningful ones', () => {
    expect(canonicalUrl(url('https://example.com/p?utm_source=x&id=7&fbclid=y'))).toBe(
      'https://example.com/p?id=7',
    );
  });

  it('is order-insensitive in the query string', () => {
    expect(canonicalUrl(url('https://example.com/p?b=2&a=1'))).toBe(
      canonicalUrl(url('https://example.com/p?a=1&b=2')),
    );
  });

  it('normalises host case, www, fragment and trailing slash', () => {
    expect(canonicalUrl(url('https://WWW.Example.com/post/#section'))).toBe(
      'https://example.com/post',
    );
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), (raw) => {
        const parsed = parseUrl(raw);
        if (!parsed) return true;
        const once = canonicalUrl(parsed);
        const twice = canonicalUrl(url(once));
        return once === twice;
      }),
      { numRuns: 200 },
    );
  });
});

describe('draft construction', () => {
  it('keeps prose as the note and the URL separately', () => {
    const draft = draftFromText('Great piece on caching https://example.com/caching');
    expect(draft.url).toBe('https://example.com/caching');
    expect(draft.note).toBe('Great piece on caching');
    expect(draft.type).toBe('article');
  });

  it('treats a bare URL as having no note', () => {
    const draft = draftFromText('https://example.com/caching');
    expect(draft.note).toBeNull();
    // Falls back to the slug for a title rather than leaving it blank.
    expect(draft.title).toBe('caching');
  });

  it('never produces an empty title', () => {
    fc.assert(
      fc.property(fc.string(), (raw) => draftFromText(raw).title.length > 0),
      { numRuns: 300 },
    );
  });

  it('finds the URL wherever the share sheet put it', () => {
    // YouTube's Android app sends the link in `text` and leaves `url` empty.
    const draft = draftFromInbox({
      id: newId(),
      receivedAt: Date.now(),
      title: 'Never Gonna Give You Up',
      text: 'https://youtu.be/dQw4w9WgXcQ',
      url: null,
      imageKey: null,
      imageMime: null,
    });
    expect(draft.type).toBe('youtube');
    expect(draft.url).toBe('https://youtu.be/dQw4w9WgXcQ');
    expect(draft.title).toBe('Never Gonna Give You Up');
  });

  it('treats a shared image as an image regardless of accompanying text', () => {
    const draft = draftFromInbox({
      id: newId(),
      receivedAt: Date.now(),
      title: null,
      text: 'screenshot',
      url: null,
      imageKey: 'inbox/abc',
      imageMime: 'image/png',
    });
    expect(draft.type).toBe('image');
    expect(draft.imageKey).toBe('inbox/abc');
  });
});

describe('WCAG contrast', () => {
  it('matches known reference values', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1, 5);
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 5);
    // The canonical AA boundary colour on white.
    expect(contrastRatio('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#777777', '#ffffff')).toBeLessThan(4.5);
  });

  it('is symmetric', () => {
    fc.assert(
      fc.property(
        fc.hexaString({ minLength: 6, maxLength: 6 }),
        fc.hexaString({ minLength: 6, maxLength: 6 }),
        (a, b) => {
          const x = `#${a}`;
          const y = `#${b}`;
          return Math.abs(contrastRatio(x, y) - contrastRatio(y, x)) < 1e-9;
        },
      ),
      { numRuns: 200 },
    );
  });

  it('always finds a compliant ink for any ground', () => {
    // §9.2 says to validate this programmatically because grounds are dynamic.
    fc.assert(
      fc.property(fc.hexaString({ minLength: 6, maxLength: 6 }), (hex) => {
        const ground = `#${hex}`;
        return meetsAA(inkFor(ground), ground);
      }),
      { numRuns: 500 },
    );
  });
});

describe('quote cards (ladder rung 6)', () => {
  it('selects templates per the F-12 table', () => {
    expect(selectTemplate('Short')).toBe('shout');
    expect(selectTemplate('A sentence of about forty characters!!')).toBe('field');
    expect(selectTemplate('1. first\n2. second\n3. third')).toBe('steps');
    expect(selectTemplate('- alpha\n- beta')).toBe('steps');
    // 61–110 is ambiguous in the PRD; either is valid but it must be stable.
    const mid = 'x'.repeat(90);
    expect(['essay', 'depth']).toContain(selectTemplate(mid));
    expect(selectTemplate(mid)).toBe(selectTemplate(mid));
  });

  it('truncates to 140 chars on a word boundary', () => {
    const long = `${'word '.repeat(60)}end`;
    const cut = truncateQuote(long);
    expect(cut.length).toBeLessThanOrEqual(140);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut).not.toMatch(/wo…$/); // not sliced mid-word
  });

  it('is deterministic, because a visual is the card identity (F-6)', () => {
    const a = buildQuoteVisual({ text: 'Cache invalidation is the hard part.' });
    const b = buildQuoteVisual({ text: 'Cache invalidation is the hard part.' });
    expect(a).toEqual(b);
  });

  it('guarantees AA contrast for every generated card', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 300 }), (text) => {
        if (text.trim().length === 0) return true;
        const visual = buildQuoteVisual({ text });
        const large = ['shout', 'field', 'mark'].includes(visual.template);
        return meetsAA(visual.ink, visual.ground, large);
      }),
      { numRuns: 400 },
    );
  });

  it('refuses empty text rather than minting a blank card', () => {
    expect(() => buildQuoteVisual({ text: '   ' })).toThrow();
  });
});

describe('visual resolution ladder', () => {
  const base = {
    title: 'Distributed caching',
    quoteText: 'Caching is hard',
    keywords: ['octopus'],
  };

  it('takes rung 2 for YouTube, with a 16:9 thumbnail', () => {
    const u = url('https://youtu.be/dQw4w9WgXcQ');
    const res = resolveVisual({
      ...base,
      type: 'youtube',
      ref: { kind: 'youtube', videoId: 'dQw4w9WgXcQ' },
      url: u,
    });
    expect(res.rung).toBe(2);
    expect(res.visual.kind).toBe('image');
    if (res.visual.kind !== 'image') throw new Error('expected image');
    expect(res.visual.width / res.visual.height).toBeCloseTo(YOUTUBE_RATIO, 5);
    expect(res.visual.remoteUrl).toContain('dQw4w9WgXcQ');
  });

  it('keeps every YouTube fallback at 16:9, so the fallback causes no CLS', () => {
    // The PRD's hqdefault fallback is 4:3; swapping ratios after packing is a
    // layout shift against a 0.05 budget.
    for (let i = 0; i < 4; i += 1) {
      expect(youtubeThumbUrl('dQw4w9WgXcQ', i)).toMatch(/maxresdefault|hq720|mqdefault/);
    }
  });

  it('takes rung 3 for GitHub at the fixed social-card size', () => {
    const res = resolveVisual({
      ...base,
      type: 'github',
      ref: { kind: 'github', owner: 'facebook', repo: 'react' },
      url: url('https://github.com/facebook/react'),
    });
    expect(res.rung).toBe(3);
    if (res.visual.kind !== 'image') throw new Error('expected image');
    expect([res.visual.width, res.visual.height]).toEqual([1280, 640]);
  });

  it('terminates at rung 6 for plain text — F-5 has no dead ends', () => {
    const res = resolveVisual({ ...base, type: 'text', ref: { kind: 'none' }, url: null });
    expect(res.rung).toBe(6);
    expect(res.visual.kind).toBe('quote');
    expect(res.enrichable).toBe(true); // has keywords, so rung 5 is reachable
  });

  it('always returns a visual, for any draft', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), fc.string({ maxLength: 60 }), (title, kw) => {
        const res = resolveVisual({
          type: 'text',
          ref: { kind: 'none' },
          url: null,
          title: title.trim().length > 0 ? title : 'Untitled',
          quoteText: title,
          keywords: kw.trim().length > 0 ? [kw.trim()] : [],
        });
        return res.visual !== null && res.visual !== undefined;
      }),
      { numRuns: 300 },
    );
  });

  it('derives alt text from title plus keywords (§9.2)', () => {
    expect(altFor('Distributed caching', ['octopus', 'depth'])).toBe(
      'Distributed caching — octopus, depth',
    );
    expect(altFor('', [])).toBe('Saved item');
  });
});

describe('optimistic save', () => {
  beforeEach(async () => {
    await db.open();
    await Promise.all([db.cards.clear(), db.jobs.clear(), db.outbox.clear(), db.blobs.clear()]);
  });

  it('writes a card with a valid visual and normalised keywords', async () => {
    const result = await saveCard({
      draft: draftFromText('https://example.com/caching'),
      keywords: ['  Octopus ', 'DEPTH'],
    });

    expect(result.card.keywords).toEqual(['octopus', 'depth']);
    expect(result.card.visualLocked).toBe(false);
    expect(result.duplicateOf).toBeNull();

    const stored = await repo.getCard(result.card.id);
    expect(stored).toBeDefined();
    expect(stored?.deletedAt).toBe(LIVE);
  });

  it('detects a re-save of the same link through different tracking params', async () => {
    const first = await saveCard({ draft: draftFromText('https://youtu.be/dQw4w9WgXcQ') });
    const again = await saveCard({
      draft: draftFromText('https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=different'),
    });

    expect(again.duplicateOf).toBe(first.card.id);
    // Reported, not blocked — the user decides whether a second copy is wanted.
    expect(await repo.countCards()).toBe(2);
  });

  it('queues enrichment for a URL card and nothing for bare text', async () => {
    const withUrl = await saveCard({ draft: draftFromText('https://example.com/post') });
    expect(withUrl.queued).toContain('enrich');

    await db.jobs.clear();
    const plain = await saveCard({ draft: draftFromText('just a thought') });
    expect(plain.queued).toEqual([]);
  });

  it('claims queued jobs through the compound index, oldest first', async () => {
    await saveCard({ draft: draftFromText('https://example.com/post') });

    const job = await jobs.claimNext();
    expect(job?.state).toBe('running');
    expect(job?.attempts).toBe(1);

    // Claimed jobs are leased, so they are not handed out twice.
    expect(await jobs.claimNext()).toBeNull();
  });
  it('records the mutation in the outbox (ADR 0002)', async () => {
    const result = await saveCard({ draft: draftFromText('https://example.com/post') });
    const entries = await db.outbox.toArray();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ table: 'cards', rowId: result.card.id, op: 'put' });
  });

  it('findDuplicate ignores deleted cards', async () => {
    const first = await saveCard({ draft: draftFromText('https://example.com/post') });
    await repo.deleteCard(first.card.id);
    expect(await findDuplicate('https://example.com/post')).toBeNull();
  });
});
