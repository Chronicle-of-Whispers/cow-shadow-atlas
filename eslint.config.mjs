// Mirrors the rule set the Obsidian plugin-review bot runs: type-aware
// typescript-eslint plus eslint-plugin-obsidianmd.
import tseslint from 'typescript-eslint';
import obsidianmd from 'eslint-plugin-obsidianmd';

export default tseslint.config(
    {
        ignores: [
            'main.js',
            'node_modules/**',
            'release/**',
            'www/**',
            'vendor/**',
            'esbuild.config.mjs',
            'version-bump.mjs',
            'eslint.config.mjs',
        ],
    },
    ...tseslint.configs.recommendedTypeChecked,
    ...obsidianmd.configs.recommended,
    {
        languageOptions: {
            parserOptions: {
                project: './tsconfig.json',
                tsconfigRootDir: import.meta.dirname,
            },
        },
        rules: {
            '@typescript-eslint/no-unused-vars': ['error', { args: 'none' }],
            // TypeScript itself reports undefined identifiers; the core rule does not
            // know about type-only names and misfires on declaration files.
            'no-undef': 'off',
        },
    },
);
