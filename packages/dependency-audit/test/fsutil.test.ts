import { describe, expect, it } from 'vitest';
import { createMemoryFileSystem } from '../src/fs.ts';
import { expandPatternTarget, isWithin } from '../src/fsutil.ts';

describe('expandPatternTarget', () => {
	const fs = createMemoryFileSystem();
	for (const path of [
		'/pkg/dist/a.js',
		'/pkg/dist/b.js',
		'/pkg/dist/sub/c.js',
		'/pkg/dist/d.d.ts',
		'/pkg/other.js',
	]) {
		fs.writeFile(path, '');
	}

	it('expands a single-star target against matching files (`*` spans `/`)', () => {
		expect(expandPatternTarget(fs, '/pkg', './dist/*.js').toSorted()).toEqual([
			'./dist/a.js',
			'./dist/b.js',
			'./dist/sub/c.js',
		]);
	});

	it('respects prefix and suffix, excluding non-matching files', () => {
		expect(expandPatternTarget(fs, '/pkg', './dist/*.d.ts')).toEqual(['./dist/d.d.ts']);
	});

	it('returns the target unchanged when it has no star', () => {
		expect(expandPatternTarget(fs, '/pkg', './dist/a.js')).toEqual(['./dist/a.js']);
	});

	it('gives every `*` in a target the same text', () => {
		fs.writeFile('/pkg/same/a/a.js', '');
		fs.writeFile('/pkg/same/a/b.js', '');
		expect(expandPatternTarget(fs, '/pkg', './same/*/*.js')).toEqual(['./same/a/a.js']);
	});
});

describe('isWithin', () => {
	it('rejects the root itself and parent escapes, but not names that start with two dots', () => {
		expect(isWithin('/root', '/root/file.js')).toBe(true);
		expect(isWithin('/root', '/root/..types.d.ts')).toBe(true);
		expect(isWithin('/root', '/root')).toBe(false);
		expect(isWithin('/root', '/')).toBe(false);
		expect(isWithin('/root', '/root/../sibling/file.js')).toBe(false);
		expect(isWithin('/root', '/root-sibling/file.js')).toBe(false);
	});
});
