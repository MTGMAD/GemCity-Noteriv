import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['main.js', 'dist/**', 'node_modules/**', 'tests/.build/**'],
  },
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/ban-ts-comment': 'error',
      'no-console': ['error', { allow: ['debug', 'warn', 'error'] }],
    },
  }
);
