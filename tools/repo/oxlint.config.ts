import { defineConfig } from 'oxlint';

export default defineConfig({
	categories: {
		correctness: 'error',
		suspicious: 'warn',
		perf: 'warn',
	},
	plugins: ['import', 'typescript', 'unicorn', 'promise'],
	rules: {
		// GraphQL's introspection field is spelled this way by spec.
		'no-underscore-dangle': ['warn', { allow: ['__typename'] }],
	},
	overrides: [
		{
			// Test helpers stay next to the tests that use them, even when they capture nothing.
			files: ['**/test/**'],
			rules: { 'unicorn/consistent-function-scoping': 'off' },
		},
		{
			// pr-baseline talks to a rate-limited API; its sequential awaits are the pacing, not an oversight.
			files: ['**/packages/pr-baseline/**', '**/actions/pr-baseline/**'],
			rules: { 'no-await-in-loop': 'off' },
		},
		{
			// npm-vm drives one transport npm and one registry; its awaits in loops are ordered on purpose.
			files: ['**/packages/npm-vm/**', '**/actions/npm-vm/**'],
			rules: { 'no-await-in-loop': 'off' },
		},
		{
			// The launcher is ES5 by design (runs on Node 10), where a catch clause must bind its error.
			files: ['**/packages/npm-vm/src/bootstrap.cjs'],
			rules: { 'no-unused-vars': ['error', { caughtErrors: 'none' }] },
		},
	],
});
