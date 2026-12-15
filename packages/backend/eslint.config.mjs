import js from '@eslint/js';
import ts from '@typescript-eslint/eslint-plugin';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import imports from 'eslint-plugin-import-x';
import { defineConfig, globalIgnores } from 'eslint/config';

export default defineConfig(globalIgnores(['built/**', '@types/**']), {
	files: ['src/**/*.ts'],
	extends: [
		js.configs.recommended,
		ts.configs['flat/recommended'],
		imports.flatConfigs.recommended,
		imports.flatConfigs.typescript,
	],
	// Existing endpoint declarations use import/no-default-export directives.
	plugins: { import: imports },
	settings: {
		// These CommonJS packages have a synthetic default absent from their declarations.
		'import-x/ignore': [
			String.raw`[/\\]node_modules[/\\]@types[/\\](?:semver|random-seed|mime-types|unzipper)[/\\]index\.d\.ts$`,
			String.raw`[/\\]node_modules[/\\]systeminformation[/\\]dist[/\\]index\.d\.ts$`,
			String.raw`[/\\]node_modules[/\\]cbor[/\\]types[/\\]lib[/\\]cbor\.d\.ts$`,
		],
		'import-x/resolver-next': [createTypeScriptImportResolver({ project: `${import.meta.dirname}/tsconfig.json` })],
	},
	languageOptions: {
		parserOptions: {
			tsconfigRootDir: import.meta.dirname,
			project: ['./tsconfig.json'],
		},
	},
	rules: {
		// Keep the existing warning policy and introduce new ESLint checks gradually.
		'@typescript-eslint/no-unused-vars': 'warn',
		'@typescript-eslint/no-explicit-any': 'warn',
		'no-useless-assignment': 'warn',
		'preserve-caught-error': 'warn',
		'indent': ['warn', 'tab', {
			'SwitchCase': 1,
			'MemberExpression': 1,
			'flatTernaryExpressions': true,
			'ArrayExpression': 'first',
			'ObjectExpression': 'first',
		}],
		'eol-last': ['error', 'always'],
		'semi': ['error', 'always'],
		'semi-spacing': ['error', { 'before': false, 'after': true }],
		'quotes': ['warn', 'single'],
		'comma-dangle': ['warn', 'always-multiline'],
		'comma-spacing': ['error', { 'before': false, 'after': true }],
		'array-bracket-spacing': ['error', 'never'],
		'keyword-spacing': ['error', {
			'before': true,
			'after': true,
		}],
		'key-spacing': ['error', {
			'beforeColon': false,
			'afterColon': true,
		}],
		'arrow-spacing': ['error', {
			'before': true,
			'after': true,
		}],
		'padded-blocks': ['error', 'never'],
		'eqeqeq': ['error', 'always', { 'null': 'ignore' }],
		'no-multi-spaces': ['error'],
		'no-var': ['error'],
		'prefer-arrow-callback': ['error'],
		'no-throw-literal': ['warn'],
		'no-param-reassign': ['warn'],
		'no-constant-condition': ['warn'],
		'no-empty-pattern': ['warn'],
		'no-async-promise-executor': ['off'],
		'no-useless-escape': ['off'],
		'no-multiple-empty-lines': ['error', { 'max': 1 }],
		'no-control-regex': ['warn'],
		'no-empty': ['warn'],
		'no-inner-declarations': ['off'],
		'no-sparse-arrays': ['off'],
		'nonblock-statement-body-position': ['error', 'beside'],
		'object-curly-spacing': ['error', 'always'],
		'space-infix-ops': ['error'],
		'space-before-blocks': ['error', 'always'],
		'@typescript-eslint/no-unnecessary-condition': ['warn'],
		'@typescript-eslint/no-require-imports': ['warn'],
		'@typescript-eslint/no-inferrable-types': ['warn'],
		'@typescript-eslint/no-empty-function': ['off'],
		'@typescript-eslint/no-non-null-assertion': ['warn'],
		'@typescript-eslint/explicit-function-return-type': ['warn'],
		'@typescript-eslint/no-misused-promises': ['error', {
			'checksVoidReturn': false,
		}],
		'@typescript-eslint/consistent-type-imports': 'off',
		'@typescript-eslint/prefer-nullish-coalescing': [
			'error',
			// Boolean fallbacks deliberately handle false.
			{ ignorePrimitives: { boolean: true }, ignoreTernaryTests: true, ignoreIfStatements: true, ignoreMixedLogicalExpressions: true },
		],
		'import-x/no-unresolved': ['off'],
		'import/no-default-export': ['warn'],
		'import/order': ['warn', {
			'groups': ['builtin', 'external', 'internal', 'parent', 'sibling', 'index', 'object', 'type'],
			'pathGroups': [
				{
					'pattern': '@/**',
					'group': 'external',
					'position': 'after'
				}
			],
		}],
		'no-restricted-globals': [
			'error',
			{
				'name': '__dirname',
				'message': 'Not in ESModule. Use `import.meta.url` instead.'
			},
			{
				'name': '__filename',
				'message': 'Not in ESModule. Use `import.meta.url` instead.'
			}
		],
	},
});
