import type { QuoteTemplate, Visual } from '@/core/db/models';

/**
 * F-13: rendered as DOM, not raster.
 *
 * The consequences are the reason for the choice — it stays sharp at any pixel
 * density, its text stays selectable and searchable, it re-renders for free
 * when a palette changes, and it costs nothing at save time. Rasterisation via
 * satori happens only on export.
 *
 * Each template sets its own aspect ratio, and F-12 notes that this is what
 * supplies the grid's irregular rhythm — uniform tiles read as a spreadsheet
 * and defeat browsing (F-14).
 */

type QuoteVisual = Extract<Visual, { kind: 'quote' }>;

const TEMPLATE_CLASS: Record<QuoteTemplate, string> = {
  shout: 'text-[clamp(1.75rem,9cqw,3.5rem)] font-bold leading-[0.95] tracking-tight',
  field: 'text-[clamp(1.1rem,5.5cqw,1.9rem)] font-semibold leading-[1.15]',
  essay:
    'text-[clamp(0.8rem,3.6cqw,1.05rem)] font-normal leading-[1.5] [font-family:var(--font-serif)]',
  depth: 'text-[clamp(0.85rem,4cqw,1.2rem)] font-medium leading-[1.35]',
  mark: 'text-[clamp(0.95rem,4.4cqw,1.4rem)] font-medium leading-[1.3]',
  steps: 'text-[clamp(0.8rem,3.6cqw,1rem)] font-normal leading-[1.45]',
};

const PADDING: Record<QuoteTemplate, string> = {
  shout: 'p-[7%]',
  field: 'p-[9%]',
  essay: 'p-[14%]', // "generous margin" per F-12
  depth: 'p-[10%]',
  mark: 'p-[9%] pt-[16%]',
  steps: 'p-[9%]',
};

export function QuoteCard({
  visual,
  className = '',
}: {
  visual: QuoteVisual;
  className?: string;
}) {
  const { template, text, ratio, ground, ink } = visual;

  return (
    <figure
      className={`relative m-0 flex overflow-hidden rounded-xl ${PADDING[template]} ${className}`}
      style={{
        aspectRatio: String(ratio),
        background: ground,
        color: ink,
        // Container queries, so type scales with the *card* rather than the
        // viewport. In a masonry grid one card's width is unrelated to the
        // screen's, which makes vw-based type wrong at every breakpoint.
        containerType: 'inline-size',
      }}
    >
      {template === 'depth' && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            background: `linear-gradient(160deg, transparent 20%, ${ground} 55%, #000 140%)`,
          }}
        />
      )}

      {template === 'mark' && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-[-2%] left-[4%] font-serif leading-none opacity-25"
          style={{ fontSize: '38cqw' }}
        >
          &ldquo;
        </span>
      )}

      <blockquote
        className={`relative m-0 flex w-full flex-col justify-end ${TEMPLATE_CLASS[template]}`}
      >
        {template === 'steps' ? <Steps text={text} /> : <p className="m-0 text-balance">{text}</p>}
      </blockquote>
    </figure>
  );
}

/** F-12: `steps` lays a list out as a list rather than as a paragraph. */
function Steps({ text }: { text: string }) {
  const items = text
    .split(/\n|(?=\s\d+[.)]\s)|(?=\s[-*•·]\s)/)
    .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*•·])\s*/, '').trim())
    .filter((line) => line.length > 0);

  if (items.length < 2) return <p className="m-0">{text}</p>;

  return (
    <ol className="m-0 flex list-none flex-col gap-[0.5em] p-0">
      {items.map((item, i) => (
        <li key={`${i}-${item.slice(0, 12)}`} className="flex gap-[0.6em]">
          <span className="shrink-0 tabular-nums opacity-50">{i + 1}</span>
          <span>{item}</span>
        </li>
      ))}
    </ol>
  );
}
