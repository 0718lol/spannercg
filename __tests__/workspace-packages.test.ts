/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadWorkspacePackages, resolveWorkspaceImport } from '../src/resolution/workspace-packages';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-ws-'));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf-8');
}

function writePkg(root: string, relDir: string, name: string): void {
  writeFile(root, path.join(relDir, 'package.json'), JSON.stringify({ name }));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('loadWorkspacePackages & resolveWorkspaceImport', () => {
  it('parses pnpm-workspace.yaml with column-0 comments, inline comments, and negations', () => {
    const root = makeTempProject();
    writeFile(
      root,
      'pnpm-workspace.yaml',
      [
        'packages: # workspace globs',
        "  - 'packages/*' # core libraries",
        '# apps live separately',
        '  - apps/* # frontends',
        "  - '!packages/legacy'",
        "  - '!**/test/**'",
        'catalog:',
        '  react: ^19.0.0',
      ].join('\n'),
    );
    writePkg(root, 'packages/ui', '@acme/ui');
    writePkg(root, 'packages/legacy', '@acme/legacy');
    writePkg(root, 'packages/test/fixture', '@acme/fixture');
    writePkg(root, 'packages/testing', '@acme/testing');
    writePkg(root, 'apps/web', '@acme/web');

    const ws = loadWorkspacePackages(root);
    expect(ws).not.toBeNull();
    expect(ws!.byName.get('@acme/ui')).toBe('packages/ui');
    expect(ws!.byName.get('@acme/web')).toBe('apps/web');
    expect(ws!.byName.get('@acme/testing')).toBe('packages/testing');
    expect(ws!.byName.has('@acme/legacy')).toBe(false);
    expect(ws!.byName.has('@acme/fixture')).toBe(false);
    expect(resolveWorkspaceImport('@acme/web/App', ws!)).toBe('apps/web/App');
  });

  it('normalizes leading ./ prefixes so resolved paths match graph file paths', () => {
    const root = makeTempProject();
    writeFile(
      root,
      'package.json',
      JSON.stringify({
        private: true,
        workspaces: ['./packages/*', '!./packages/deprecated'],
      }),
    );
    writePkg(root, 'packages/core', '@acme/core');
    writePkg(root, 'packages/deprecated', '@acme/deprecated');

    const ws = loadWorkspacePackages(root);
    expect(ws).not.toBeNull();
    expect(ws!.byName.get('@acme/core')).toBe('packages/core');
    expect(ws!.byName.has('@acme/deprecated')).toBe(false);
    expect(resolveWorkspaceImport('@acme/core/math', ws!)).toBe('packages/core/math');
  });

  it('expands recursive ** and multi-segment */* globs while skipping node_modules', () => {
    const root = makeTempProject();
    writeFile(
      root,
      'package.json',
      JSON.stringify({
        private: true,
        workspaces: {
          packages: ['packages/**', 'services/*/*', '!packages/**/fixtures/**'],
        },
      }),
    );
    writePkg(root, 'packages/domain/auth', '@acme/auth');
    writePkg(root, 'packages/domain/billing', '@acme/billing');
    writePkg(root, 'packages/domain/fixtures/mock', '@acme/mock');
    writePkg(root, 'packages/domain/auth/node_modules/nested', 'nested-dep');
    writePkg(root, 'services/payments/api', '@acme/payments-api');

    const ws = loadWorkspacePackages(root);
    expect(ws).not.toBeNull();
    expect(ws!.byName.get('@acme/auth')).toBe('packages/domain/auth');
    expect(ws!.byName.get('@acme/billing')).toBe('packages/domain/billing');
    expect(ws!.byName.get('@acme/payments-api')).toBe('services/payments/api');
    expect(ws!.byName.has('@acme/mock')).toBe(false);
    expect(ws!.byName.has('nested-dep')).toBe(false);
  });

  it('matches middle ** negation patterns only on segment boundaries', () => {
    const root = makeTempProject();
    writeFile(
      root,
      'package.json',
      JSON.stringify({
        private: true,
        workspaces: ['packages/**', '!packages/**/skip'],
      }),
    );
    writePkg(root, 'packages/skip', '@acme/skip-root');
    writePkg(root, 'packages/a/skip', '@acme/skip-nested');
    writePkg(root, 'packages/a/noskip', '@acme/noskip');

    const ws = loadWorkspacePackages(root);
    expect(ws).not.toBeNull();
    expect(ws!.byName.has('@acme/skip-root')).toBe(false);
    expect(ws!.byName.has('@acme/skip-nested')).toBe(false);
    expect(ws!.byName.get('@acme/noskip')).toBe('packages/a/noskip');
  });
});
