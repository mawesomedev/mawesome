import type { FileSystem } from './fs.ts';
import type { TypeResolutionMode } from './types.ts';

/** A syntax node, reduced to what the surface scans read. */
export interface AstNode {
	getText(): string;
	forEachChild<T>(visit: (node: AstNode) => T | undefined): T | undefined;
}

/** A string literal, a no-substitution template literal, or an identifier. */
export interface TextNode extends AstNode {
	readonly text: string;
}

/** One `name: value` entry of a `with { … }` clause. */
export interface ImportAttributeNode {
	readonly name: { readonly text: string };
	readonly value: AstNode;
}

/**
 * The type guards the surface scans use.
 * Names and semantics follow the TypeScript API, so a TypeScript namespace object satisfies most of it.
 */
export interface AstGuards {
	isCallExpression(
		node: AstNode,
	): node is AstNode & { readonly expression: AstNode; readonly arguments: readonly AstNode[] };
	isExportDeclaration(
		node: AstNode,
	): node is AstNode & { readonly moduleSpecifier?: AstNode | undefined };
	isExternalModuleReference(node: AstNode): node is AstNode & { readonly expression: AstNode };
	isIdentifier(node: AstNode): node is TextNode;
	/** Must not match an `@import` JSDoc tag: it is a comment, not a runtime import. */
	isImportDeclaration(node: AstNode): node is AstNode & { readonly moduleSpecifier: AstNode };
	isImportEqualsDeclaration(node: AstNode): node is AstNode & { readonly moduleReference: AstNode };
	/** `true` for the `import` keyword, i.e. the callee of a dynamic `import(…)`. */
	isImportKeyword(node: AstNode): boolean;
	isImportTypeNode(node: AstNode): node is AstNode & { readonly argument: AstNode };
	isLiteralTypeNode(node: AstNode): node is AstNode & { readonly literal: AstNode };
	isModuleDeclaration(node: AstNode): node is AstNode & { readonly name: AstNode };
	isPropertyAccessExpression(
		node: AstNode,
	): node is AstNode & { readonly expression: AstNode; readonly name: TextNode };
	isStringLiteral(node: AstNode): node is TextNode;
	isStringLiteralLike(node: AstNode): node is TextNode;
}

/** A parsed source file. */
export interface ParsedSource {
	readonly root: AstNode;
	/** `true` when the file has a top-level `import` or `export`. */
	readonly isExternalModule: boolean;
	/** The `/// <reference types="…" />` directives. */
	readonly typeReferences: readonly {
		readonly name: string;
		readonly resolutionMode: TypeResolutionMode | undefined;
	}[];
}

/** Resolves bare specifiers against a freshly-materialized declared-dependency tree. */
export interface TypeResolver {
	/** `true` if `specifier` resolves to a declaration file in the declared tree; an explicit `resolution-mode` attribute overrides the profile's ESM default. */
	resolvesToDeclaration(specifier: string, resolutionMode?: TypeResolutionMode): boolean;
	/** `true` if a `/// <reference types="name" />` directive resolves (e.g. via `@types/*`); a `resolution-mode` attribute overrides the same ESM default. */
	resolvesTypeReference(name: string, resolutionMode?: TypeResolutionMode): boolean;
}

/** The TypeScript implementation behind an audit: a parser plus a module resolver over one filesystem. */
export interface TypeScriptEngine {
	/** The TypeScript version, matched against `typesVersions` ranges. */
	readonly version: string;
	readonly guards: AstGuards;
	parse(file: string, text: string, language: 'ts' | 'js'): ParsedSource;
	/** The `with { … }` entries of an import declaration, export declaration, or import type. */
	importAttributes(node: AstNode): readonly ImportAttributeNode[];
	/** Resolves NodeNext-style from inside `workDir`, in ESM mode unless a lookup overrides it. */
	createTypeResolver(conditions: readonly string[]): TypeResolver;
	/** Releases the engine's resources; called once, when the audit settles. */
	dispose?(): void;
}

/**
 * Creates the engine for one audit, reading through `fs`.
 * `workDir` must also be TypeScript's current directory: default `@types` roots are looked up from there.
 */
export type TypeScriptEngineFactory = (
	fs: FileSystem,
	workDir: string,
) => TypeScriptEngine | Promise<TypeScriptEngine>;
