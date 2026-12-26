/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Project-level import-path alias loading.
 *
 * Reads `compilerOptions.paths` from `tsconfig.json` / `jsconfig.json`
 * at the project root and converts the patterns into a form the
 * import-resolver can consult.
 *
 * This is the single biggest blocker to accurate resolution on modern
 * JS/TS codebases: aliases like `@/components/Foo` (Next, Nuxt, Nest,
 * Vite scaffolds) point into a `paths` map the resolver previously
 * ignored — every import through an alias was treated as unresolvable
 * unless it happened to match the small hard-coded fallback list.
 *
 * Scope:
 *   - reads tsconfig.json, then jsconfig.json
 *   - follows relative `extends` chains (string or TS 5.0+ string[], cycle-safe)
 *     and `${configDir}` placeholders (TS 5.5+)
 *   - falls back to solution-style `references` (e.g. Vite/Vue/React root
 *     tsconfigs pointing at `./tsconfig.app.json`) when root has no `paths`
 *   - honours `compilerOptions.baseUrl` and `compilerOptions.paths`
 *   - supports `*` wildcard (the only TS-supported wildcard)
 *   - does NOT read Vite/webpack/Rollup configs (separate follow-up)
 *
 * The file is parsed as JSON-with-comments-tolerant — tsconfigs in the
 * wild routinely contain `//` and `/* *\/` comments and trailing
 * commas, which JSON.parse rejects. We strip those before parsing.
 */

import * as fs from 'fs';
import * as path from 'path';
import { logDebug } from '../errors';

const MAX_EXTENDS_DEPTH = 16;

/** A single alias pattern from `compilerOptions.paths`. */
export interface AliasPattern {
  /** The literal prefix before `*` (or the whole pattern if no `*`). */
  prefix: string;
  /** The literal suffix after `*` (almost always empty). */
  suffix: string;
  /** Whether the pattern contains a `*` wildcard. */
  hasWildcard: boolean;
  /**
   * Replacement templates. When `hasWildcard` is true, `*` in the
   * replacement is filled with the captured wildcard portion of the
   * import path. Stored relative to {@link baseUrl} (or {@link AliasMap.baseUrl}).
   * tsconfig allows multiple targets per alias (priority order).
   */
  replacements: string[];
  /**
   * Optional per-pattern base directory (absolute) when the alias came from
   * an extended or referenced tsconfig in another directory. Falls back to
   * {@link AliasMap.baseUrl} when omitted.
   */
  baseUrl?: string;
}

export interface AliasMap {
  /** Absolute path. The directory `compilerOptions.paths` is rooted at. */
  baseUrl: string;
  /**
   * Patterns ordered by specificity: longer prefix first, then literal-
   * before-wildcard, so the resolver tries the most-specific match.
   */
  patterns: AliasPattern[];
}

function isOutsideRoot(rel: string): boolean {
  return rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../') || path.isAbsolute(rel);
}

/**
 * Strip JSONC comments + trailing commas so a tsconfig with the usual
 * VS Code-style annotations parses cleanly. Walks the source as a
 * state machine that tracks string context so neither URLs (`https://...`)
 * nor commas inside string literals (`", ]"`) are corrupted.
 */
function stripJsonc(src: string): string {
  let noComments = '';
  let i = 0;
  let inString = false;
  while (i < src.length) {
    const ch = src[i]!;
    if (inString) {
      noComments += ch;
      if (ch === '\\' && i + 1 < src.length) {
        noComments += src[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    noComments += ch;
    i++;
  }

  // Strip trailing commas before } or ] ONLY outside string literals.
  let out = '';
  inString = false;
  for (let j = 0; j < noComments.length; j++) {
    const ch = noComments[j]!;
    if (inString) {
      out += ch;
      if (ch === '\\' && j + 1 < noComments.length) {
        out += noComments[++j]!;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < noComments.length && /\s/.test(noComments[k]!)) k++;
      if (noComments[k] === '}' || noComments[k] === ']') continue;
    }
    out += ch;
  }
  return out;
}

interface RawTsconfig {
  extends?: string | string[];
  references?: Array<{ path?: unknown }>;
  compilerOptions?: {
    baseUrl?: string;
    paths?: Record<string, string[]>;
  };
}

interface ResolvedConfig {
  baseUrl?: string;
  /** Map from alias pattern key -> { targets, baseDir } (already expanded for `${configDir}`). */
  paths: Map<string, { targets: string[]; baseDir: string }>;
}

function readTsconfigLike(filePath: string): RawTsconfig | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(stripJsonc(raw)) as RawTsconfig;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    logDebug('path-aliases: failed to parse', { filePath, err: String(err) });
    return null;
  }
}

/**
 * Resolve a relative `extends` or `references` specifier against `fromDir`.
 * Returns null for non-relative/package specifiers or missing files.
 */
function resolveRelativeConfigPath(specifier: string, fromDir: string): string | null {
  if (!specifier || (!specifier.startsWith('./') && !specifier.startsWith('../') && specifier !== '.' && specifier !== '..')) {
    // Allow bare relative filenames like `tsconfig.app.json` (used in `references`)
    // when they exist directly under fromDir, while skipping scoped/npm packages.
    const direct = path.resolve(fromDir, specifier);
    return resolveConfigFileOrDir(direct);
  }
  return resolveConfigFileOrDir(path.resolve(fromDir, specifier));
}

function resolveConfigFileOrDir(candidate: string): string | null {
  try {
    if (fs.existsSync(candidate)) {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
      if (stat.isDirectory()) {
        const nested = path.join(candidate, 'tsconfig.json');
        if (fs.existsSync(nested) && fs.statSync(nested).isFile()) return nested;
      }
    }
    if (!candidate.endsWith('.json')) {
      const withJson = `${candidate}.json`;
      if (fs.existsSync(withJson) && fs.statSync(withJson).isFile()) return withJson;
    }
  } catch {
    return null;
  }
  return null;
}

function expandConfigDir(value: string, childConfigDir: string): string {
  if (!value.includes('${configDir}')) return value;
  return value.replace(/\$\{configDir\}/g, () => childConfigDir);
}

/**
 * Resolve a tsconfig and its relative `extends` chain.
 * `childConfigDir` is the directory of the root-most config in this extends chain
 * (used to expand TS 5.5 `${configDir}`).
 */
function resolveConfigWithExtends(
  configPath: string,
  childConfigDir: string,
  visited: Set<string>,
  depth: number,
): ResolvedConfig | null {
  if (depth > MAX_EXTENDS_DEPTH) return null;
  const canonical = path.resolve(configPath);
  if (visited.has(canonical)) return null;
  visited.add(canonical);

  const raw = readTsconfigLike(canonical);
  if (!raw) return null;

  const configDir = path.dirname(canonical);
  const mergedPaths = new Map<string, { targets: string[]; baseDir: string }>();
  let inheritedBaseUrl: string | undefined;

  const extendsList = typeof raw.extends === 'string'
    ? [raw.extends]
    : Array.isArray(raw.extends)
      ? raw.extends.filter((e): e is string => typeof e === 'string')
      : [];

  for (const ext of extendsList) {
    const extPath = resolveRelativeConfigPath(ext, configDir);
    if (!extPath) continue;
    const parent = resolveConfigWithExtends(extPath, childConfigDir, visited, depth + 1);
    if (!parent) continue;
    if (parent.baseUrl) inheritedBaseUrl = parent.baseUrl;
    for (const [pattern, entry] of parent.paths) {
      mergedPaths.set(pattern, entry);
    }
  }

  const co = raw.compilerOptions ?? {};
  const ownBaseUrl = typeof co.baseUrl === 'string' && co.baseUrl.trim()
    ? path.resolve(configDir, expandConfigDir(co.baseUrl.trim(), childConfigDir))
    : undefined;
  const effectiveBaseUrl = ownBaseUrl ?? inheritedBaseUrl;

  if (co.paths && typeof co.paths === 'object') {
    const pathsBaseDir = effectiveBaseUrl ?? configDir;
    for (const [pattern, targets] of Object.entries(co.paths)) {
      if (!Array.isArray(targets) || targets.length === 0) continue;
      const filtered = targets
        .filter((t): t is string => typeof t === 'string')
        .map((t) => expandConfigDir(t, childConfigDir));
      if (filtered.length === 0) continue;
      mergedPaths.set(pattern, { targets: filtered, baseDir: pathsBaseDir });
    }
  }

  return { baseUrl: effectiveBaseUrl, paths: mergedPaths };
}

function splitWildcard(pattern: string): {
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
} {
  const star = pattern.indexOf('*');
  if (star === -1) return { prefix: pattern, suffix: '', hasWildcard: false };
  return {
    prefix: pattern.slice(0, star),
    suffix: pattern.slice(star + 1),
    hasWildcard: true,
  };
}

/**
 * Load aliases for `projectRoot`. Returns `null` when no tsconfig /
 * jsconfig is present or when the config (including relative `extends`
 * and solution-style `references`) defines no usable `paths`.
 *
 * Cheap to call repeatedly — caching is the caller's job (the
 * resolver does it via {@link aliasCache}).
 */
export function loadProjectAliases(projectRoot: string): AliasMap | null {
  const candidates = ['tsconfig.json', 'jsconfig.json'];
  let usedPath: string | null = null;
  let usedFile: string | null = null;
  let resolved: ResolvedConfig | null = null;

  for (const name of candidates) {
    const p = path.join(projectRoot, name);
    if (fs.existsSync(p)) {
      const res = resolveConfigWithExtends(p, path.dirname(path.resolve(p)), new Set(), 0);
      if (res) {
        usedPath = p;
        usedFile = name;
        resolved = res;
        break;
      }
    }
  }
  if (!resolved || !usedPath) return null;

  // Solution-style tsconfig fallback (Vite / Vue / React / Angular):
  // root tsconfig.json has `"files": []` and `"references": [{ "path": "./tsconfig.app.json" }]`
  // where `compilerOptions.paths` lives in the referenced config.
  if (resolved.paths.size === 0) {
    const rootRaw = readTsconfigLike(usedPath);
    const refs = Array.isArray(rootRaw?.references) ? rootRaw.references : [];
    const rootDir = path.dirname(path.resolve(usedPath));
    for (const ref of refs) {
      if (typeof ref?.path !== 'string' || !ref.path.trim()) continue;
      const refPath = resolveRelativeConfigPath(ref.path.trim(), rootDir);
      if (!refPath) continue;
      const relToRoot = path.relative(projectRoot, refPath);
      if (isOutsideRoot(relToRoot)) continue;
      const refResolved = resolveConfigWithExtends(refPath, path.dirname(refPath), new Set(), 0);
      if (!refResolved) continue;
      if (!resolved.baseUrl && refResolved.baseUrl) {
        resolved.baseUrl = refResolved.baseUrl;
      }
      // First reference wins on duplicate keys (e.g. tsconfig.app.json before tsconfig.node.json).
      for (const [pattern, entry] of refResolved.paths) {
        if (!resolved.paths.has(pattern)) {
          resolved.paths.set(pattern, entry);
        }
      }
    }
  }

  if (resolved.paths.size === 0) {
    // baseUrl alone isn't an "alias" per se; with no paths we'd just
    // be redirecting the whole tree. Skip — the existing resolver
    // already handles relative imports.
    return null;
  }

  const baseUrl = resolved.baseUrl ?? path.resolve(projectRoot);
  const patterns: AliasPattern[] = [];
  for (const [pattern, entry] of resolved.paths) {
    const { prefix, suffix, hasWildcard } = splitWildcard(pattern);
    patterns.push({
      prefix,
      suffix,
      hasWildcard,
      replacements: entry.targets,
      ...(entry.baseDir !== baseUrl ? { baseUrl: entry.baseDir } : {}),
    });
  }

  // Specificity sort: longer prefix first; literal patterns before
  // wildcard patterns of the same prefix length. TypeScript itself
  // uses a similar "most specific match wins" rule.
  patterns.sort((a, b) => {
    if (a.prefix.length !== b.prefix.length) return b.prefix.length - a.prefix.length;
    if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1;
    return 0;
  });

  logDebug('path-aliases loaded', {
    file: usedFile,
    baseUrl,
    patternCount: patterns.length,
  });

  return { baseUrl, patterns };
}

/**
 * Resolve an import path through an {@link AliasMap}. Returns the list
 * of candidate filesystem paths (relative to `projectRoot`), in the
 * priority order defined by tsconfig (multiple replacements per alias
 * are tried in order). Returns `[]` when no alias matches.
 *
 * Callers still need to try each candidate with the language's
 * extension list — this function only does the alias rewrite.
 */
export function applyAliases(
  importPath: string,
  aliases: AliasMap,
  projectRoot: string
): string[] {
  for (const pat of aliases.patterns) {
    if (!importPath.startsWith(pat.prefix)) continue;
    if (pat.suffix && !importPath.endsWith(pat.suffix)) continue;

    let captured = '';
    if (pat.hasWildcard) {
      if (pat.prefix.length + pat.suffix.length > importPath.length) continue;
      captured = importPath.slice(pat.prefix.length, importPath.length - pat.suffix.length);
    } else if (importPath !== pat.prefix) {
      // Literal pattern must match exactly.
      continue;
    }

    const patternBaseUrl = pat.baseUrl ?? aliases.baseUrl;
    const out: string[] = [];
    for (const target of pat.replacements) {
      // Callback form avoids JS String.replace interpreting `$&`/`$$`/`$'`
      // inside captured segments (e.g. SvelteKit `$lib` or route params).
      const filled = pat.hasWildcard ? target.replace('*', () => captured) : target;
      // baseUrl is absolute; produce a path relative to projectRoot
      const absolute = path.resolve(patternBaseUrl, filled);
      const relative = path.relative(projectRoot, absolute);
      // Skip if the rewrite escapes the project root (unsafe + can't
      // be looked up via the file index anyway).
      if (isOutsideRoot(relative)) continue;
      out.push(relative.replace(/\\/g, '/'));
    }
    return out;
  }
  return [];
}
