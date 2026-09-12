import type { Visual } from '@/core/db/models';
import { useEffect, useMemo, useState } from 'react';
import { type ImageSource, imageSources, immediateUrl, resolveUrl } from './sources';

type ImageVisual = Extract<Visual, { kind: 'image' }>;

export interface ImageChain {
  src: string | null;
  loaded: boolean;
  /** Every source failed. The caller must still render something valid (F-5). */
  exhausted: boolean;
  onLoad: () => void;
  onError: () => void;
}

const firstUrl = (source: ImageSource | undefined): string | null =>
  source ? immediateUrl(source) : null;

/**
 * Walk a picture's sources in order (see sources.ts), moving on when one fails
 * to resolve or to load.
 */
export function useImageChain(visual: ImageVisual, detail = false): ImageChain {
  const sources = useMemo(() => imageSources(visual, { detail }), [visual, detail]);
  const [chain, setChain] = useState(sources);
  const [attempt, setAttempt] = useState(0);
  const [src, setSrc] = useState(() => firstUrl(sources[0]));
  const [loaded, setLoaded] = useState(false);

  // A different picture — the user just picked one — restarts the chain. Set
  // during render rather than in an effect, so no frame shows the old image.
  if (chain !== sources) {
    setChain(sources);
    setAttempt(0);
    setLoaded(false);
    setSrc(firstUrl(sources[0]));
  }

  const source = sources[attempt];
  useEffect(() => {
    if (!source || immediateUrl(source)) return;
    let cancelled = false;
    void resolveUrl(source).then((url) => {
      if (cancelled) return;
      if (url) setSrc(url);
      else setAttempt((a) => a + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [source]);

  return {
    src,
    loaded,
    exhausted: source === undefined,
    onLoad: () => setLoaded(true),
    onError: () => {
      const next = attempt + 1;
      setAttempt(next);
      setLoaded(false);
      setSrc(firstUrl(sources[next]));
    },
  };
}
