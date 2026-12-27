/**
 * The playground's TypeScript engine, on TypeScript 6.
 *
 * TypeScript 7 only runs in a browser through its experimental WebAssembly build, whose 53 MB file exceeds the 25 MiB asset limit of Cloudflare Pages.
 * Delete this module once that build is small enough to serve.
 */
import ts from 'typescript';
import type {
	AstGuards,
	FileSystem,
	TypeResolutionMode,
	TypeScriptEngine,
} from '@mawesome/dependency-audit/browser';

const DECLARATION_EXTENSIONS = new Set<string>([
	ts.Extension.Dts,
	ts.Extension.Dmts,
	ts.Extension.Dcts,
]);

const guards: AstGuards = {
	isCallExpression: ts.isCallExpression,
	isExportDeclaration: ts.isExportDeclaration,
	isExternalModuleReference: ts.isExternalModuleReference,
	isIdentifier: ts.isIdentifier,
	isImportDeclaration: ts.isImportDeclaration,
	isImportEqualsDeclaration: ts.isImportEqualsDeclaration,
	isImportKeyword: (node) => (node as ts.Node).kind === ts.SyntaxKind.ImportKeyword,
	isImportTypeNode: ts.isImportTypeNode,
	isLiteralTypeNode: ts.isLiteralTypeNode,
	isModuleDeclaration: ts.isModuleDeclaration,
	isPropertyAccessExpression: ts.isPropertyAccessExpression,
	isStringLiteral: ts.isStringLiteral,
	isStringLiteralLike: (node): node is ts.StringLiteralLike =>
		ts.isStringLiteralLike(node as ts.Node),
};

function toModuleKind(mode: TypeResolutionMode | undefined): ts.ResolutionMode {
	return mode === 'require' ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext;
}

function fromModuleKind(mode: ts.ResolutionMode): TypeResolutionMode | undefined {
	if (mode === ts.ModuleKind.CommonJS) {
		return 'require';
	}
	return mode === ts.ModuleKind.ESNext ? 'import' : undefined;
}

/** Creates a TypeScript 6 engine that reads through `fs`. */
export function createTypeScript6Engine(fs: FileSystem, workDir: string): TypeScriptEngine {
	return {
		version: ts.version,
		guards,
		parse(file, text, language) {
			const scriptKind = language === 'ts' ? ts.ScriptKind.TS : ts.ScriptKind.JS;
			const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind);
			return {
				root: source,
				isExternalModule: ts.isExternalModule(source),
				typeReferences: source.typeReferenceDirectives.map((directive) => ({
					name: directive.fileName,
					resolutionMode: fromModuleKind(directive.resolutionMode),
				})),
			};
		},
		importAttributes: (node) =>
			(node as ts.ImportDeclaration | ts.ImportTypeNode).attributes?.elements ?? [],
		createTypeResolver(conditions) {
			const options: ts.CompilerOptions = {
				moduleResolution: ts.ModuleResolutionKind.NodeNext,
				module: ts.ModuleKind.NodeNext,
				target: ts.ScriptTarget.ESNext,
				...(conditions.length > 0 ? { customConditions: [...conditions] } : {}),
			};
			const host: ts.ModuleResolutionHost = {
				fileExists: (path) => fs.isFile(path),
				readFile: (path) => (fs.isFile(path) ? fs.readFile(path) : undefined),
				directoryExists: (path) => fs.isDirectory(path),
				getDirectories: (path) =>
					fs.listDir(path).filter((name) => fs.isDirectory(`${path}/${name}`)),
				realpath: (path) => fs.realpath(path),
				getCurrentDirectory: () => workDir,
				useCaseSensitiveFileNames: true,
			};
			// Never read; its path only anchors resolution at `workDir`.
			const containingFile = `${workDir}/__dependency_audit_probe__.d.mts`;
			const moduleCache = ts.createModuleResolutionCache(workDir, (name) => name, options);
			const typeReferenceCache = ts.createTypeReferenceDirectiveResolutionCache(
				workDir,
				(name) => name,
				options,
				moduleCache.getPackageJsonInfoCache(),
			);
			return {
				resolvesToDeclaration(specifier, resolutionMode) {
					const { resolvedModule } = ts.resolveModuleName(
						specifier,
						containingFile,
						options,
						host,
						moduleCache,
						undefined,
						toModuleKind(resolutionMode),
					);
					return (
						resolvedModule !== undefined && DECLARATION_EXTENSIONS.has(resolvedModule.extension)
					);
				},
				resolvesTypeReference(name, resolutionMode) {
					const { resolvedTypeReferenceDirective } = ts.resolveTypeReferenceDirective(
						name,
						containingFile,
						options,
						host,
						undefined,
						typeReferenceCache,
						toModuleKind(resolutionMode),
					);
					return resolvedTypeReferenceDirective?.resolvedFileName !== undefined;
				},
			};
		},
	};
}
