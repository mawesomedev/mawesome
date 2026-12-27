import { join, resolve } from 'node:path';
import type { ImportDeclaration, ImportTypeNode, Node } from 'typescript/ast';
import { openCompilerSession } from './compiler-session.ts';
import type { AstGuards, TypeScriptEngine } from './engine.ts';
import type { FileSystem } from './fs.ts';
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
		{ ModuleKind, ModuleResolutionKind, ScriptKind, ScriptTarget },
		ast,
		session,
	] = await Promise.all([
		import('typescript'),
		import('typescript/sync'),
		import('typescript/ast'),
		openCompilerSession(fs, root),
	]);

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
			const sourceFile = session.request((api) => {
				const retained = api.createSourceFile(file, text, {
					scriptKind: language === 'ts' ? ScriptKind.TS : ScriptKind.JS,
				});
				// The tree is already local; the lease only keeps the compiler's own copy alive.
				retained.dispose();
				return retained.sourceFile;
			});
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
			const createResolver = (typeRoots?: string[]) => {
				const resolver = session.request((api) =>
					api.createModuleResolver({
						moduleResolution: ModuleResolutionKind.NodeNext,
						module: ModuleKind.NodeNext,
						target: ScriptTarget.ESNext,
						...(typeRoots === undefined ? {} : { typeRoots }),
						// Activate extra `exports` conditions (e.g. `browser`) on top of NodeNext's defaults.
						...(conditions.length > 0 ? { customConditions: [...conditions] } : {}),
					}),
				);
				session.onDispose(() => resolver.dispose());
				return resolver;
			};
			const moduleResolver = createResolver();
			/*
			 * Directives need explicit roots, whose default is relative to the compiler's shared working directory.
			 * Modules must not get them, since they would then find `@types` packages that `exports` hides.
			 */
			let directiveResolver: ReturnType<typeof createResolver> | undefined;
			// Never read; its path only anchors directive resolution at `workDir`.
			const containingFile = join(root, '__dependency_audit_probe__.d.mts');
			return {
				resolvesToDeclaration(specifier, resolutionMode) {
					const { resolvedModule } = session.request(() =>
						moduleResolver.resolveModuleName(specifier, root, toModuleKind(resolutionMode)),
					);
					return (
						resolvedModule !== undefined && DECLARATION_EXTENSIONS.has(resolvedModule.extension)
					);
				},
				resolvesTypeReference(name, resolutionMode) {
					const resolver = (directiveResolver ??= createResolver([
						join(root, 'node_modules', '@types'),
					]));
					const { resolvedTypeReferenceDirective } = session.request(() =>
						resolver.resolveTypeReferenceDirective(
							name,
							containingFile,
							toModuleKind(resolutionMode),
						),
					);
					return resolvedTypeReferenceDirective !== undefined;
				},
			};
		},
		dispose: () => session.dispose(),
	};
}
