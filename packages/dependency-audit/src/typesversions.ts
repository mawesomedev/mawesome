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

/** A possibly incomplete version: `7`, `7.x`, `7.1` or `7.1.2-beta+build`. */
interface PartialVersion extends Version {
	/** How many leading numbers were given before a missing or wildcard one. */
	readonly given: number;
}

// Only a full `major.minor.patch` may carry a `-prerelease` and `+build` suffix.
const PARTIAL_RE =
	/^(0|[1-9]\d*|[x*])(?:\.(0|[1-9]\d*|[x*])(?:\.(0|[1-9]\d*|[x*])(?:-([a-z0-9.-]+))?(?:\+[a-z0-9.-]+)?)?)?$/i;

type VersionTest = (version: Version) => boolean;

/** `true` if a TypeScript `version` satisfies a range used by `typesVersions` keys and `types@…` conditions. */
export function satisfiesTypesVersion(version: string, range: string): boolean {
	const parsed = parseVersion(version);
	if (parsed === undefined) {
		return false;
	}
	const alternatives = range
		.split('||')
		.map((alternative) => alternative.trim())
		.filter((alternative) => alternative !== '')
		.map(parseAlternative);
	// One malformed comparator invalidates the whole range, even next to an alternative that matches.
	if (alternatives.includes(undefined)) {
		return false;
	}
	return alternatives.length === 0 || alternatives.some((matches) => matches?.(parsed));
}

/** Parses `6 - 7` or space-separated comparators; `undefined` when malformed. */
function parseAlternative(text: string): VersionTest | undefined {
	const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
	const tests =
		hyphen === null
			? text.split(/\s+/).map(parseComparator)
			: [parseHyphen(hyphen[1] ?? '', hyphen[2] ?? '')];
	return tests.includes(undefined)
		? undefined
		: (version) => tests.every((matches) => matches?.(version));
}

/** Unlike `>=7 <=8`, the bounds of `7 - 8` are releases: it excludes 7.0.0-beta and includes 9.0.0-beta. */
function parseHyphen(left: string, right: string): VersionTest | undefined {
	const from = parsePartial(left);
	const to = parsePartial(right);
	if (from === undefined || to === undefined) {
		return undefined;
	}
	return (version) =>
		compareVersions(version, from) >= 0 &&
		(to.given === 0 ||
			(to.given === 3
				? compareVersions(version, to) <= 0
				: compareVersions(version, bump(to, to.given - 1)) < 0));
}

function parseComparator(text: string): VersionTest | undefined {
	const operator = /^(?:>=|<=|[><=~^])?/.exec(text)?.[0] ?? '';
	const operand = parsePartial(text.slice(operator.length));
	if (operand === undefined) {
		return undefined;
	}
	const { given, numbers } = operand;
	if (given === 0) {
		return () => operator !== '<' && operator !== '>';
	}
	if (operator === '~' || operator === '^') {
		const firstNonZero = numbers.slice(0, given).findIndex((part) => part > 0);
		const last = given - 1;
		const fixed = operator === '~' ? Math.min(last, 1) : firstNonZero === -1 ? last : firstNonZero;
		return (version) =>
			compareVersions(version, operand) >= 0 && compareVersions(version, bump(operand, fixed)) < 0;
	}

	// A partial version covers every version it prefixes, so `<=7.1` includes 7.1.2 and `>7.1` does not.
	const isPartial = given < 3;
	const lowest = isPartial ? { numbers, prerelease: LOWEST_PRERELEASE } : operand;
	const next = { ...bump(operand, given - 1), prerelease: LOWEST_PRERELEASE };
	const isBelow: VersionTest = (version) => compareVersions(version, lowest) < 0;
	const isAbove: VersionTest = (version) =>
		isPartial ? compareVersions(version, next) >= 0 : compareVersions(version, operand) > 0;
	switch (operator) {
		case '>=':
			return (version) => !isBelow(version);
		case '<':
			return isBelow;
		case '<=':
			return (version) => !isAbove(version);
		case '>':
			return isAbove;
		default:
			return (version) => !isBelow(version) && !isAbove(version);
	}
}

function parsePartial(text: string): PartialVersion | undefined {
	const match = PARTIAL_RE.exec(text);
	if (match === null) {
		return undefined;
	}
	const parts = match.slice(1, 4);
	const wildcard = parts.findIndex((part) => part === undefined || /[x*]/i.test(part));
	const given = wildcard === -1 ? parts.length : wildcard;
	const numberAt = (index: number): number => (index < given ? Number(parts[index]) : 0);
	return {
		given,
		numbers: [numberAt(0), numberAt(1), numberAt(2)],
		prerelease: match[4]?.split('.') ?? [],
	};
}

/** The next release after incrementing the number at `index`, e.g. `7.1.2` at 1 gives `7.2.0`. */
function bump({ numbers: [major, minor, patch] }: Version, index: number): Version {
	const numbers: Version['numbers'] =
		index === 0
			? [major + 1, 0, 0]
			: index === 1
				? [major, minor + 1, 0]
				: [major, minor, patch + 1];
	return { numbers, prerelease: [] };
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
