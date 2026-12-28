import { mkdirSync } from 'node:fs';
import { pipeline, Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { type EntryData, extract as tarExtract, Parser } from 'tar';
import type { ExtractLimits } from './types.ts';

/**
 * Default extraction caps. Registry tarballs are already size-bounded by npm; these guard
 * against a hostile `.tgz`/URL whose small compressed payload expands without limit.
 */
export const DEFAULT_EXTRACT_LIMITS: ExtractLimits = {
	maxBytes: 512 * 1024 * 1024,
	maxEntries: 100_000,
};

/** Raised when a tarball exceeds the extraction caps (a possible decompression bomb). */
export class ExtractLimitError extends Error {
	constructor(limits: ExtractLimits) {
		super(
			`Tarball exceeds extraction limit (max ${limits.maxBytes} bytes / ` +
				`${limits.maxEntries} entries) — possible decompression bomb.`,
		);
		this.name = 'ExtractLimitError';
	}
}

/** Raised when other tar readers could unpack a tarball differently, so an audit can't be trusted. */
export class AmbiguousTarballError extends Error {
	constructor() {
		super('Tarball has data after the end of its archive, which npm could still install.');
		this.name = 'AmbiguousTarballError';
	}
}

/** Returns a counter that throws once the entries it has seen exceed the caps. */
function entryLimiter(limits: ExtractLimits): (entry: EntryData) => void {
	let entries = 0;
	let bytes = 0;
	return (entry) => {
		entries += 1;
		// Counted from the header, so a bomb's body is never read.
		bytes += entry.size;
		if (entries > limits.maxEntries || bytes > limits.maxBytes) {
			throw new ExtractLimitError(limits);
		}
	};
}

const isLink = (entry: EntryData): boolean => entry.type.endsWith('Link');

/**
 * Reads the whole tarball without writing anything, so a corrupt gzip trailer or data hidden
 * behind the end of the archive is found: `extract` stops at the first null block.
 */
async function checkTarball(tarball: Uint8Array, limits: ExtractLimits): Promise<void> {
	const count = entryLimiter(limits);
	const parser = new Parser({ strict: true });
	const drain = (): void => {
		for (let event = parser.next(); event !== undefined; event = parser.next()) {
			if (event.type === 'entry' && !event.entry.ignore && !isLink(event.entry)) {
				count(event.entry);
			}
		}
	};
	const isGzip = tarball[0] === 0x1f && tarball[1] === 0x8b;
	const source = Readable.from([tarball]);
	const chunks: AsyncIterable<Uint8Array> = isGzip
		? pipeline(source, createGunzip(), () => undefined)
		: source;
	let read = 0;
	let dataEnd = 0;
	for await (const chunk of chunks) {
		const last = chunk.findLastIndex((byte) => byte !== 0);
		if (last !== -1) {
			dataEnd = read + last + 1;
		}
		read += chunk.length;
		if (read > limits.maxBytes) {
			throw new ExtractLimitError(limits);
		}
		parser.push(chunk);
		drain();
	}
	parser.end();
	drain();
	if (dataEnd > parser.position) {
		throw new AmbiguousTarballError();
	}
}

/**
 * Extracts an npm tarball buffer into `dest`. Symlink/hardlink entries are skipped (they
 * can't escape, matching pacote's own extraction) and node-tar blocks path traversal by
 * default. A tarball that exceeds the caps, is corrupt, or has data after its end throws.
 * The leading `package/` directory is stripped.
 */
export async function extractTarball(
	tarball: Uint8Array,
	dest: string,
	limits: ExtractLimits = DEFAULT_EXTRACT_LIMITS,
): Promise<void> {
	await checkTarball(tarball, limits);

	const count = entryLimiter(limits);
	// tar creates entry subdirectories but not the cwd itself; ensure it exists.
	mkdirSync(dest, { recursive: true });
	await tarExtract({
		input: tarball,
		cwd: dest,
		strip: 1,
		filter: (_path, entry) => {
			if (isLink(entry)) {
				return false;
			}
			count(entry);
			return true;
		},
	});
}
