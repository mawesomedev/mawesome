import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TypeScriptEngine } from '../src/engine.ts';
import { createNativeEngine } from '../src/engine-native.ts';
import { nodeFileSystem } from '../src/fs-node.ts';
import { createMemoryFileSystem } from '../src/fs.ts';
import { readManifest } from '../src/manifest.ts';
import { scanRuntimeSurface } from '../src/runtime-surface.ts';
import { scanTypeSurface } from '../src/surface.ts';

/** Writes a minimal typed package at `dir`. */
function addPackage(dir: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, 'package.json'),
		JSON.stringify({ name: basename(dir), types: './index.d.ts' }),
	);
	writeFileSync(join(dir, 'index.d.ts'), 'export {};\n');
}

let engine: TypeScriptEngine | undefined;
afterEach(() => {
	engine?.dispose?.();
	engine = undefined;
});

/* The in-memory filesystem is POSIX-only (see browser.test.ts). */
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
