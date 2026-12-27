import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { FileSystem } from './fs.ts';

/** `true` if `target` is strictly inside `root` (guards against `../` escapes). */
export function isWithin(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target));
	return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Builds a predicate gating file discovery to a package's publish set (package-relative POSIX
 * paths, as `npm-packlist` emits). An absent `includeFiles` admits everything — today's behavior
 * for a tarball/spec target (already the publish set) or when the set can't be computed.
 */
export function publishedPredicate(
	root: string,
	includeFiles: ReadonlySet<string> | undefined,
): (abs: string) => boolean {
	if (includeFiles === undefined) {
		return () => true;
	}
	return (abs) => includeFiles.has(toPosix(relative(root, abs)));
}

/** Normalizes an OS-relative path to the POSIX form (`/` separators). */
function toPosix(path: string): string {
	return sep === '/' ? path : path.split(sep).join('/');
}

/**
 * Lists what `*` stands for in each package file matching a one-`*` target (e.g. `./dist/*.js`).
 * `*` matches any run of characters including `/` (Node semantics).
 */
export function patternMatches(fs: FileSystem, root: string, target: string): string[] {
	const star = target.indexOf('*');
	// Node allows exactly one `*` in a pattern target, so a malformed one matches nothing.
	if (star === -1 || target.indexOf('*', star + 1) !== -1) {
		return [];
	}
	const prefix = target.slice(0, star).replace(/^\.\//, '');
	const suffix = target.slice(star + 1);
	const out: string[] = [];
	for (const rel of fs.readdirRecursive(root)) {
		const posix = rel.split(sep).join('/');
		if (
			!posix.split('/').includes('node_modules') &&
			posix.length > prefix.length + suffix.length &&
			posix.startsWith(prefix) &&
			posix.endsWith(suffix)
		) {
			out.push(posix.slice(prefix.length, posix.length - suffix.length));
		}
	}
	return out;
}

/**
 * Expands a subpath-pattern target into the concrete `./`-prefixed file targets that match it.
 * A target without `*` is returned unchanged.
 */
export function expandPatternTarget(fs: FileSystem, root: string, target: string): string[] {
	if (!target.includes('*')) {
		return [target];
	}
	return patternMatches(fs, root, target).map(
		(match) => `./${target.replace(/^\.\//, '').replace('*', () => match)}`,
	);
}
