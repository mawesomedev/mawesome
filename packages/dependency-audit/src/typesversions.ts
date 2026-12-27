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

interface Version {
	readonly numbers: readonly [major: number, minor: number, patch: number];
	/** Dot-separated prerelease identifiers; empty for a release. */
	readonly prerelease: readonly string[];
}

/** Sorts before every other version with the same numbers. */
const LOWEST_PRERELEASE = ['0'];

// Only a full `major.minor.patch` may carry a `-prerelease` and `+build` suffix.
const COMPARATOR_RE =
	/^(>=|<=|[><=~^])?(0|[1-9]\d*|[x*])(?:\.(0|[1-9]\d*|[x*])(?:\.(0|[1-9]\d*|[x*])(?:-([a-z0-9.-]+))?(?:\+[a-z0-9.-]+)?)?)?$/i;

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
	const parts = match.slice(2, 5);
	const wildcard = parts.findIndex((part) => part === undefined || /[x*]/i.test(part));
	const given = (wildcard === -1 ? parts : parts.slice(0, wildcard)).map(Number);
	if (given.length === 0) {
		return operator !== '<' && operator !== '>';
	}
	const numbers: Version['numbers'] = [given[0] ?? 0, given[1] ?? 0, given[2] ?? 0];
	const floor: Version = { numbers, prerelease: match[5]?.split('.') ?? [] };
	const last = given.length - 1;

	if (operator === '~' || operator === '^') {
		const firstNonZero = given.findIndex((part) => part > 0);
		const fixed = operator === '~' ? Math.min(last, 1) : firstNonZero === -1 ? last : firstNonZero;
		return (
			compareVersions(version, floor) >= 0 &&
			compareVersions(version, { numbers: bump(numbers, fixed), prerelease: [] }) < 0
		);
	}

	// A partial version covers every version it prefixes, so `<=7.1` includes 7.1.2 and `>7.1` does not.
	const isPartial = wildcard !== -1;
	const isBelow = isPartial
		? compareVersions(version, { numbers, prerelease: LOWEST_PRERELEASE }) < 0
		: compareVersions(version, floor) < 0;
	const isAbove = isPartial
		? compareVersions(version, {
				numbers: bump(numbers, last),
				prerelease: LOWEST_PRERELEASE,
			}) >= 0
		: compareVersions(version, floor) > 0;
	switch (operator) {
		case '>=':
			return !isBelow;
		case '<':
			return isBelow;
		case '<=':
			return !isAbove;
		case '>':
			return isAbove;
		default:
			return !isBelow && !isAbove;
	}
}

/** The next version after incrementing the component at `index`, e.g. `7.1.2` at 1 gives `7.2.0`. */
function bump([major, minor, patch]: Version['numbers'], index: number): Version['numbers'] {
	if (index === 0) {
		return [major + 1, 0, 0];
	}
	return index === 1 ? [major, minor + 1, 0] : [major, minor, patch + 1];
}

function parseVersion(version: string): Version | undefined {
	const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([a-z0-9.-]+))?/i.exec(version.trim());
	if (match === null) {
		return undefined;
	}
	return {
		numbers: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
		prerelease: match[4]?.split('.') ?? [],
	};
}

/** Orders two versions by semver precedence. */
function compareVersions(a: Version, b: Version): number {
	return (
		a.numbers[0] - b.numbers[0] ||
		a.numbers[1] - b.numbers[1] ||
		a.numbers[2] - b.numbers[2] ||
		comparePrerelease(a.prerelease, b.prerelease)
	);
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
	if (a.length === 0 || b.length === 0) {
		// A release sorts after its own prereleases.
		return b.length - a.length;
	}
	for (const [index, left] of a.entries()) {
		const right = b[index];
		if (right === undefined) {
			return 1;
		}
		if (left !== right) {
			return compareIdentifiers(left, right);
		}
	}
	return a.length - b.length;
}

function isNumeric(identifier: string): boolean {
	return /^\d+$/.test(identifier);
}

/** Numeric identifiers compare as numbers and sort before the others, which compare as text. */
function compareIdentifiers(a: string, b: string): number {
	if (isNumeric(a) && isNumeric(b)) {
		return Number(a) - Number(b);
	}
	if (isNumeric(a) || isNumeric(b)) {
		return isNumeric(a) ? -1 : 1;
	}
	return a < b ? -1 : 1;
}
