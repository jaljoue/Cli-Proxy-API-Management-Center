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

  test('draws Fable beside the shared Claude limit and offers the 5-hour window', async () => {
    await i18n.changeLanguage('en');
    const limit = (periodHours: number, remaining: number) => ({
      ...credential(remaining)['seven-day'],
      periodHours,
    });
    const markup = render({
      'claude:a.json': {
        'seven-day-fable': limit(168, 40),
        'seven-day': limit(168, 70),
        'five-hour': limit(5, 85),
      },
    });
    const buttons = [...markup.matchAll(/aria-pressed="(\w+)">([57]-\w+ limit)/g)];
    expect(buttons.map(([, pressed, label]) => [label, pressed])).toEqual([
      ['5-hour limit', 'false'],
      ['7-day limit', 'true'],
    ]);
    expect(markup).toContain('<strong>70%</strong>');
    expect(markup).toContain('<strong>40%</strong>');
    expect(markup).toContain('All models 70% of 100% left, burning 1%/h; Fable 40% of 100% left');
    expect(markup.match(/<g /g)).toHaveLength(2);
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
