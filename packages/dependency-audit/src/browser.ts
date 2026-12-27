/**
 * @mawesome/dependency-audit/browser — the filesystem-agnostic core.
 *
 * Runs in any JS runtime: no `node:fs`, `node:os`, `node:module`, or `pacote`. Supply an
 * already-populated {@link FileSystem} (e.g. {@link createMemoryFileSystem}) containing
 * the package to audit, and a {@link RegistryProvider} that materializes declared deps
 * into `workDir/node_modules` on that same filesystem. The only `node:` import is
 * `node:path`, which browser bundlers alias to `path-browserify`.
 *
 * TypeScript 7 is a native binary, so this entry bundles no TypeScript: supply a
 * {@link TypeScriptEngineFactory} as `options.engine`.
 */
import {
	type AuditPackageOptions as BaseAuditPackageOptions,
	auditWithEngine,
} from './audit-core.ts';
import type { TypeScriptEngineFactory } from './engine.ts';
import type { FileSystem } from './fs.ts';
import type { AuditResult } from './types.ts';

export type {
	AstGuards,
	AstNode,
	ImportAttributeNode,
	ParsedSource,
	TextNode,
	TypeResolver,
	TypeScriptEngine,
	TypeScriptEngineFactory,
} from './engine.ts';
export { createMemoryFileSystem, type FileSystem, type WritableFileSystem } from './fs.ts';
export type { ProgressEvent, ProgressReporter } from './progress.ts';
export type {
	AcquiredSource,
	AuditResult,
	Finding,
	FindingCause,
	FindingKind,
	IgnoreRule,
	Notice,
	NoticeKind,
	RegistryProvider,
	ResolvedDependency,
	Surface,
	TypeResolutionMode,
	UncheckedSpecifier,
	UnresolvedReason,
} from './types.ts';

/** Options for {@link auditPackage}. */
export interface AuditPackageOptions extends BaseAuditPackageOptions {
	/** Creates the TypeScript implementation that parses files and resolves type specifiers. */
	engine: TypeScriptEngineFactory;
}

/** Audits an already-extracted package `root`, reading entirely through the `fs` port. */
export function auditPackage(
	fs: FileSystem,
	root: string,
	options: AuditPackageOptions,
): Promise<AuditResult> {
	return auditWithEngine(options.engine, fs, root, options);
}
