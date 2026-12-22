// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MARKETS } from '@shared';
import { PairPicker, groupPairs } from './PairPicker';
import { searchMarkets } from './pairSearch';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('pair filter', () => {
  it('groups by the displayed base token in registry order, keeping wrappers apart', () => {
    const bases = groupPairs(MARKETS).map((g) => g.base);
    expect(bases.slice(0, 5)).toEqual(['MON', 'BTC', 'ETH', 'cbBTC', 'WBTC']);
    expect(bases).toContain('NVDAx');
    expect(groupPairs(MARKETS).flatMap((g) => g.markets)).toHaveLength(MARKETS.length);
  });

  it('matches every term anywhere, or base/quote parts around a slash', () => {
    const hit = (q: string) => searchMarkets(MARKETS, q);
    expect(hit('nvda usdc').slice(0, 2)).toEqual(['NVDAx/USDC', 'wNVDAx/USDC']);
    expect(hit('btc/ mon').slice(0, 2)).toEqual(['BTC/MON', 'cbBTC/MON']);
    expect(hit('/mon').every((m) => m.endsWith('/MON'))).toBe(true);
    expect(hit('tsla/').length).toBeGreaterThan(0);
    expect(hit('tsla/').every((m) => m.split('/')[0].toLowerCase().includes('tsla'))).toBe(true);
    expect(groupPairs(MARKETS, 'nope')).toEqual([]);
  });
});

describe('pair search', () => {
  const list = ['MON/USDC', 'BTC/USDC', 'cbBTC/USDC', 'WBTC/cbBTC', 'USDC/USDT0', 'ETH/USDC', 'XAUt/BTC', 'NVDAx/USDC', 'wNVDAx/USDC'];
  const s = (q: string, l: readonly string[] = list) => searchMarkets(l, q);
  it('keeps the list order for an empty query and returns nothing for no match', () => {
    expect(s('')).toEqual(list);
    expect(s('  / ')).toEqual(list);
    expect(s('zzz')).toEqual([]);
  });
  it('ranks exact > prefix > substring, ties in list order, case-insensitive', () => {
    expect(s('BTC').slice(0, 4)).toEqual(['BTC/USDC', 'XAUt/BTC', 'WBTC/cbBTC', 'cbBTC/USDC']); // exact base, exact quote, wrapper alias, substring
    expect(s('mo')).toEqual(['MON/USDC']);
    expect(s('sd')).toEqual(['USDC/USDT0', ...list.filter((m) => m !== 'USDC/USDT0' && /USD/i.test(m))]); // base hit first, then list order
    expect(s('eth')[0]).toBe('ETH/USDC');
  });
  it('matches either order and treats / - _ space as separators', () => {
    for (const q of ['usdc/usdt', 'usdt usdc', 'usdc-usdt', 'usdt_usdc', 'usdt/usdc']) expect(s(q)[0]).toBe('USDC/USDT0');
    expect(s('usdc/usdt')).toEqual(['USDC/USDT0']);
  });
  it('lets several terms target one leg', () => {
    expect(s('cb btc')).toContain('cbBTC/USDC');
    expect(s('nvda x')).toContain('NVDAx/USDC');
    expect(s('w nvdax')).toContain('wNVDAx/USDC');
    expect(s('cb zzz')).toEqual([]);
  });
  it('does not match a short term against the other leg wrapper alias', () => {
    const l = ['BTC/MON', 'BTC/ETH', 'BTC/USDC', 'WBTC/cbBTC'];
    expect(s('w btc', l)[0]).toBe('WBTC/cbBTC');
    expect(s('btc w', l)[0]).toBe('WBTC/cbBTC');
  });
  it('resolves aliases from the token registry', () => {
    expect(s('wbtc')).toContain('BTC/USDC');
    expect(s('cbbtc')).not.toContain('BTC/USDC');
    expect(s('weth')).toEqual(['ETH/USDC']);
    expect(s('wmon')).toEqual(['MON/USDC']);
    expect(s('usdt')[0]).toBe('USDC/USDT0');
    expect(s('nvdax/usdc')).toEqual(['NVDAx/USDC', 'wNVDAx/USDC']);
  });
});

describe('PairPicker', () => {
  const input = () => container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  const key = (k: string) =>
    act(async () => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    });
  const type = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), text);
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
  const render = async (onChange = vi.fn()) => {
    await act(async () => root.render(<PairPicker markets={MARKETS} value="MON/USDC" onChange={onChange} />));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-haspopup]')!.click());
    return onChange;
  };

  it('hides the list until opened, then filters it and picks with the keyboard', async () => {
    await act(async () => root.render(<PairPicker markets={MARKETS} value="MON/USDC" onChange={() => {}} />));
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);
    const onChange = await render();
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(MARKETS.length);
    expect(document.activeElement).toBe(input());
    await type('nvda');
    const nvda = searchMarkets(MARKETS, 'nvda');
    expect(nvda).toContain('TSLAx/NVDAx');
    expect([...container.querySelectorAll('[role="option"]')].map((o) => o.textContent).sort()).toEqual(
      MARKETS.filter((m) => m.toLowerCase().includes('nvda')).sort(),
    );
    await key('ArrowDown');
    await key('Enter');
    expect(onChange).toHaveBeenCalledWith(groupPairs(MARKETS, 'nvda').flatMap((g) => g.markets)[1]);
    expect(container.querySelector('[role="listbox"]')).toBeNull();
  });

  it('highlights the top hit after typing, not the current pair', async () => {
    const onChange = await render();
    await type('usdc');
    await key('Enter');
    expect(onChange).toHaveBeenCalledWith('USDC/USDT0');
  });

  it('returns the highlight to the current pair when the filter is cleared', async () => {
    const onChange = vi.fn();
    await act(async () => root.render(<PairPicker markets={MARKETS} value="BTC/USDC" onChange={onChange} />));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-haspopup]')!.click());
    await type('nv');
    await type('');
    await key('Enter');
    expect(onChange).toHaveBeenCalledWith('BTC/USDC');
  });

  it('describes the venues quoting each pair without changing its name', async () => {
    const venuesFor = (m: string) =>
      m === 'MON/USDC'
        ? [
            { id: 'a', name: 'Alpha', color: '#000' },
            { id: 'b', name: 'Beta', color: '#fff' },
          ]
        : [{ id: 'a', name: 'Alpha', color: '#000' }];
    await act(async () =>
      root.render(<PairPicker markets={['MON/USDC', 'BTC/USDC']} value="MON/USDC" onChange={() => {}} venuesFor={venuesFor} />),
    );
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-haspopup]')!.click());
    const description = (o: Element) => document.getElementById(o.getAttribute('aria-describedby')!)?.textContent;
    const [mon, btc] = container.querySelectorAll('[role="option"]');
    expect(description(mon)).toBe('2 venues: Alpha, Beta');
    expect(description(btc)).toBe('1 venue: Alpha');
    // hidden: out of the option's name-from-content, still read as its description
    expect(document.getElementById(mon.getAttribute('aria-describedby')!)?.hidden).toBe(true);
  });

  it('scrolls the highlight back into view when a filter change keeps it', async () => {
    const top = groupPairs(MARKETS, 'nvdax')[0].markets[0];
    expect(groupPairs(MARKETS, 'nvda')[0].markets[0]).toBe(top);
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.textContent ?? '');
    };
    try {
      await act(async () => root.render(<PairPicker markets={MARKETS} value="TSLAx/NVDAx" onChange={() => {}} />));
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-haspopup]')!.click());
      await type('nvda');
      scrolled.length = 0;
      await type('nvdax');
      expect(scrolled).toEqual([top]);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('keeps focus in the filter on a press anywhere in the popup but the input', async () => {
    await render();
    const press = (el: Element) => {
      const e = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      el.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const heading = container.querySelector('[role="group"] > div:first-child')!;
    expect(heading.textContent).toContain('MON');
    expect(press(heading)).toBe(true);
    expect(press(container.querySelector('[role="option"]')!)).toBe(true);
    expect(press(container.querySelector('[role="listbox"]')!.nextElementSibling!)).toBe(true); // footer
    expect(press(input())).toBe(false); // caret placement and text selection still work
  });

  it('closes on Escape without changing the pair', async () => {
    const onChange = await render();
    await key('Escape');
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(container.querySelector('button[aria-haspopup]'));
  });

  it('closes on a click outside', async () => {
    const onChange = await render();
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps scroll position and DOM nodes when the markets list is rebuilt by a live update', async () => {
    const many = Array.from({ length: 120 }, (_, i) => `T${i}/USDC`);
    const draw = (markets: readonly string[], tick: number) =>
      act(async () =>
        root.render(
          <PairPicker
            markets={markets}
            value="T0/USDC"
            onChange={() => {}}
            venuesFor={() => [{ id: 'v', name: `V${tick}`, color: '#000' }]}
          />,
        ),
      );
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.textContent ?? '');
    };
    try {
      await draw(many, 0);
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-haspopup]')!.click());
      const list = container.querySelector<HTMLElement>('[role="listbox"]')!;
      const nodes = [...container.querySelectorAll('[role="option"]')];
      list.scrollTop = 900;
      scrolled.length = 0;
      await draw(many.slice(), 1); // new array identity, same content, new venue props
      await draw(many.slice(), 2);
      expect(container.querySelector('[role="listbox"]')).toBe(list);
      expect(list.scrollTop).toBe(900);
      expect([...container.querySelectorAll('[role="option"]')].every((n, i) => n === nodes[i])).toBe(true);
      expect(scrolled).toEqual([]);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });
});
