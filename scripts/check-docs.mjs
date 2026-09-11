#!/usr/bin/env node
/**
 * Documentation gate.
 *
 * The docs in this repo are load-bearing — CLAUDE.md carries invariants that
 * are not discoverable from any single file, and the ADRs are the only record
 * of why several non-obvious choices were made. Documentation that silently
 * rots is worse than none, because it is trusted. So the parts that can be
 * checked mechanically are checked in CI.
 *
 * Three checks:
 *   1. Every relative markdown link resolves.
 *   2. Every ADR referenced from README/CLAUDE/LOG exists, and every ADR on
 *      disk is referenced from somewhere.
 *   3. The required docs exist and are not empty stubs.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ROOT = process.cwd();

/** Balanced-paren aware: a target may legitimately contain `%28`/`%29`. */
const LINK = /\[((?:[^[\]]|\[[^\]]*\])*)\]\(((?:[^()]|\([^()]*\))*)\)/g;

function markdownFiles(dir = ROOT, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist', 'dev-dist', 'coverage'].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) markdownFiles(full, found);
    else if (entry.name.endsWith('.md')) found.push(full);
  }
  return found;
}

const errors = [];
const files = markdownFiles();

// ── 1. Relative links resolve ──────────────────────────────────────────────
let linkCount = 0;
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const [, label, target] of text.matchAll(LINK)) {
    if (/^(?:https?:|#|mailto:)/.test(target)) continue;
    linkCount += 1;
    const decoded = decodeURIComponent(target.split('#')[0]);
    try {
      statSync(resolve(dirname(file), decoded));
    } catch {
      errors.push(`${relative(ROOT, file)}: broken link [${label}](${target})`);
    }
  }
}

// ── 2. ADRs are referenced, and references exist ───────────────────────────
const adrDir = join(ROOT, 'docs', 'adr');
const adrs = readdirSync(adrDir).filter((f) => f.endsWith('.md'));
const prose = ['README.md', 'CLAUDE.md', 'docs/LOG.md', 'docs/HANDOFF.md']
  .map((f) => {
    try {
      return readFileSync(join(ROOT, f), 'utf8');
    } catch {
      return '';
    }
  })
  .join('\n');

for (const adr of adrs) {
  if (!prose.includes(adr)) {
    errors.push(`docs/adr/${adr} is never referenced from README, CLAUDE.md, LOG.md or HANDOFF.md`);
  }
}

// Numbering must be gapless, so a missing decision is visible.
const numbers = adrs.map((f) => Number.parseInt(f.slice(0, 4), 10)).sort((a, b) => a - b);
numbers.forEach((n, i) => {
  if (n !== i + 1)
    errors.push(`ADR numbering has a gap or duplicate at ${String(n).padStart(4, '0')}`);
});

// ── 3. Required docs exist and carry real content ──────────────────────────
const REQUIRED = {
  'CLAUDE.md': 2000,
  'README.md': 2000,
  'docs/LOG.md': 1000,
  'docs/HANDOFF.md': 1000,
};
for (const [file, minBytes] of Object.entries(REQUIRED)) {
  try {
    const size = readFileSync(join(ROOT, file), 'utf8').length;
    if (size < minBytes)
      errors.push(`${file} is only ${size} bytes — expected at least ${minBytes}`);
  } catch {
    errors.push(`${file} is missing`);
  }
}

// ── Report ─────────────────────────────────────────────────────────────────
if (errors.length > 0) {
  console.error('Documentation check failed:\n');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  `Docs OK — ${files.length} markdown files, ${linkCount} relative links, ${adrs.length} ADRs, all referenced.`,
);
