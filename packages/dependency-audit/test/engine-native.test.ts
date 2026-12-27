import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { API, ModuleKind, ModuleResolutionKind } from 'typescript/sync';
import { afterEach, describe, expect, it } from 'vitest';
import type { TypeScriptEngine } from '../src/engine.ts';
import { createNativeEngine } from '../src/engine-native.ts';
import { nodeFileSystem } from '../src/fs-node.ts';
import { createMemoryFileSystem, type WritableFileSystem } from '../src/fs.ts';
import { readManifest } from '../src/manifest.ts';
import { scanRuntimeSurface } from '../src/runtime-surface.ts';
import { scanTypeSurface } from '../src/surface.ts';
import { activeTypesVersions } from '../src/typesversions.ts';

/** Writes a minimal typed package at `dir`. */
function addPackage(dir: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, 'package.json'),
		JSON.stringify({ name: basename(dir), types: './index.d.ts' }),
	);
	writeFileSync(join(dir, 'index.d.ts'), 'export {};\n');
}

/** An in-memory tree whose `/work` holds only the package `name`. */
function treeWith(name: string): WritableFileSystem {
	const fs = createMemoryFileSystem();
	const root = `/work/node_modules/${name}`;
	fs.writeFile(`${root}/package.json`, JSON.stringify({ name, types: './index.d.ts' }));
	fs.writeFile(`${root}/index.d.ts`, 'export {};\n');
	return fs;
}

let engine: TypeScriptEngine | undefined;
afterEach(() => {
	engine?.dispose?.();
	engine = undefined;
});

/* The in-memory filesystem is POSIX-only (see browser.test.ts). */
describe.skipIf(process.platform === 'win32')('TypeScript version ranges', () => {
	const RANGES = [
		'*',
		'7',
		'7.x',
		'7.1',
		'=7.1',
		'7.1.x',
		'<=7',
		'<=7.1',
		'<7',
		'<7.1',
		'<8',
		'>6',
		'>7',
		'>7.1',
		'>=7',
		'>=7.1',
		'>=7.1.99',
		'>=8',
		'~7',
		'~7.1',
		'~7.0',
		'^6',
		'^7',
		'^7.0',
		'^0.1',
		'^0.0.3',
		'6 - 7',
		'6.0 - 7.0',
		'>=5 <7',
		'>=5 <8',
		'<5 || >=7',
		'5 || 6',
		'>= 7',
		'>=7junk',
		'>=v7',
		'>=07',
		'7 || nope',
		'<5 ||',
		'nope',
		'>=7.0.0-0',
		'<8.0.0-0',
		'>7.1.2-0',
		'<7.1.2-0',
		'7.1.2-0',
		'<=7.1.2-beta.2',
		'^7.0.0-0',
		'~7.1.0-rc.1',
		'7.0.0-0 - 7.2.0-0',
		'>=7.0.0+abc',
		'7.1.2+abc',
		'>=7.0-0',
		'>=7.x.0-0',
		'>=7.0.0-',
	];

	it('match exactly when TypeScript itself matches them', async () => {
		const fs = createMemoryFileSystem();
		// `old.d.ts` never exists, so a package resolves only when its range matches.
		const manifests = RANGES.flatMap((range) => [
			{ exports: { '.': { [`types@${range}`]: './new.d.ts', types: './old.d.ts' } } },
			{ types: './old.d.ts', typesVersions: { [range]: { '*': ['new.d.ts'] } } },
		]);
		for (const [index, manifest] of manifests.entries()) {
			const root = `/work/node_modules/p${index}`;
			fs.writeFile(`${root}/package.json`, JSON.stringify({ name: `p${index}`, ...manifest }));
			fs.writeFile(`${root}/new.d.ts`, 'import "new";\n');
		}
		const native = await createNativeEngine(fs, '/work');
		engine = native;
		const resolver = native.createTypeResolver([]);
		const typescript = manifests.map((_, index) => resolver.resolvesToDeclaration(`p${index}`));
		const ours = manifests.map((manifest, index) => {
			if (!('exports' in manifest)) {
				return activeTypesVersions(manifest.typesVersions, native.version) !== undefined;
			}
			const root = `/work/node_modules/p${index}`;
			return scanTypeSurface(native, fs, root, readManifest(fs, root)).externals.length > 0;
		});
		const label = (matches: boolean[]) =>
			matches.map((match, index) => `${JSON.stringify(manifests[index])}: ${match}`);
		expect(label(ours)).toEqual(label(typescript));
		expect(new Set(ours)).toEqual(new Set([true, false]));
	});

	it('does not call types unbuilt when they only target another TypeScript version', async () => {
		const fs = createMemoryFileSystem();
		const exports = { '.': { 'types@<7': './old.d.ts', default: './index.js' } };
		fs.writeFile('/pkg/package.json', JSON.stringify({ name: 'p', exports }));
		fs.writeFile('/pkg/old.d.ts', 'export {};\n');
		engine = await createNativeEngine(fs, '/work');
		const { coverage } = scanTypeSurface(engine, fs, '/pkg', readManifest(fs, '/pkg'));
		expect(coverage).toBe('unreachable');
	});

	it('prefers whichever matching types condition the manifest lists first', async () => {
		const fs = createMemoryFileSystem();
		fs.writeFile('/pkg/new.d.ts', 'import "new";\n');
		fs.writeFile('/pkg/old.d.ts', 'import "old";\n');
		engine = await createNativeEngine(fs, '/work');
		const scan = (conditions: Record<string, string>): string[] => {
			fs.writeFile(
				'/pkg/package.json',
				JSON.stringify({ name: 'p', exports: { '.': conditions } }),
			);
			return scanTypeSurface(engine!, fs, '/pkg', readManifest(fs, '/pkg')).externals.map(
				(external) => external.specifier,
			);
		};
		expect(scan({ 'types@>=7': './new.d.ts', types: './old.d.ts' })).toEqual(['new']);
		expect(scan({ 'types@<7': './new.d.ts', types: './old.d.ts' })).toEqual(['old']);
		expect(scan({ types: './old.d.ts', 'types@>=7': './new.d.ts' })).toEqual(['old']);
	});
});

describe('exports conditions', () => {
	const index = './index.js';
	const other = './other.d.ts';
	const CASES: unknown[] = [
		{ types: other, default: index },
		{ default: index, types: other },
		{ default: index, 'types@>=7': other },
		{ require: index, types: other },
		{ import: index, 'types@>=7': other, types: './new.d.ts' },
		{ 'types@<7': other, default: index },
		// A target without a declaration file does not stop the search.
		{ default: './untyped.js', types: other },
		{ types: './missing.d.ts', default: index },
		// An explicit `null` does.
		{ types: null, default: index },
		{ default: { types: null }, types: other },
		[{ types: null }, index],
		{ default: { types: './missing.d.ts' }, types: other },
		{ node: { default: index, types: other } },
		[{ types: './missing.d.ts' }, { default: index, types: other }],
		{ default: './untyped.js' },
		{ import: './index.jsx', default: './new.js' },
		// Invalid targets are skipped, even when the file exists.
		{ types: '../outside.d.ts', default: index },
		{ types: './sub/../other.d.ts', default: index },
		{ types: 'other.d.ts', default: index },
	];

	const FILES = ['index.js', 'untyped.js', 'index.d.ts', 'other.d.ts', 'new.d.ts'];
	const WILDCARD_FILES = [
		'dist/a.js',
		'dist/b.js',
		'dist/a.d.ts',
		'types/b.d.ts',
		'types/x/a.d.ts',
		'same/a/a.d.ts',
		'same/a/b.d.ts',
	];
	const WILDCARDS: unknown[] = [
		// `a` and `b` each have a declaration file behind only one of the conditions.
		{ './*': { default: './dist/*.js', types: './types/*.d.ts' } },
		{ './*': { types: './types/*.d.ts', default: './dist/*.js' } },
		// A more specific key takes a subpath away from the pattern.
		{ './*': './dist/*.js', './a': null },
		{ './*': './types/*.d.ts', './x/*': null },
		{ './*': './types/*.d.ts', './x/*': './dist/*.js' },
		// A target without `*` serves every subpath that nothing else does.
		{ './*': './types/b.d.ts' },
		{ './*': './types/b.d.ts', './_*': null },
		{ './*': { types: './types/x/*.d.ts', default: './types/b.d.ts' } },
		{ './*': './same/*/*.d.ts' },
	];

	it('select the declaration file TypeScript itself selects', async () => {
		await expectSameSelection(
			CASES.map((conditions) => ({ '.': conditions })),
			FILES,
			[''],
		);
	});

	it('select separately for every subpath a wildcard covers', async () => {
		await expectSameSelection(WILDCARDS, WILDCARD_FILES, ['/a', '/b', '/x/a', '/x/b']);
	});

	it('stop at TypeScript source without scanning it', async () => {
		const sourceFirst = [
			{ '.': { default: index, types: other } },
			{ '.': { types: './index.ts', default: './untyped.js' } },
		];
		await expectSameSelection(sourceFirst, ['index.js', 'index.ts', 'other.d.ts'], ['']);
	});

	it.skipIf(process.platform === 'win32')(
		'follow a `#` alias into files that `exports` hides',
		async () => {
			const fs = createMemoryFileSystem();
			const manifest = {
				name: 'p',
				exports: { '.': './index.js', './types/*': './types/*', './types/internal/*': null },
				imports: {
					'#types/*': './types/*.d.ts',
					// TypeScript itself crashes on a cycle, so this only checks that the scan ends.
					'#one': ['#one', { types: './one.d.ts' }],
					'#dep': 'dep',
				},
			};
			fs.writeFile('/pkg/package.json', JSON.stringify(manifest));
			fs.writeFile(
				'/pkg/index.d.ts',
				'import "#types/internal/a"; import "#one"; import "#dep";\n',
			);
			fs.writeFile('/pkg/types/internal/a.d.ts', 'import "ghost";\n');
			fs.writeFile('/pkg/types/internal/unused.d.ts', 'import "unused";\n');
			fs.writeFile('/pkg/one.d.ts', 'import "one-dep";\n');
			engine = await createNativeEngine(fs, '/work');
			const scan = scanTypeSurface(engine, fs, '/pkg', readManifest(fs, '/pkg'));
			expect(scan.externals.map(({ specifier }) => specifier)).toEqual([
				'#dep',
				'ghost',
				'one-dep',
			]);
		},
	);

	it('resolve `#` aliases as TypeScript does', async () => {
		const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'imports-aliases-')));
		const api = new API({ cwd: dir });
		const imports = {
			'#chain': '#direct',
			'#direct': './internal/a.js',
			'#untyped': { node: './untyped.js', default: './internal/a.js' },
			'#mode': { import: './internal/a.js', require: './internal/b.js' },
			'#dir/*': './internal/*.d.ts',
			'#hidden': null,
		};
		const files = {
			'package.json': { name: 'p', exports: { './entry': './entry.d.ts' }, imports },
			'nested/package.json': { imports: { '#direct': './own.d.ts' } },
		};
		try {
			engine = await createNativeEngine(nodeFileSystem, dir);
			const resolver = api.createModuleResolver({
				moduleResolution: ModuleResolutionKind.NodeNext,
				module: ModuleKind.NodeNext,
			});
			mkdirSync(join(dir, 'internal'));
			mkdirSync(join(dir, 'nested'));
			for (const [file, manifest] of Object.entries(files)) {
				writeFileSync(join(dir, file), JSON.stringify(manifest));
			}
			for (const file of ['untyped.js', 'internal/a.d.ts', 'internal/b.d.ts', 'nested/own.d.ts']) {
				writeFileSync(join(dir, file), 'export {};\n');
			}
			const uses = [...Object.keys(imports), '#dir/a', '#dir/none'].flatMap((alias) =>
				(['import', 'require'] as const).map((mode) => ({ alias, mode, from: '' })),
			);
			for (const { alias, mode, from } of [
				...uses,
				{ alias: '#direct', mode: 'import', from: 'nested' },
			]) {
				const entry = join(from, 'entry.d.ts');
				const target = from === '' ? './entry.d.ts' : `./${from}/entry.d.ts`;
				const manifest = { ...files['package.json'], exports: { './entry': target } };
				writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
				writeFileSync(
					join(dir, entry),
					`import type {} from '${alias}' with { 'resolution-mode': '${mode}' };\n`,
				);
				const { resolvedModule } = resolver.resolveModuleName(
					alias,
					join(dir, from),
					mode === 'require' ? ModuleKind.CommonJS : ModuleKind.ESNext,
				);
				const file = resolvedModule?.resolvedFileName ?? '';
				const scan = scanTypeSurface(
					engine,
					nodeFileSystem,
					dir,
					readManifest(nodeFileSystem, dir),
				);
				expect(scan.files, `${alias} (${mode}) in ${entry}`).toEqual([
					entry,
					...(file.endsWith('.d.ts') ? [relative(dir, file)] : []),
				]);
			}
		} finally {
			api.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	/** Compares the scanned files with what TypeScript resolves for `subpaths` of each `exports` map. */
	async function expectSameSelection(
		exportsMaps: readonly unknown[],
		files: readonly string[],
		subpaths: readonly string[],
	): Promise<void> {
		// The native form also expands Windows short names (`RUNNER~1`), as TypeScript does.
		const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'exports-conditions-')));
		const api = new API({ cwd: dir });
		try {
			engine = await createNativeEngine(nodeFileSystem, dir);
			const resolver = api.createModuleResolver({
				moduleResolution: ModuleResolutionKind.NodeNext,
				module: ModuleKind.NodeNext,
			});
			for (const [number, exports] of exportsMaps.entries()) {
				const name = `p${number}`;
				const root = join(dir, 'node_modules', name);
				for (const file of files) {
					mkdirSync(dirname(join(root, file)), { recursive: true });
					writeFileSync(join(root, file), 'export {};\n');
				}
				writeFileSync(join(root, '..', 'outside.d.ts'), 'export {};\n');
				writeFileSync(join(root, 'package.json'), JSON.stringify({ name, exports }));
				const expected = subpaths
					.map((subpath) => resolver.resolveModuleName(name + subpath, dir, ModuleKind.ESNext))
					.map(({ resolvedModule }) => resolvedModule?.resolvedFileName ?? '')
					.filter((file) => file.endsWith('.d.ts'))
					.map((file) => relative(root, file));
				const manifest = readManifest(nodeFileSystem, root);
				const scan = scanTypeSurface(engine, nodeFileSystem, root, manifest);
				expect(scan.files.toSorted(), JSON.stringify(exports)).toEqual(
					[...new Set(expected)].toSorted(),
				);
			}
		} finally {
			api.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe.skipIf(process.platform === 'win32')('createNativeEngine over an in-memory tree', () => {
	it('does not treat JSDoc imports in JS files as runtime imports', async () => {
		const fs = createMemoryFileSystem();
		fs.writeFile('/pkg/package.json', JSON.stringify({ name: 'p', main: './index.js' }));
		fs.writeFile(
			'/pkg/index.js',
			[
				'/** @import { A } from "jsdoc-tag" */',
				'/** @type {import("jsdoc-type").B} */',
				'const real = require("real");',
				'module.exports = real;',
			].join('\n'),
		);
		engine = await createNativeEngine(fs, '/work');
		const scan = scanRuntimeSurface(engine, fs, '/pkg', readManifest(fs, '/pkg'));
		// `real` is only collected in CJS, so this also proves the tag does not mark the file as ESM.
		expect(scan.externals.map((external) => external.specifier)).toEqual(['real']);
	});

	it('reads `resolution-mode` from every import form', async () => {
		const fs = createMemoryFileSystem();
		fs.writeFile('/pkg/package.json', JSON.stringify({ name: 'p', types: './index.d.ts' }));
		fs.writeFile(
			'/pkg/index.d.ts',
			[
				'/// <reference types="directive" resolution-mode="require" />',
				'/// <reference types="plain-directive" />',
				'import type { A } from "declaration" with { "resolution-mode": "require" };',
				'export type { B } from "re-export" with { "resolution-mode": "import" };',
				'export type C = import("inline", { with: { "resolution-mode": "require" } }).C;',
				'export type D = A;',
			].join('\n'),
		);
		engine = await createNativeEngine(fs, '/work');
		const scan = scanTypeSurface(engine, fs, '/pkg', readManifest(fs, '/pkg'));
		expect(
			Object.fromEntries(scan.externals.map((e) => [e.specifier, e.resolutionMode])),
		).toStrictEqual({
			directive: 'require',
			'plain-directive': undefined,
			declaration: 'require',
			're-export': 'import',
			inline: 'require',
		});
	});
});

describe.skipIf(process.platform === 'win32')('createNativeEngine sharing one compiler', () => {
	it('keeps overlapping audits of the same path apart', async () => {
		const engines = await Promise.all(
			['a', 'b'].map((name) => createNativeEngine(treeWith(name), '/work')),
		);
		try {
			const [a, b] = engines.map((each) => each.createTypeResolver([]));
			// Interleaved, so a lookup cached for one tree would leak into the other.
			expect(['a', 'b'].map((name) => a?.resolvesToDeclaration(name))).toEqual([true, false]);
			expect(['a', 'b'].map((name) => b?.resolvesToDeclaration(name))).toEqual([false, true]);
			expect(a?.resolvesTypeReference('a')).toBe(true);
			expect(b?.resolvesTypeReference('a')).toBe(false);
		} finally {
			for (const each of engines) {
				each.dispose?.();
			}
		}
	});

	it('finds an `@types` package whose `exports` hide its declarations', async () => {
		const fs = createMemoryFileSystem();
		const root = '/work/node_modules/@types/foo';
		fs.writeFile(
			`${root}/package.json`,
			JSON.stringify({
				name: '@types/foo',
				types: './index.d.ts',
				exports: { './other': './x.js' },
			}),
		);
		fs.writeFile(`${root}/index.d.ts`, 'export {};\n');
		engine = await createNativeEngine(fs, '/work');
		const resolver = engine.createTypeResolver([]);
		expect(resolver.resolvesTypeReference('foo')).toBe(true);
		// An import does respect `exports`.
		expect(resolver.resolvesToDeclaration('foo')).toBe(false);
	});

	it('supports a filesystem that runs its own lookup', async () => {
		const inner = await createNativeEngine(treeWith('b'), '/work');
		const innerResolver = inner.createTypeResolver([]);
		const tree = treeWith('a');
		const nesting: WritableFileSystem = {
			...tree,
			isFile(path) {
				innerResolver.resolvesToDeclaration('b');
				return tree.isFile(path);
			},
		};
		try {
			engine = await createNativeEngine(nesting, '/work');
			expect(engine.createTypeResolver([]).resolvesToDeclaration('a')).toBe(true);
		} finally {
			inner.dispose?.();
		}
	});

	it('reports a filesystem error to its own audit only', async () => {
		const broken: WritableFileSystem = {
			...treeWith('a'),
			isFile() {
				throw new Error('disk failure');
			},
		};
		const [failing, healthy] = await Promise.all([
			createNativeEngine(broken, '/work'),
			createNativeEngine(treeWith('a'), '/work'),
		]);
		try {
			const resolver = failing.createTypeResolver([]);
			expect(() => resolver.resolvesToDeclaration('a')).toThrow('disk failure');
			expect(healthy.createTypeResolver([]).resolvesToDeclaration('a')).toBe(true);
		} finally {
			failing.dispose?.();
			healthy.dispose?.();
		}
	});
});

describe('createNativeEngine over the real filesystem', () => {
	it("never resolves the current process's own @types packages", async () => {
		// This package installs @types/node, and vitest runs from its directory.
		const workDir = mkdtempSync(join(tmpdir(), 'da-engine-'));
		try {
			engine = await createNativeEngine(nodeFileSystem, workDir);
			const resolver = engine.createTypeResolver([]);
			expect(resolver.resolvesTypeReference('node')).toBe(false);
			expect(resolver.resolvesToDeclaration('node')).toBe(false);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	it('resolves only what is materialized in `workDir`, following symlinks out of it', async () => {
		const base = mkdtempSync(join(tmpdir(), 'da-engine-'));
		try {
			const workDir = join(base, 'nested', 'work');
			addPackage(join(base, 'node_modules', 'ambient'));
			// Ambient packages that TypeScript would pick before the materialized `installed`.
			addPackage(join(base, 'node_modules', '@types', 'installed'));
			writeFileSync(
				join(base, 'package.json'),
				JSON.stringify({ name: 'installed', exports: { '.': { types: './none.d.ts' } } }),
			);
			addPackage(join(base, 'sibling'));
			addPackage(join(workDir, 'node_modules', 'installed'));
			symlinkSync(join(base, 'sibling'), join(workDir, 'node_modules', 'linked'), 'junction');

			// A relative `workDir` must behave the same, but Windows has none across drives.
			const spellings = process.platform === 'win32' ? [workDir] : [workDir, relative('', workDir)];
			for (const spelling of spellings) {
				engine?.dispose?.();
				// oxlint-disable-next-line no-await-in-loop -- one engine at a time, so `afterEach` can clean up
				engine = await createNativeEngine(nodeFileSystem, spelling);
				const resolver = engine.createTypeResolver([]);
				for (const resolves of [resolver.resolvesToDeclaration, resolver.resolvesTypeReference]) {
					expect(resolves('installed')).toBe(true);
					expect(resolves('linked')).toBe(true);
					expect(resolves('ambient')).toBe(false);
				}
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});
