import js from '@eslint/js';
import parser from '@typescript-eslint/parser';
import { defineConfig } from 'eslint/config';

export default defineConfig({
	files: ['src/**/*.ts'],
	extends: [js.configs.recommended],
	languageOptions: {
		parser,
		globals: {
			require: 'readonly',
			_DEV_: 'readonly',
			_LANGS_: 'readonly',
			_VERSION_: 'readonly',
			_ENV_: 'readonly',
			_PERF_PREFIX_: 'readonly',
		},
	},
	rules: {
		// TypeScript checks bindings and declarations in the worker's global scope.
		'no-undef': 'off',
		'no-unused-vars': 'off',
		'no-redeclare': 'off',
		'no-async-promise-executor': 'warn',
	},
});
