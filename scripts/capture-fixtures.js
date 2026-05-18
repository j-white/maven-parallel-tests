#!/usr/bin/env node
/**
 * Capture realistic Surefire XML fixtures from a real Maven project.
 *
 * Reads TEST-*.xml from a source surefire-reports directory and copies a
 * representative subset into fixtures/junit-reports/, stripping the bulky
 * <properties> block and <system-out> CDATA so the committed fixtures stay
 * small but still exercise the parser against real production XML shape.
 *
 * Usage: node scripts/capture-fixtures.js [source-dir]
 *
 *   source-dir defaults to:
 *     target/surefire-reports
 */

import { readFileSync, writeFileSync, readdirSync, mkdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

const sourceDir = resolve(
  process.argv[2] || join(repoRoot, 'target/surefire-reports'),
);
const destDir = join(repoRoot, 'fixtures/junit-reports');

const MAX_FIXTURES = 10;

function stripBloat(xml) {
  return xml
    .replace(/\s*<properties>[\s\S]*?<\/properties>/g, '')
    .replace(
      /\s*<system-out>[\s\S]*?<\/system-out>/g,
      '\n    <system-out><![CDATA[(truncated for fixture)]]></system-out>',
    )
    .replace(
      /\s*<system-err>[\s\S]*?<\/system-err>/g,
      '\n    <system-err><![CDATA[(truncated for fixture)]]></system-err>',
    );
}

function main() {
  try {
    statSync(sourceDir);
  } catch {
    console.error(`Source directory not found: ${sourceDir}`);
    process.exit(1);
  }

  mkdirSync(destDir, { recursive: true });

  const all = readdirSync(sourceDir)
    .filter((f) => f.startsWith('TEST-') && f.endsWith('.xml'))
    .map((f) => ({ name: f, size: statSync(join(sourceDir, f)).size }))
    .sort((a, b) => a.size - b.size);

  if (all.length === 0) {
    console.error(`No TEST-*.xml files found in ${sourceDir}`);
    process.exit(1);
  }

  // Take the smallest N for a representative sample (avoids gigantic system-out spam).
  const sample = all.slice(0, MAX_FIXTURES);

  let totalBefore = 0;
  let totalAfter = 0;

  for (const { name } of sample) {
    const src = join(sourceDir, name);
    const dst = join(destDir, name);
    const raw = readFileSync(src, 'utf8');
    const stripped = stripBloat(raw);
    writeFileSync(dst, stripped);
    totalBefore += raw.length;
    totalAfter += stripped.length;
    console.log(`  ${name}  ${raw.length} -> ${stripped.length} bytes`);
  }

  console.log(
    `\nCaptured ${sample.length} fixtures (${totalBefore} -> ${totalAfter} bytes, ${(
      (1 - totalAfter / totalBefore) *
      100
    ).toFixed(1)}% reduction).`,
  );
  console.log(`Destination: ${destDir}`);
}

main();
