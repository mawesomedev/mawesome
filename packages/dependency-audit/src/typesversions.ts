/**
 * Minimal `typesVersions` support for the target's own type-entry discovery (current TS
 * version only — the multi-consumer-version matrix is deferred). Resolution of a *dependency's*
 * typesVersions is handled by TypeScript's own resolver; this only models how the package
 * being audited redirects where its declarations live.
 */

/** The active `typesVersions` mapping for a TS version. */
export interface ActiveTypesVersions {
	/** `true` when the mapping has a `"*"` catch-all key — it then governs the whole surface. */
	catchAll: boolean;
	/** Target patterns the mapping points at (e.g. `dist/*`), relative to the package root. */
	targets: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Returns the first `typesVersions` mapping whose version range matches `tsVersion`
 * (TypeScript picks the first match), or `undefined` if none applies.
 */
export function activeTypesVersions(
	typesVersions: unknown,
	tsVersion: string,
): ActiveTypesVersions | undefined {
	if (!isRecord(typesVersions)) {
		return undefined;
	}
	for (const [range, mapping] of Object.entries(typesVersions)) {
		if (!satisfiesTypesVersion(tsVersion, range)) {
			continue;
		}
		// First-match wins (TS semantics): a matching range with a malformed mapping yields
		// no usable typesVersions, rather than letting a later range take over.
		if (!isRecord(mapping)) {
			return undefined;
		}
		const targets: string[] = [];
		let catchAll = false;
		for (const [key, value] of Object.entries(mapping)) {
			if (key === '*') {
				catchAll = true;
			}
			if (Array.isArray(value)) {
				for (const target of value) {
					if (typeof target === 'string') {
						targets.push(target);
					}
				}
			}
		}
		return { catchAll, targets };
	}
	return undefined;
}

type Version = readonly [major: number, minor: number, patch: number];

const COMPARATOR_RE =
	/^(>=|<=|[><=~^])?(0|[1-9]\d*|[xX*])(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?$/;

/** `true` if a TypeScript `version` satisfies a range used by `typesVersions` keys and `types@…` conditions. */
export function satisfiesTypesVersion(version: string, range: string): boolean {
	const parsed = parseVersion(version);
	if (parsed === undefined) {
		return false;
	}
	const alternatives = range
		.split('||')
		.map((alternative) =>
			alternative
				.trim()
				.replace(/^(\S+)\s+-\s+(\S+)$/, '>=$1 <=$2')
				.split(/\s+/)
				.filter(Boolean),
		)
		.filter((comparators) => comparators.length > 0);
	// One malformed comparator invalidates the whole range, even next to an alternative that matches.
	if (!alternatives.flat().every((comparator) => COMPARATOR_RE.test(comparator))) {
		return false;
	}
	return (
		alternatives.length === 0 ||
		alternatives.some((comparators) =>
			comparators.every((comparator) => satisfiesComparator(parsed, comparator)),
		)
	);
}

function satisfiesComparator(version: Version, comparator: string): boolean {
	const match = COMPARATOR_RE.exec(comparator);
	if (match === null) {
		return false;
	}
	const operator = match[1] ?? '=';
	// The numbers before the first missing or wildcard component: `7.x` and `7` both give `[7]`.
	const parts = match.slice(2);
	const wildcard = parts.findIndex((part) => part === undefined || /[xX*]/.test(part));
	const given = (wildcard === -1 ? parts : parts.slice(0, wildcard)).map(Number);
	if (given.length === 0) {
		return operator !== '<' && operator !== '>';
	}
	const floor: Version = [given[0] ?? 0, given[1] ?? 0, given[2] ?? 0];
	const atLeastFloor = compareVersions(version, floor) >= 0;
	// A partial version covers every version it prefixes, so `<=7.1` includes 7.1.2 and `>7.1` does not.
	const isBelowNext = (index: number): boolean => compareVersions(version, bump(floor, index)) < 0;
	const last = given.length - 1;
	switch (operator) {
		case '>=':
			return atLeastFloor;
		case '<':
			return !atLeastFloor;
		case '<=':
			return isBelowNext(last);
		case '>':
			return !isBelowNext(last);
		case '~':
			return atLeastFloor && isBelowNext(Math.min(last, 1));
		case '^': {
			const firstNonZero = given.findIndex((part) => part > 0);
			return atLeastFloor && isBelowNext(firstNonZero === -1 ? last : firstNonZero);
		}
		default:
			return atLeastFloor && isBelowNext(last);
	}
}

/** The next version after incrementing the component at `index`, e.g. `7.1.2` at 1 gives `7.2.0`. */
function bump([major, minor, patch]: Version, index: number): Version {
	if (index === 0) {
		return [major + 1, 0, 0];
	}
	return index === 1 ? [major, minor + 1, 0] : [major, minor, patch + 1];
}

function parseVersion(version: string): Version | undefined {
	const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version.trim());
	if (match === null) {
		return undefined;
	}
	return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareVersions(a: Version, b: Version): number {
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
