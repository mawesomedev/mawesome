import { dirname, join, relative, resolve, sep } from 'node:path';
import type { AstNode, TypeScriptEngine } from './engine.ts';
import type { FileSystem } from './fs.ts';
import { expandPatternTarget, isWithin, patternMatches, publishedPredicate } from './fsutil.ts';
import { type Manifest, readManifest } from './manifest.ts';
import type { TypeResolutionMode, UncheckedSpecifier } from './types.ts';
import { activeTypesVersions, satisfiesTypesVersion } from './typesversions.ts';

/** How an external requirement was expressed — affects how it is resolved. */
export type SpecifierKind = 'module' | 'type-reference';

/** An external bare specifier and the declaration file it was first seen in. */
export interface ExternalSpecifier {
	specifier: string;
	kind: SpecifierKind;
	/** Package-relative path of the `.d.ts` it appears in. */
	firstSeenIn: string;
	/**
	 * `true` when *every* occurrence of this specifier was an inline `import("x")` type — i.e. it
	 * never appeared as an author-written top-level `import`/`export`. A strong leaked-type signal
	 * (tsc inlines `import()` when a dependency's API pulls a type in), though a hand-written inline
	 * import is indistinguishable in the `.d.ts`, so it's not a proof.
	 */
	inlineOnly: boolean;
	/** An explicit `resolution-mode` attribute on the reference; absent → the profile default (ESM). */
	resolutionMode: TypeResolutionMode | undefined;
}

/**
 * Whether the type surface had anything to analyze:
 * - `covered` — at least one declaration entry point resolved and was scanned;
 * - `not-built` — types are declared but none resolve (build output missing);
 * - `ignored-by-exports`: a `types`/`typings` field resolves, but `exports` hides it from TypeScript;
 * - `unreachable` — `.d.ts` ship but no manifest entry exposes them;
 * - `none` — the package legitimately declares and ships no types.
 */
export type TypeCoverage = 'covered' | 'not-built' | 'ignored-by-exports' | 'unreachable' | 'none';

/** The discovered type surface: scanned files and the specifiers they reference. */
export interface SurfaceScan {
	files: string[];
	externals: ExternalSpecifier[];
	unchecked: UncheckedSpecifier[];
	coverage: TypeCoverage;
}

const DTS_RE = /\.d\.[mc]?ts$/;

/**
 * The active conditions for the v1 type surface (NodeNext / ESM), besides `types`.
 * `require`, `browser`, `development`, `production` are intentionally excluded —
 * the entry surface is profile-driven, never the union of all branches.
 */
const ACTIVE_CONDITIONS = new Set(['import', 'node', 'default']);

/**
 * Scans the package's released type surface: discovers declaration entry points
 * from the manifest, then follows relative imports between `.d.ts` files,
 * collecting every external specifier reachable on the way.
 */
export function scanTypeSurface(
	engine: TypeScriptEngine,
	fs: FileSystem,
	root: string,
	manifest: Manifest,
	conditions: readonly string[] = [],
	includeFiles?: ReadonlySet<string>,
): SurfaceScan {
	// Keyed by `${kind}:${mode}:${specifier}`; values aggregate `inlineOnly` across every occurrence.
	const externalsByKey = new Map<string, ExternalSpecifier>();
	const unchecked: UncheckedSpecifier[] = [];
	const visited = new Set<string>();
	const published = publishedPredicate(root, includeFiles);
	const active = new Set([...ACTIVE_CONDITIONS, ...conditions]);
	const lookup = createExportsLookup(engine.version, fs, root, active, published);
	const resolveAlias = createAliasResolver(engine.version, fs, root, conditions, published);
	const queue = typeEntryPoints(engine.version, fs, root, manifest, lookup, published);

	while (queue.length > 0) {
		const file = queue.shift();
		if (file === undefined || visited.has(file)) {
			continue;
		}
		visited.add(file);
		const rel = relative(root, file);

		for (const ref of specifiersIn(engine, fs, file)) {
			if (ref.kind === 'module' && isRelative(ref.specifier)) {
				const target = resolveRelativeDts(fs, file, ref.specifier, root);
				// Only follow into a file the package actually publishes — a consumer can't reach the rest.
				if (target !== undefined && !visited.has(target) && published(target)) {
					queue.push(target);
				}
				continue;
			}
			// The package's own files behind a `#` alias are reachable even when `exports` hides them.
			const aliased = resolveAlias(ref.specifier, file, ref.resolutionMode);
			if (aliased !== undefined) {
				queue.push(aliased);
				continue;
			}
			if (ref.dynamic) {
				unchecked.push({ specifier: ref.specifier, reason: 'dynamic specifier', firstSeenIn: rel });
				continue;
			}
			/* The mode is part of the key: each requested resolution mode is a distinct requirement.
			 * An absent attribute collapses with an explicit `import` — both resolve in the profile default (ESM). */
			const dedupeKey = `${ref.kind}:${ref.resolutionMode ?? 'import'}:${ref.specifier}`;
			const existing = externalsByKey.get(dedupeKey);
			if (existing === undefined) {
				externalsByKey.set(dedupeKey, {
					specifier: ref.specifier,
					kind: ref.kind,
					firstSeenIn: rel,
					inlineOnly: ref.inlineImport,
					resolutionMode: ref.resolutionMode,
				});
			} else if (!ref.inlineImport) {
				// A later author-written occurrence means it's no longer inline-only (a direct reference).
				existing.inlineOnly = false;
			}
		}
	}

	const coverage = typeCoverage(engine.version, fs, root, manifest, visited.size > 0, published);
	const externals = [...externalsByKey.values()];
	return { files: [...visited].map((f) => relative(root, f)), externals, unchecked, coverage };
}

/** Classifies why a type surface was empty, so "clean" is never confused with "nothing to audit". */
function typeCoverage(
	tsVersion: string,
	fs: FileSystem,
	root: string,
	manifest: Manifest,
	scannedAny: boolean,
	published: (abs: string) => boolean,
): TypeCoverage {
	if (scannedAny) {
		return 'covered';
	}
	// TS skips `types`/`typings` when `exports` exists, so a built legacy entry is hidden, not missing.
	if (
		manifest.exports !== undefined &&
		!exportsDeclaresTypes(manifest.exports, tsVersion) &&
		[manifest.types, manifest.typings].some(
			(target) => legacyDeclarationPath(fs, root, target, published) !== undefined,
		)
	) {
		return 'ignored-by-exports';
	}
	// A declared types entry that did not resolve means the build output is absent.
	if (manifestDeclaresTypes(manifest, tsVersion)) {
		return 'not-built';
	}
	// Published declarations exist on disk but nothing in the manifest exposes them.
	if (allDeclarationFiles(fs, root, published).length > 0) {
		return 'unreachable';
	}
	return 'none';
}

/** `true` when the manifest explicitly declares type declarations, for `tsVersion` if given (field or `types` condition). */
export function manifestDeclaresTypes(manifest: Manifest, tsVersion?: string): boolean {
	if (manifest.types !== undefined || manifest.typings !== undefined) {
		return true;
	}
	if (manifest.typesVersions !== undefined) {
		return true;
	}
	return manifest.exports !== undefined && exportsDeclaresTypes(manifest.exports, tsVersion);
}

/** `true` if any conditional `exports` branch carries a `types` condition. */
function exportsDeclaresTypes(node: unknown, tsVersion?: string): boolean {
	if (node === null || typeof node !== 'object') {
		return false;
	}
	if (Array.isArray(node)) {
		return node.some((item) => exportsDeclaresTypes(item, tsVersion));
	}
	return Object.entries(node).some(([key, value]) =>
		isTypesCondition(key)
			? tsVersion === undefined || matchesTypesCondition(key, tsVersion)
			: exportsDeclaresTypes(value, tsVersion),
	);
}

const VERSIONED_TYPES_PREFIX = 'types@';

/** `true` for `types` and for its version-specific form, e.g. `types@>=7`. */
function isTypesCondition(key: string): boolean {
	return key === 'types' || key.startsWith(VERSIONED_TYPES_PREFIX);
}

/** `true` when a types condition applies to the running TypeScript version. */
function matchesTypesCondition(key: string, tsVersion: string): boolean {
	return (
		key === 'types' || satisfiesTypesVersion(tsVersion, key.slice(VERSIONED_TYPES_PREFIX.length))
	);
}

/** Discovers absolute paths of the declaration entry points from the manifest. */
function typeEntryPoints(
	tsVersion: string,
	fs: FileSystem,
	root: string,
	manifest: Manifest,
	lookup: ExportsLookup,
	published: (abs: string) => boolean,
): string[] {
	const found = new Set<string>();
	const addTarget = (target: string | undefined): void => {
		const abs = target === undefined ? undefined : lookup.publishedFile(toDeclarationPath(target));
		if (abs !== undefined) {
			found.add(abs);
		}
	};

	if (manifest.exports !== undefined) {
		// `exports` encapsulates the package: only its (profile-selected) targets are the
		// surface. Legacy `types`/`typings` and `typesVersions` are ignored when `exports`
		// is present (TS does extension substitution from the JS target instead).
		return exportsDeclarations(manifest.exports, lookup);
	}

	// No `exports`: `typesVersions` (current TS) may redirect where declarations live.
	const tv = activeTypesVersions(manifest.typesVersions, tsVersion);
	if (tv?.catchAll) {
		// A `"*"` catch-all governs every subpath, so the active mapping's targets are the
		// whole reachable surface — scan exactly those (excluding sibling/older-TS dirs that
		// whole-tarball scanning would otherwise over-include).
		for (const target of tv.targets) {
			expandPatternTarget(fs, root, target).forEach(addTarget);
		}
		return [...found];
	}

	// Otherwise consumers can deep-import any published declaration file: the reachable set
	// is every `.d.ts` in the tarball, plus the legacy entry points and any `typesVersions`
	// targets (additive, so a non-catch-all mapping never causes under-scanning).
	addTarget(manifest.types);
	addTarget(manifest.typings);
	addTarget(manifest.module);
	addTarget(manifest.main);
	for (const target of tv?.targets ?? []) {
		expandPatternTarget(fs, root, target).forEach(addTarget);
	}
	for (const file of allDeclarationFiles(fs, root, published)) {
		found.add(file);
	}
	return [...found];
}

/** A declaration file, `null` when the search ends without one, or `undefined` to keep searching. */
type Selection = string | null | undefined;

/** How `exports` conditions and targets are evaluated for the v1 profile. */
interface ExportsLookup {
	/** The absolute path of a published package file, if there is one at `path`. */
	publishedFile(path: string | undefined): string | undefined;
	isActive(condition: string): boolean;
	/** Finds the declaration file behind a target; `null` when TypeScript source is there instead. */
	resolveTarget(target: string): Selection;
	/** Lists what `*` stands for in each package file that a pattern target can lead to. */
	matchesOf(pattern: string): string[];
}

/** Stands for `*` in a subpath that no package file, and no more specific key, corresponds to. */
const UNMATCHED_SUBPATH = '\u{10FFFD}';

/** `true` when Node and TypeScript accept a target: `./`-prefixed, and never leaving the package. */
function isValidExportsTarget(target: string): boolean {
	return (
		target.startsWith('./') &&
		!target
			.slice(2)
			.split(/[\\/]/)
			.some((segment) => segment === '..' || segment === '.' || segment === 'node_modules')
	);
}

/** Evaluates `exports` and `imports` maps against the files the package publishes. */
function createExportsLookup(
	tsVersion: string,
	fs: FileSystem,
	root: string,
	active: ReadonlySet<string>,
	published: (abs: string) => boolean,
): ExportsLookup {
	const publishedFile = (path: string | undefined): string | undefined => {
		const abs = path === undefined ? undefined : resolve(root, path);
		return abs !== undefined && fs.isFile(abs) && published(abs) ? abs : undefined;
	};
	return {
		publishedFile,
		isActive: (key) =>
			isTypesCondition(key) ? matchesTypesCondition(key, tsVersion) : active.has(key),
		resolveTarget: (target) => {
			if (!isValidExportsTarget(target)) {
				return undefined;
			}
			const declaration = publishedFile(toDeclarationPath(target));
			if (declaration !== undefined) {
				return declaration;
			}
			const hasSource = toSourcePaths(target).some((path) => publishedFile(path) !== undefined);
			return hasSource ? null : undefined;
		},
		matchesOf: (pattern) =>
			[pattern, toDeclarationPath(pattern)].flatMap((path) =>
				path === undefined ? [] : patternMatches(fs, root, path),
			),
	};
}

/** Lists the declaration files an `exports` field exposes. */
function exportsDeclarations(exportsField: unknown, lookup: ExportsLookup): string[] {
	const found = new Set<string>();
	const add = (node: unknown, match?: string): void => {
		const selected = selectDeclaration(node, lookup, match);
		if (typeof selected === 'string') {
			found.add(selected);
		}
	};
	if (!isSubpathMap(exportsField)) {
		add(exportsField);
		return [...found];
	}
	const ownerOf = subpathOwner(Object.keys(exportsField));
	for (const [key, node] of Object.entries(exportsField)) {
		if (!key.includes('*')) {
			add(node);
			continue;
		}
		// Each concrete subpath selects its own condition, since a target may exist for only some of them.
		const matches = new Set(activeTargets(node, lookup).flatMap((path) => lookup.matchesOf(path)));
		// A target without `*` serves every subpath, including those that match no file.
		matches.add(UNMATCHED_SUBPATH);
		for (const match of matches) {
			if (ownerOf(key.replace('*', () => match)) === key) {
				add(node, match);
			}
		}
	}
	return [...found];
}

/** An alias that resolves, but not to a declaration file of this package. */
const NOTHING_TO_SCAN = '';

/** Resolves a `#` alias used in `file` to one of the package's own declaration files, if it leads to one. */
type AliasResolver = (
	specifier: string,
	file: string,
	mode: TypeResolutionMode | undefined,
) => string | undefined;

function createAliasResolver(
	tsVersion: string,
	fs: FileSystem,
	root: string,
	conditions: readonly string[],
	published: (abs: string) => boolean,
): AliasResolver {
	return (specifier, file, mode) => {
		if (!specifier.startsWith('#')) {
			return undefined;
		}
		const scope = nearestPackageDir(fs, root, dirname(file));
		const { imports } = readManifest(fs, scope);
		if (imports === null || typeof imports !== 'object') {
			return undefined;
		}
		const aliases = imports as Record<string, unknown>;
		const ownerOf = subpathOwner(Object.keys(aliases));
		const active = new Set([...ACTIVE_CONDITIONS, ...conditions]);
		if (mode === 'require') {
			active.delete('import');
			active.add('require');
		}
		const files = createExportsLookup(tsVersion, fs, scope, active, published);
		const visiting = new Set<string>();
		const select = (alias: string): Selection => {
			const key = ownerOf(alias);
			if (key === undefined || visiting.has(alias)) {
				return undefined;
			}
			visiting.add(alias);
			const selected = selectDeclaration(aliases[key], lookup, patternMatch(key, alias));
			visiting.delete(alias);
			return selected;
		};
		const lookup: ExportsLookup = {
			...files,
			resolveTarget: (target) => {
				if (target.startsWith('#')) {
					// Unlike a direct `null`, one at the end of a chain lets the search continue.
					return select(target) ?? undefined;
				}
				// Another package ends the search, and so does an untyped file: unlike `exports`, there is no second pass.
				if (!/^\.{0,2}\//.test(target)) {
					return NOTHING_TO_SCAN;
				}
				if (!isValidExportsTarget(target)) {
					return undefined;
				}
				const selected = files.resolveTarget(target);
				// TypeScript accepts `.js` and `.jsx` for each other.
				const swapped = target.replace(/\.js(x?)$/, (_, x: string) => (x ? '.js' : '.jsx'));
				const isUntyped = [target, swapped].some((path) => files.publishedFile(path) !== undefined);
				return selected ?? (selected === null || isUntyped ? NOTHING_TO_SCAN : undefined);
			},
		};
		return select(specifier) || undefined;
	};
}

/** The closest directory at or above `dir`, up to `root`, that has its own `package.json`. */
function nearestPackageDir(fs: FileSystem, root: string, dir: string): string {
	let current = dir;
	while (isWithin(root, current) && !fs.isFile(join(current, 'package.json'))) {
		current = dirname(current);
	}
	return isWithin(root, current) ? current : root;
}

/** The text that `*` stands for when `key` governs `subpath`; `undefined` for an exact key. */
function patternMatch(key: string, subpath: string): string | undefined {
	const [prefix = '', suffix] = key.split('*');
	return suffix === undefined
		? undefined
		: subpath.slice(prefix.length, subpath.length - suffix.length);
}

/** Builds a lookup for the one `exports` or `imports` key that governs a subpath: an exact key, else the most specific pattern. */
function subpathOwner(keys: readonly string[]): (subpath: string) => string | undefined {
	const exact = new Set(keys.filter((key) => !key.includes('*')));
	const patterns = keys
		.filter((key) => key.split('*').length === 2)
		.toSorted((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
		.map((key) => ({ key, prefix: key.split('*')[0] ?? '', suffix: key.split('*')[1] ?? '' }));
	return (subpath) =>
		exact.has(subpath)
			? subpath
			: patterns.find(
					({ key, prefix, suffix }) =>
						subpath.length >= key.length && subpath.startsWith(prefix) && subpath.endsWith(suffix),
				)?.key;
}

/** Lists every target reachable through the active conditions. */
function activeTargets(node: unknown, lookup: ExportsLookup): string[] {
	return typeof node === 'string'
		? [node]
		: activeBranches(node, lookup).flatMap((branch) => activeTargets(branch, lookup));
}

/** The values to try in order: array items, or those behind the active conditions. */
function activeBranches(node: unknown, lookup: ExportsLookup): unknown[] {
	if (Array.isArray(node)) {
		return node;
	}
	return node === null || typeof node !== 'object'
		? []
		: Object.entries(node)
				.filter(([condition]) => lookup.isActive(condition))
				.map(([, value]) => value);
}

/** `true` when an `exports` value maps subpaths (`"."`, `"./x"`) rather than conditions. */
function isSubpathMap(node: unknown): node is Record<string, unknown> {
	return (
		node !== null &&
		typeof node === 'object' &&
		!Array.isArray(node) &&
		Object.keys(node).some((key) => key.startsWith('.'))
	);
}

/**
 * Resolves a conditional `exports` value the way TypeScript does, with `*` standing for `match`.
 * The first active condition in manifest order wins, unless nothing is found behind it.
 * An explicit `null` hides the subpath and ends the search.
 */
function selectDeclaration(node: unknown, lookup: ExportsLookup, match?: string): Selection {
	if (node === null) {
		return null;
	}
	if (typeof node === 'string') {
		return lookup.resolveTarget(match === undefined ? node : node.replaceAll('*', () => match));
	}
	for (const branch of activeBranches(node, lookup)) {
		const selected = selectDeclaration(branch, lookup, match);
		if (selected !== undefined) {
			return selected;
		}
	}
	return undefined;
}

/** Lists every published declaration file in the tree, excluding bundled deps. */
function allDeclarationFiles(
	fs: FileSystem,
	root: string,
	published: (abs: string) => boolean,
): string[] {
	const out: string[] = [];
	for (const rel of fs.readdirRecursive(root)) {
		if (rel.split(sep).includes('node_modules')) {
			continue;
		}
		if (DTS_RE.test(rel)) {
			const abs = resolve(root, rel);
			if (published(abs)) {
				out.push(abs);
			}
		}
	}
	return out;
}

/**
 * Resolves a legacy `types`/`typings` target the way TypeScript's node10 lookup does.
 * An extensionless target tries `<target>.d.ts`, then `<target>/index.d.ts` for a directory.
 */
function legacyDeclarationPath(
	fs: FileSystem,
	root: string,
	target: string | undefined,
	published: (abs: string) => boolean,
): string | undefined {
	if (target === undefined) {
		return undefined;
	}
	const dts = toDeclarationPath(target);
	const bare = target.replace(/\/+$/, '');
	const candidates = dts === undefined ? [`${bare}.d.ts`, `${bare}/index.d.ts`] : [dts];
	for (const candidate of candidates) {
		const abs = resolve(root, candidate);
		if (isWithin(root, abs) && fs.isFile(abs) && published(abs)) {
			return abs;
		}
	}
	return undefined;
}

/** Maps a runtime or declaration target to its declaration-file form, or `undefined`. */
function toDeclarationPath(target: string): string | undefined {
	if (DTS_RE.test(target)) {
		return target;
	}
	if (target.endsWith('.mjs')) {
		return `${target.slice(0, -'.mjs'.length)}.d.mts`;
	}
	if (target.endsWith('.cjs')) {
		return `${target.slice(0, -'.cjs'.length)}.d.cts`;
	}
	if (/\.jsx?$/.test(target)) {
		return target.replace(/\.jsx?$/, '.d.ts');
	}
	return undefined;
}

/** Lists the TypeScript source files that TypeScript would pick for a target. */
function toSourcePaths(target: string): string[] {
	if (DTS_RE.test(target)) {
		return [];
	}
	if (/\.(?:[mc]?ts|tsx)$/.test(target)) {
		return [target];
	}
	const [, stem, kind] = /^(.*)\.([mc]?)jsx?$/.exec(target) ?? [];
	if (stem === undefined) {
		return [];
	}
	return kind ? [`${stem}.${kind}ts`] : [`${stem}.ts`, `${stem}.tsx`];
}

interface RawSpecifier {
	specifier: string;
	kind: SpecifierKind;
	dynamic: boolean;
	/**
	 * `true` for an inline `import("x")` type node (vs an author-written top-level import). tsc
	 * usually *synthesizes* these when a dependency's API leaks a type, so they're a strong leak
	 * signal — but a hand-written inline import looks identical in the `.d.ts`, so it's not a proof.
	 */
	inlineImport: boolean;
	resolutionMode: TypeResolutionMode | undefined;
}

/** The `resolution-mode` import attribute carried by a reference, when present and valid. */
function attributeResolutionMode(
	engine: TypeScriptEngine,
	node: AstNode,
): TypeResolutionMode | undefined {
	for (const element of engine.importAttributes(node)) {
		if (element.name.text === 'resolution-mode' && engine.guards.isStringLiteral(element.value)) {
			const value = element.value.text;
			if (value === 'import' || value === 'require') {
				return value;
			}
		}
	}
	return undefined;
}

/** Extracts all module specifiers and type references from a declaration file. */
function specifiersIn(engine: TypeScriptEngine, fs: FileSystem, file: string): RawSpecifier[] {
	const text = fs.readFile(file);
	const { guards } = engine;
	const source = engine.parse(file, text, 'ts');
	const out: RawSpecifier[] = [];

	for (const directive of source.typeReferences) {
		// `/// <reference types="x" />` — a type-only requirement (resolved as a directive).
		out.push({
			specifier: directive.name,
			kind: 'type-reference',
			dynamic: false,
			inlineImport: false,
			resolutionMode: directive.resolutionMode,
		});
	}

	const visit = (node: AstNode): void => {
		if (
			(guards.isImportDeclaration(node) || guards.isExportDeclaration(node)) &&
			node.moduleSpecifier !== undefined &&
			guards.isStringLiteral(node.moduleSpecifier)
		) {
			// A top-level `import`/`export … from` is author-written, not an inline import type.
			out.push({
				specifier: node.moduleSpecifier.text,
				kind: 'module',
				dynamic: false,
				inlineImport: false,
				resolutionMode: attributeResolutionMode(engine, node),
			});
		} else if (
			guards.isImportEqualsDeclaration(node) &&
			guards.isExternalModuleReference(node.moduleReference) &&
			guards.isStringLiteral(node.moduleReference.expression)
		) {
			// `import x = require("y")` is require-shaped — tsc resolves it in CJS mode.
			out.push({
				specifier: node.moduleReference.expression.text,
				kind: 'module',
				dynamic: false,
				inlineImport: false,
				resolutionMode: 'require',
			});
		} else if (guards.isImportTypeNode(node)) {
			const arg = node.argument;
			if (guards.isLiteralTypeNode(arg) && guards.isStringLiteral(arg.literal)) {
				/* An inline `import("x").T` type — usually tsc-synthesized when a dependency's API leaks `x`'s type (the leak signal), though indistinguishable from a hand-written one. */
				out.push({
					specifier: arg.literal.text,
					kind: 'module',
					dynamic: false,
					inlineImport: true,
					resolutionMode: attributeResolutionMode(engine, node),
				});
			} else {
				out.push({
					specifier: arg.getText(),
					kind: 'module',
					dynamic: true,
					inlineImport: false,
					resolutionMode: undefined,
				});
			}
		} else if (guards.isModuleDeclaration(node) && guards.isStringLiteral(node.name)) {
			// A `declare module "x"` augmentation in an external-module file requires `x`
			// (so its types exist to augment). Ambient script stubs and pattern names
			// (`*.svg`) provide a module instead and are not requirements.
			const name = node.name.text;
			if (source.isExternalModule && !name.includes('*')) {
				out.push({
					specifier: name,
					kind: 'module',
					dynamic: false,
					inlineImport: false,
					resolutionMode: undefined,
				});
			}
		}
		node.forEachChild(visit);
	};
	visit(source.root);
	return out;
}

function isRelative(specifier: string): boolean {
	return specifier.startsWith('.');
}

/** Resolves a relative specifier from a `.d.ts` to the declaration file it targets. */
function resolveRelativeDts(
	fs: FileSystem,
	fromFile: string,
	specifier: string,
	root: string,
): string | undefined {
	const base = resolve(dirname(fromFile), specifier);
	const candidates = DTS_RE.test(specifier)
		? [base]
		: [
				declarationSibling(specifier, base),
				`${base}.d.ts`,
				`${base}.d.mts`,
				`${base}.d.cts`,
				join(base, 'index.d.ts'),
				join(base, 'index.d.mts'),
				join(base, 'index.d.cts'),
			];
	// Stay inside the package root and require an actual file.
	return candidates.find((c) => c !== undefined && isWithin(root, c) && fs.isFile(c));
}

/** For a relative `./x.js`-style import, the adjacent declaration path. */
function declarationSibling(specifier: string, base: string): string | undefined {
	const dts = toDeclarationPath(specifier);
	if (dts === undefined || dts === specifier) {
		return undefined;
	}
	return resolve(dirname(base), dts.slice(dts.lastIndexOf('/') + 1));
}
