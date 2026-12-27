/**
 * @mawesome/dependency-audit — verify every reachable bare import in a package's
 * released artifact (type `.d.ts` + runtime JS surfaces) is declared and resolvable.
 *
 * This is the Node entry: `audit(target)` acquires a directory or `.tgz` and runs over
 * the real filesystem. The runtime-agnostic core (`auditPackage`, `createMemoryFileSystem`)
 * is re-exported here, and `@mawesome/dependency-audit/browser` exposes it without a built-in TypeScript.
 */
export { SkippedTargetError } from './acquire.ts';
export { audit } from './audit.ts';
export type { AuditPackageOptions } from './audit-core.ts';
export { auditPackage } from './audit-package.ts';
export { DEFAULT_EXTRACT_LIMITS, ExtractLimitError } from './extract.ts';
export { createMemoryFileSystem, type FileSystem, type WritableFileSystem } from './fs.ts';
export { nodeFileSystem } from './fs-node.ts';
export type { ProgressEvent, ProgressReporter } from './progress.ts';
export { createPacoteProvider, type PacoteProviderOptions, pacoteProvider } from './provider.ts';
export type {
	AcquiredSource,
	AuditOptions,
	AuditResult,
	ExtractLimits,
	Finding,
	FindingCause,
	FindingKind,
	IgnoreRule,
	Notice,
	NoticeKind,
	RegistryProvider,
	ResolvedDependency,
	Surface,
	UncheckedSpecifier,
	UnresolvedReason,
} from './types.ts';
