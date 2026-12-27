import { type AuditPackageOptions, auditWithEngine } from './audit-core.ts';
import { createNativeEngine } from './engine-native.ts';
import type { FileSystem } from './fs.ts';
import type { AuditResult } from './types.ts';

/** Audits an already-extracted package `root` through the `fs` port, using the native TypeScript compiler. */
export function auditPackage(
	fs: FileSystem,
	root: string,
	options: AuditPackageOptions,
): Promise<AuditResult> {
	return auditWithEngine(createNativeEngine, fs, root, options);
}
