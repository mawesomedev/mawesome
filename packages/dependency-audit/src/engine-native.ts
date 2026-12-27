import { join, resolve } from 'node:path';
import type { ImportDeclaration, ImportTypeNode, Node } from 'typescript/ast';
import type { FileSystemCallbacks } from 'typescript/fs';
import type { AstGuards, TypeScriptEngine } from './engine.ts';
import { nodeFileSystem } from './fs-node.ts';
import type { FileSystem } from './fs.ts';
import { isWithin } from './fsutil.ts';
import type { TypeResolutionMode } from './types.ts';

const DECLARATION_EXTENSIONS = new Set(['.d.ts', '.d.mts', '.d.cts']);

/**
 * The Node engine: TypeScript's native compiler, driven over its synchronous API.
 * TypeScript is imported lazily because its API is ESM-only, which `require` cannot load on every supported Node version.
 */
export async function createNativeEngine(
	fs: FileSystem,
	workDir: string,
): Promise<TypeScriptEngine> {
	const root = resolve(workDir);
	const [
		{ version },
		{ API, ModuleKind, ModuleResolutionKind, ScriptKind, ScriptTarget },
		ast,
		{ serverFS },
	] = await Promise.all([
		import('typescript'),
		import('typescript/sync'),
		import('typescript/ast'),
		import('typescript/fs'),
	]);

	const callbacks: FileSystemCallbacks = {
		fileExists: (path) => fs.isFile(path),
		directoryExists: (path) => fs.isDirectory(path),
		readFile: (path) => (fs.isFile(path) ? fs.readFile(path) : undefined),
		getAccessibleEntries: (path) => {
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
		},
		realpath: (path) => fs.realpath(path),
		stat: serverFS.fakeStat,
		writeFile: serverFS.error,
		removeFile: serverFS.error,
	};
	// The compiler reads the real filesystem itself, which avoids a round trip per lookup.
	const api = new API({
		// Default `@types` roots are looked up from here, so it must never be the author's directory.
		cwd: root,
		...(fs === nodeFileSystem ? {} : { fs: callbacks, useCaseSensitiveFileNames: true }),
	});

	const guards: AstGuards = {
		isCallExpression: ast.isCallExpression,
		isExportDeclaration: ast.isExportDeclaration,
		isExternalModuleReference: ast.isExternalModuleReference,
		isIdentifier: ast.isIdentifier,
		// TypeScript's own guard also matches JSDoc `@import` tags.
		isImportDeclaration: (node): node is never =>
			(node as Node).kind === ast.SyntaxKind.ImportDeclaration,
		isImportEqualsDeclaration: ast.isImportEqualsDeclaration,
		isImportKeyword: (node) => (node as Node).kind === ast.SyntaxKind.ImportKeyword,
		isImportTypeNode: ast.isImportTypeNode,
		isLiteralTypeNode: ast.isLiteralTypeNode,
		isModuleDeclaration: ast.isModuleDeclaration,
		isPropertyAccessExpression: ast.isPropertyAccessExpression,
		isStringLiteral: ast.isStringLiteral,
		isStringLiteralLike: ast.isStringLiteralLikeNode,
	};

	const toModuleKind = (mode: TypeResolutionMode | undefined) =>
		mode === 'require' ? ModuleKind.CommonJS : ModuleKind.ESNext;
	const fromModuleKind = (mode: number): TypeResolutionMode | undefined => {
		if (mode === ModuleKind.CommonJS) {
			return 'require';
		}
		return mode === ModuleKind.ESNext ? 'import' : undefined;
	};

	return {
		version,
		guards,
		parse(file, text, language) {
			const retained = api.createSourceFile(file, text, {
				scriptKind: language === 'ts' ? ScriptKind.TS : ScriptKind.JS,
			});
			// The tree is already local; the lease only keeps the compiler's own copy alive.
			retained.dispose();
			const { sourceFile } = retained;
			return {
				root: sourceFile,
				isExternalModule: ast.isExternalModule(sourceFile),
				typeReferences: sourceFile.typeReferenceDirectives.map((directive) => ({
					name: directive.fileName,
					resolutionMode: fromModuleKind(directive.resolutionMode),
				})),
			};
		},
		importAttributes: (node) =>
			(node as ImportDeclaration | ImportTypeNode).attributes?.attributes ?? [],
		createTypeResolver(conditions) {
			const resolver = api.createModuleResolver({
				moduleResolution: ModuleResolutionKind.NodeNext,
				module: ModuleKind.NodeNext,
				target: ScriptTarget.ESNext,
				// Activate extra `exports` conditions (e.g. `browser`) on top of NodeNext's defaults.
				...(conditions.length > 0 ? { customConditions: [...conditions] } : {}),
			});
			// Never read; its path only anchors directive resolution at `workDir`.
			const containingFile = join(root, '__dependency_audit_probe__.d.mts');
			const roots = [root, fs.realpath(root)];
			/*
			 * Resolution also walks up past `workDir`, where it can hit an author's ambient `node_modules`.
			 * `originalPath` is the path before symlinks, so a linked local dependency still counts.
			 */
			const isMaterialized = (found: {
				resolvedFileName: string;
				originalPath?: string | undefined;
			}) => roots.some((dir) => isWithin(dir, found.originalPath || found.resolvedFileName));
			return {
				resolvesToDeclaration(specifier, resolutionMode) {
					const { resolvedModule } = resolver.resolveModuleName(
						specifier,
						root,
						toModuleKind(resolutionMode),
					);
					return (
						resolvedModule !== undefined &&
						DECLARATION_EXTENSIONS.has(resolvedModule.extension) &&
						isMaterialized(resolvedModule)
					);
				},
				resolvesTypeReference(name, resolutionMode) {
					const { resolvedTypeReferenceDirective } = resolver.resolveTypeReferenceDirective(
						name,
						containingFile,
						toModuleKind(resolutionMode),
					);
					return (
						resolvedTypeReferenceDirective !== undefined &&
						isMaterialized(resolvedTypeReferenceDirective)
					);
				},
			};
		},
		dispose() {
			api.close();
		},
	};
}
