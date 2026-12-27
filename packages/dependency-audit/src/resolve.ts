import { mapLimit } from './concurrency.ts';
import type { DeclaredDependency } from './manifest.ts';
import type { RegistryProvider, ResolvedDependency } from './types.ts';

/** Default cap on concurrent dependency materializations, to bound load on the shared registry cache. */
export const DEFAULT_MATERIALIZE_CONCURRENCY = 12;

/**
 * Materializes every declared dependency into `<workDir>/node_modules`, in parallel.
 * Both the type and runtime resolvers then run against this one shared tree, derived from the target's declared ranges — never the author's ambient `node_modules`.
 *
 * Every dep is awaited to completion before this returns or throws, even when one fails: a failure is captured and rethrown only after the rest settle.
 * That keeps progress honest (the count always reaches `total`) and avoids leaving a surviving download writing into `workDir` after the caller starts tearing it down.
 * `onProgress` (if given) fires with the running completion count after each dep settles, including failures.
 * `concurrency` caps in-flight materializations (default {@link DEFAULT_MATERIALIZE_CONCURRENCY}); lower it to ease the shared-cache load on a large batch.
 */
export async function materializeDeps(
	deps: DeclaredDependency[],
	provider: RegistryProvider,
	workDir: string,
	onProgress?: (done: number, total: number) => void,
	concurrency: number = DEFAULT_MATERIALIZE_CONCURRENCY,
): Promise<ResolvedDependency[]> {
	const total = deps.length;
	let done = 0;
	let failed = false;
	let firstError: unknown;
	const resolved = await mapLimit(deps, concurrency, async (dep) => {
		try {
			const version = await provider.materialize(dep.name, dep.range, workDir);
			return { name: dep.name, range: dep.range, version };
		} catch (error) {
			// Defer the throw so other in-flight deps still settle (no orphaned writes; honest count).
			if (!failed) {
				failed = true;
				firstError = error;
			}
			return { name: dep.name, range: dep.range, version: undefined };
		} finally {
			done++;
			onProgress?.(done, total);
		}
	});
	if (failed) {
		throw firstError;
	}
	return resolved;
}
