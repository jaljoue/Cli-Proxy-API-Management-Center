import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '../src/i18n/index';
import { QuotaForecast } from '../src/features/quota/components/QuotaForecast';
import type { QuotaFileEntry } from '../src/features/quota/logic';

const now = new Date(2026, 11, 23, 12).getTime();
const HOUR = 3_600_000;
const entries: QuotaFileEntry[] = ['a.json', 'b.json'].map((name) => ({
  file: { name, type: 'claude' },
  type: 'claude',
}));
const credential = (remaining: number) => ({
  'seven-day': {
    label: '7-day limit',
    periodHours: 168,
    primary: true,
    samples: [
      [now - 3 * HOUR, remaining + 3, now + 48 * HOUR],
      [now, remaining, now + 48 * HOUR],
    ] as [number, number, number][],
  },
});
const render = (history: Parameters<typeof QuotaForecast>[0]['history']) =>
  renderToStaticMarkup(
    createElement(QuotaForecast, { entries, history, resolvedTheme: 'dark', now })
  );

describe('QuotaForecast rendering', () => {
  test('pools the accounts of a provider into one headline, burn rate and chart', async () => {
    await i18n.changeLanguage('en');
    const markup = render({ 'claude:a.json': credential(90), 'claude:b.json': credential(60) });
    expect(markup).toContain('<strong>150%</strong>');
    expect(markup).toContain('of 200%');
    expect(markup).toContain('2 accounts');
    expect(markup).toContain('<strong>2%/h</strong>');
    expect(markup).toContain('Dec 20 to Jan 2');
    expect(markup).toContain('Updated just now');
    expect(markup).toContain('role="img"');
    expect(markup).not.toContain('NaN');
  });

  test('says when only part of the pool has ever loaded', async () => {
    await i18n.changeLanguage('en');
    expect(render({ 'claude:a.json': credential(90) })).toContain('1 of 2 accounts');
  });

  test('renders nothing, controls included, without history', () => {
    expect(render({})).toBe('');
  });

  test('links to Usage Keeper with its sign-in state, even when there is nothing to chart yet', async () => {
    await i18n.changeLanguage('en');
    const renderKeeper = (connected: boolean) =>
      renderToStaticMarkup(
        createElement(QuotaForecast, {
          entries,
          history: {},
          resolvedTheme: 'dark',
          keeper: { url: 'https://proxy.example/keeper/', connected },
          now,
        })
      );
    const signedOut = renderKeeper(false);
    const connected = renderKeeper(true);

    for (const markup of [signedOut, connected]) {
      expect(markup).toContain('href="https://proxy.example/keeper/"');
      expect(markup).not.toContain('<button');
    }
    expect(signedOut).toContain('Sign in to Usage Keeper');
    expect(connected).toContain('Usage Keeper connected');
    expect(connected).not.toContain('Sign in');
  });
});
