import { resolve } from 'node:path';
import type { FileSystemCallbacks } from 'typescript/fs';
import type { API } from 'typescript/sync';
import type { FileSystem } from './fs.ts';
import { isWithin } from './fsutil.ts';

/** How long an unused compiler process is kept for the next audit. */
const IDLE_MS = 1000;

interface Compiler {
	readonly api: API;
	users: number;
	idleTimer: NodeJS.Timeout | undefined;
}

/** The files a request may read: everything under `root`, through `fs`. */
interface Scope {
	readonly fs: FileSystem;
	readonly root: string;
	/** The first error `fs` threw during the request. */
	failure?: { readonly error: unknown };
}

/** One audit's handle on the shared compiler process. */
export interface CompilerSession {
	/** Runs a synchronous compiler request that can only read this session's files. */
	request<T>(send: (api: API) => T): T;
	/** Registers a request that frees a compiler-side resource when the session ends. */
	onDispose(release: () => void): void;
	dispose(): void;
}

/* Starting a process per audit dominates a batch of small packages, most of all on Windows. */
let shared: Compiler | undefined;

// Requests are synchronous, so overlapping audits never see each other's scope.
let scope: Scope | undefined;

/** Opens a session on the shared compiler process, starting it if needed. */
export async function openCompilerSession(fs: FileSystem, root: string): Promise<CompilerSession> {
	const [{ API }, { serverFS }] = await Promise.all([
		import('typescript/sync'),
		import('typescript/fs'),
	]);
	const compiler = (shared ??= {
		api: new API({ fs: scopedCallbacks(serverFS), useCaseSensitiveFileNames: true }),
		users: 0,
		idleTimer: undefined,
	});
	clearTimeout(compiler.idleTimer);
	compiler.users++;
	let disposed = false;
	const releases: (() => void)[] = [];

	const session: CompilerSession = {
		request(send) {
			const current: Scope = { fs, root };
			let result: ReturnType<typeof send>;
			// A filesystem may itself run a request, so the outer scope is restored afterwards.
			const outer = scope;
			scope = current;
			try {
				result = send(compiler.api);
			} catch (error) {
				// The process may be gone, so later audits must not inherit it.
				if (shared === compiler) {
					shared = undefined;
				}
				throw error;
			} finally {
				scope = outer;
			}
			if (current.failure !== undefined) {
				throw current.failure.error;
			}
			return result;
		},
		onDispose(release) {
			releases.push(release);
		},
		dispose() {
			if (disposed) {
				return;
			}
			disposed = true;
			try {
				// A failed compiler is about to be closed, which frees everything it holds.
				if (shared === compiler) {
					for (const release of releases) {
						session.request(release);
					}
				}
			} finally {
				compiler.users--;
				if (compiler.users === 0) {
					closeWhenIdle(compiler);
				}
			}
		},
	};
	return session;
}

function closeWhenIdle(compiler: Compiler): void {
	if (shared !== compiler) {
		compiler.api.close();
		return;
	}
	compiler.idleTimer = setTimeout(() => {
		shared = undefined;
		compiler.api.close();
	}, IDLE_MS);
	// TypeScript stops the process on exit, so waiting for the timer would only delay that.
	compiler.idleTimer.unref();
}

/**
 * Runs `readFrom` when `path` is visible.
 * An error must not reach TypeScript, whose connection never recovers from one, so it is kept for `request` to rethrow.
 */
function readScoped<T>(path: string, fallback: T, readFrom: (fs: FileSystem) => T): T {
	if (scope === undefined || (resolve(path) !== scope.root && !isWithin(scope.root, path))) {
		return fallback;
	}
	try {
		return readFrom(scope.fs);
	} catch (error) {
		scope.failure ??= { error };
		return fallback;
	}
}

/**
 * Reads through the active scope and hides everything outside its root.
 * Resolution walks up past the root, where it can find an author's ambient `node_modules`; symlinks out of the root keep working, since they are read through their path inside it.
 */
function scopedCallbacks(serverFS: typeof import('typescript/fs').serverFS): FileSystemCallbacks {
	return {
		fileExists: (path) => readScoped(path, false, (fs) => fs.isFile(path)),
		directoryExists: (path) => readScoped(path, false, (fs) => fs.isDirectory(path)),
		readFile: (path) =>
			readScoped<string | undefined>(path, undefined, (fs) =>
				fs.isFile(path) ? fs.readFile(path) : undefined,
			),
		getAccessibleEntries: (path) =>
			readScoped(path, { files: [], directories: [], symlinks: undefined }, (fs) => {
				const files: string[] = [];
				const directories: string[] = [];
				for (const name of fs.listDir(path)) {
					const child = `${path.replace(/\/$/, '')}/${name}`;
					if (fs.isDirectory(child)) {
						directories.push(name);
					} else if (fs.isFile(child)) {
						files.push(name);
					}
				}
				return { files, directories, symlinks: undefined };
			}),
		realpath: (path) => readScoped<string>(path, path, (fs) => fs.realpath(path)),
		stat: serverFS.fakeStat,
		writeFile: serverFS.error,
		removeFile: serverFS.error,
	};
}
