import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const themes = readFileSync('src/styles/themes.scss', 'utf8');
const store = readFileSync('src/stores/useThemeStore.ts', 'utf8');

describe('pure black theme', () => {
  test('is a token variant of dark, so data-theme="dark" rules keep applying', () => {
    expect(themes).toMatch(
      /\[data-theme='dark'\]\[data-theme-black\] \{[^}]*--bg-secondary: #000000;/
    );
    expect(store).toContain("toggleAttribute('data-theme-black', resolved === 'black')");
    expect(store).toContain("resolved === 'dark' || resolved === 'black'");
    expect(store).toContain("theme === 'dark' || theme === 'black' ? 'dark' : 'light'");
  });
});
