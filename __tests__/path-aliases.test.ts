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
import { loadProjectAliases, applyAliases } from '../src/resolution/path-aliases';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-aliases-'));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf-8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('loadProjectAliases & applyAliases', () => {
  it('follows relative extends chains and resolves parent paths relative to parent directory', () => {
    const root = makeTempProject();
    // SvelteKit-style generated base config living in a subdirectory.
    writeFile(
      root,
      '.svelte-kit/tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '$lib/*': ['../src/lib/*'],
            '$lib': ['../src/lib'],
          },
        },
      }),
    );
    writeFile(
      root,
      'tsconfig.json',
      `{
        // Inherit aliases from generated SvelteKit config (omitting .json)
        "extends": "./.svelte-kit/tsconfig",
        "compilerOptions": {
          "strict": true,
        },
      }`,
    );

    const aliases = loadProjectAliases(root);
    expect(aliases).not.toBeNull();
    expect(applyAliases('$lib/utils/format', aliases!, root)).toEqual(['src/lib/utils/format']);
    expect(applyAliases('$lib', aliases!, root)).toEqual(['src/lib']);
  });

  it('supports TS 5.0+ array extends with later-parent and child override precedence', () => {
    const root = makeTempProject();
    writeFile(
      root,
      'configs/a.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@shared/*': ['../packages/old-shared/*'],
            '@only-a/*': ['../packages/a/*'],
          },
        },
      }),
    );
    writeFile(
      root,
      'configs/b.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@shared/*': ['../packages/new-shared/*'],
          },
        },
      }),
    );
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({
        extends: ['./configs/a.json', './configs/b.json'],
        compilerOptions: {
          paths: {
            '@app/*': ['./src/*'],
          },
        },
      }),
    );

    const aliases = loadProjectAliases(root)!;
    expect(aliases).not.toBeNull();
    expect(applyAliases('@shared/auth', aliases, root)).toEqual(['packages/new-shared/auth']);
    expect(applyAliases('@only-a/math', aliases, root)).toEqual(['packages/a/math']);
    expect(applyAliases('@app/index', aliases, root)).toEqual(['src/index']);
  });

  it('expands TS 5.5+ ${configDir} against the child config directory', () => {
    const root = makeTempProject();
    writeFile(
      root,
      'configs/base.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['${configDir}/src/*'],
          },
        },
      }),
    );
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({
        extends: './configs/base.json',
      }),
    );

    const aliases = loadProjectAliases(root)!;
    expect(aliases).not.toBeNull();
    expect(applyAliases('@/components/Button', aliases, root)).toEqual(['src/components/Button']);
  });

  it('terminates safely on circular extends chains', () => {
    const root = makeTempProject();
    writeFile(root, 'tsconfig.json', JSON.stringify({ extends: './tsconfig.b.json' }));
    writeFile(
      root,
      'tsconfig.b.json',
      JSON.stringify({
        extends: './tsconfig.json',
        compilerOptions: { paths: { '@/*': ['./src/*'] } },
      }),
    );

    const aliases = loadProjectAliases(root)!;
    expect(aliases).not.toBeNull();
    expect(applyAliases('@/main', aliases, root)).toEqual(['src/main']);
  });

  it('falls back to solution-style references (Vite/Vue/React) when root has no paths', () => {
    const root = makeTempProject();
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }],
      }),
    );
    writeFile(
      root,
      'tsconfig.app.json',
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@/*': ['./src/*'],
            '@shared/*': ['./src/app-shared/*'],
          },
        },
      }),
    );
    writeFile(
      root,
      'tsconfig.node.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@shared/*': ['./scripts/shared/*'],
            '@scripts/*': ['./scripts/*'],
          },
        },
      }),
    );

    const aliases = loadProjectAliases(root)!;
    expect(aliases).not.toBeNull();
    expect(applyAliases('@/App', aliases, root)).toEqual(['src/App']);
    // First reference wins on duplicate alias key.
    expect(applyAliases('@shared/types', aliases, root)).toEqual(['src/app-shared/types']);
    expect(applyAliases('@scripts/build', aliases, root)).toEqual(['scripts/build']);
  });

  it('preserves commas and comment-like tokens inside JSONC string literals', () => {
    const root = makeTempProject();
    writeFile(
      root,
      'tsconfig.json',
      `{
        // line comment
        /* block comment */
        "description": "keep , ] and , } and https://example.com intact",
        "compilerOptions": {
          "paths": {
            "@/*": ["./src/*",],
          },
        },
      }`,
    );

    const aliases = loadProjectAliases(root)!;
    expect(aliases).not.toBeNull();
    expect(applyAliases('@/api', aliases, root)).toEqual(['src/api']);
  });

  it('handles $ replacement tokens, overlapping prefix/suffix, and root containment cleanly', () => {
    const root = makeTempProject();
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
            'a*a': ['./src/wrap/*'],
            '@escape/*': ['../outside/*'],
            '@dotdot/*': ['./..internal/*'],
          },
        },
      }),
    );

    const aliases = loadProjectAliases(root)!;
    expect(aliases).not.toBeNull();
    // `$&` and `$$` must NOT expand as JS String.replace special patterns.
    expect(applyAliases('@/routes/$&/$$/page', aliases, root)).toEqual(['src/routes/$&/$$/page']);
    // `a*a` requires at least 2 characters ("aa"); single "a" must not match.
    expect(applyAliases('a', aliases, root)).toEqual([]);
    expect(applyAliases('aba', aliases, root)).toEqual(['src/wrap/b']);
    // Paths escaping projectRoot are dropped, while `..internal` inside root is allowed.
    expect(applyAliases('@escape/secret', aliases, root)).toEqual([]);
    expect(applyAliases('@dotdot/helper', aliases, root)).toEqual(['..internal/helper']);
  });
});
