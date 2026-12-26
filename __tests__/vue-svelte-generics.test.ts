/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { VueExtractor } from '../src/extraction/vue-extractor';
import { SvelteExtractor } from '../src/extraction/svelte-extractor';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

describe('VueExtractor — generic script tags & lang="tsx"', () => {
  it('extracts TypeScript symbols accurately when generic="..." contains > before lang="ts"', () => {
    const source = [
      '<script',
      '  setup',
      '  generic="T extends Record<string, unknown>"',
      '  lang="ts"',
      '>',
      'import { formatItem } from "./format";',
      'interface Props { items: T[]; }',
      'function renderRow(item: T): string {',
      '  return formatItem(item);',
      '}',
      '</script>',
      '<template>',
      '  <DataRow :label="renderRow(items[0])" />',
      '</template>',
    ].join('\n');

    const result = new VueExtractor('src/DataTable.vue', source).extract();
    expect(result.errors).toEqual([]);

    const renderRow = result.nodes.find((n) => n.name === 'renderRow');
    expect(renderRow).toBeDefined();
    expect(renderRow!.startLine).toBe(8);

    const propsIface = result.nodes.find((n) => n.name === 'Props' && n.kind === 'interface');
    expect(propsIface).toBeDefined();
    expect(propsIface!.startLine).toBe(7);

    const formatCall = result.unresolvedReferences.find(
      (r) => r.referenceName === 'formatItem' && r.referenceKind === 'calls',
    );
    expect(formatCall).toBeDefined();
    expect(formatCall!.line).toBe(9);

    const templateRefs = result.unresolvedReferences
      .filter((r) => r.referenceKind === 'references')
      .map((r) => r.referenceName);
    expect(templateRefs).toContain('DataRow');
    expect(templateRefs).not.toContain('Record');
  });

  it('extracts symbols from <script setup lang="tsx"> blocks without falling back to plain JS', () => {
    const source = [
      '<script setup lang="tsx">',
      'import { computeBadge } from "./badge";',
      'interface BadgeProps { count: number; }',
      'function renderBadge(props: BadgeProps) {',
      '  const label: string = computeBadge(props.count);',
      '  return <span class="badge">{label}</span>;',
      '}',
      '</script>',
    ].join('\n');

    const result = new VueExtractor('src/Badge.vue', source).extract();
    expect(result.errors).toEqual([]);
    expect(result.nodes.find((n) => n.name === 'BadgeProps' && n.kind === 'interface')).toBeDefined();
    expect(result.nodes.find((n) => n.name === 'renderBadge')).toBeDefined();
    expect(
      result.unresolvedReferences.find(
        (r) => r.referenceName === 'computeBadge' && r.referenceKind === 'calls',
      ),
    ).toBeDefined();
  });
});

describe('SvelteExtractor — Svelte 5 generic & module script tags', () => {
  it('extracts TypeScript symbols accurately when generics="..." contains > before lang="ts"', () => {
    const source = [
      '<script module lang="ts">',
      'export function sharedHelper(x: number): number {',
      '  return x * 2;',
      '}',
      '</script>',
      '<script',
      '  generics="T extends Record<string, unknown>"',
      '  lang="ts"',
      '>',
      'import { formatCell } from "./format";',
      'interface RowProps { row: T; }',
      'function computeLabel(row: T): string {',
      '  return formatCell(row);',
      '}',
      '</script>',
      '<ChildCard title={computeLabel(row)} />',
    ].join('\n');

    const result = new SvelteExtractor('src/Grid.svelte', source).extract();
    expect(result.errors).toEqual([]);

    const sharedHelper = result.nodes.find((n) => n.name === 'sharedHelper');
    expect(sharedHelper).toBeDefined();
    expect(sharedHelper!.startLine).toBe(2);

    const rowProps = result.nodes.find((n) => n.name === 'RowProps' && n.kind === 'interface');
    expect(rowProps).toBeDefined();
    expect(rowProps!.startLine).toBe(11);

    const computeLabel = result.nodes.find((n) => n.name === 'computeLabel');
    expect(computeLabel).toBeDefined();
    expect(computeLabel!.startLine).toBe(12);

    const formatCall = result.unresolvedReferences.find(
      (r) => r.referenceName === 'formatCell' && r.referenceKind === 'calls',
    );
    expect(formatCall).toBeDefined();
    expect(formatCall!.line).toBe(13);

    const templateRefs = result.unresolvedReferences
      .filter((r) => r.referenceKind === 'references')
      .map((r) => r.referenceName);
    expect(templateRefs).toContain('ChildCard');
    expect(templateRefs).not.toContain('Record');
  });
});
