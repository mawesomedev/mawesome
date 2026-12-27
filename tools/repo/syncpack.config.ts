import type { RcFile } from 'syncpack';

export default {
	source: [
		'package.json',
		'packages/*/package.json',
		'actions/*/package.json',
		'tools/*/package.json',
		'apps/*/package.json',
	],
	versionGroups: [
		{
			label: 'Local workspace package versions are managed by changesets, not syncpack.',
			dependencyTypes: ['local'],
			isIgnored: true,
		},
		{
			label: 'Internal @mawesome/* packages use the workspace: protocol.',
			dependencies: ['@mawesome/**'],
			packages: ['**'],
			pinVersion: 'workspace:*',
		},
		{
			label: 'peerDependencies use intentionally wide ranges; enforce mutual satisfiability only.',
			dependencyTypes: ['peer'],
			policy: 'sameRange',
		},
		{
			label:
				'The site stays on TypeScript 6: astro check and the in-browser playground need its JS API.',
			dependencies: ['typescript'],
			packages: ['@mawesome/site'],
		},
		{
			label: 'Every other dependency uses one identical version across the whole repo.',
			dependencies: ['**'],
			packages: ['**'],
		},
	],
	semverGroups: [
		{
			label: 'All other dependencies use caret ranges so security patches flow in.',
			dependencies: ['**'],
			packages: ['**'],
			dependencyTypes: ['prod', 'dev'],
			range: '^',
		},
	],
} satisfies RcFile;
