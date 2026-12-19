import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';

export default [{
  files: ['src/**/*.ts'],
  languageOptions: { parser: tsParser, parserOptions: { project: './tsconfig.json' } },
  plugins: { '@typescript-eslint': tsPlugin },
  rules: {
    // Obsidian lifecycle and DOM callbacks accept async handlers. Check promise conditions.
    '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
    '@typescript-eslint/await-thenable': 'error',
    '@typescript-eslint/no-duplicate-enum-values': 'error',
    '@typescript-eslint/no-non-null-asserted-optional-chain': 'error',
    '@typescript-eslint/no-unsafe-declaration-merging': 'error',
  },
}];
