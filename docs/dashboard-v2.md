# Dashboard v2

The dashboard was rebuilt to the design in [`design/`](../design/) (start at `Ticket.dc.html`): Standard, the default view, and Pro, the dense one, each on desktop and phone, light and dark. v2.1.0, released on 2026-12-28, is the first release with it.

It lives in `web/src/v2/`. v1's pages are deleted; [`358bf84`](https://github.com/haythemsellami/mpamm.wtf/tree/358bf842c4dfa3a47e6b72260f49b795281e0049/web/src) is the last commit on `main` with all of v1, for anything the list below brings back.

## Decisions

- **The design wins.** Where v1 has something the design doesn't, v2 leaves it out and the list below records it.
- **Execution offers only the markets a propAMM quotes**, in Standard's pickers and Pro's list: about 110 of the registry's 182 on 2026-12-27. It reads every market's $1k quotes from REST, every minute, or every 15 seconds where it needs their prices: for a pair priced in another token, and for Pro's list when the stream doesn't carry the spreads (a service from before the topic, or a dropped connection). Otherwise Pro's list follows the stream's `spreads` topic, about once a second. A market seen quoted stays on offer until the page is reloaded, as some skip a few seconds at a time.
- **Uniswap v4 is always shown**, as the design draws it. v1 kept it off until asked. Each Execution tab now streams its row with every block.
- **Charts fit their scale to the quotes.** The design's fixed ±42 bps suits MON/USDC, not a stablecoin pair or a stock token.
- **Volume runs to the latest block.** Every period ends with today, whose bar is paler until the day is over. Comparisons with the period before count full days only.
- **Trade times are on the viewer's clock; Volume's days are UTC.** The service keeps history from before 2026-10-27 only as a total per UTC day, so those bars can't be cut at a local midnight. The page says when a UTC day starts on the viewer's clock.
- **The Leaderboard ranks 5 seconds after each trade.** The design ranks at the trade itself, where a venue can look ahead just before the price moves against it: over the 30 days to 2026-12-28, two venues were ahead at once and behind 5 seconds later. Pro opens there too, so both views rank the same way, and offers the trade itself and the later moments.
- **Latest, on Markouts, lists every new trade of $100 or more.** The design leaves out one with no market price to compare; here it shows a dash, as does one too new for the moment picked. The totals still leave them out.
- **No list of the venues that aren't quoting.** The design has one in both views; Execution shows only who quotes.
- **Two things the design doesn't draw stay.** The source link is the AGPL's offer to visitors. A line under the header says when the feed is stalled or reconnecting, or when trades trail the chain: "Live" would be false then.
- **A tour opens over the page on each visit until its box is ticked** (`web/src/v2/Tour.tsx`), which the design doesn't draw. It has its own `localStorage` key, so those who dismissed v1's see it once more. Its pictures (`web/src/v2/tour/`) are captures of the real pages from 2026-12-29, per view, theme and screen: retake them when a page changes enough to look different.

## In v1, not in the design

Left out of the redesign's first release (decided 2026-12-27). Some may come back later, decided one by one.

**Everywhere**

- Keys 1 to 4 to change tab.
- The MON price, the UTC clock, the network badge and the RPC status chip in the header, and the dot for the block's commit state.
- The "what do these fields mean" legends on Markouts and Leaderboard.

**Execution**

- The venue picker, to hide venues from the charts and tables.
- On the quote chart: pan, zoom, reading past quotes under the pointer, the best bid and ask line, full screen and the pop-out window.
- How many blocks late a greyed venue is. Pro greys it, and Standard, which reads the depth curves, doesn't mark it.
- The longer notes on how a pair's reference is built: wrapped assets that assume parity, and the thin AUSD book behind the stablecoin pairs. Standard keeps one sentence on the fee and the conversion; Pro and phones have none.
- Which other sizes a venue can fill, when it has no quote at the chosen one.
- P25, P75, average, deviation and sample count in the spread statistics.
- Depth from $100k to $1M. Standard's slider ends at $31,623.

**Volume**

- Custom date ranges, and dragging the overview to choose a window.
- A period and bar size of its own for each chart.
- Hiding venues in the gas chart alone, and the number of quote updates.

**Markouts**

- Links from a trade to the explorer. The design shows the transaction hash as text.
- Filters that search the last 24 hours on the service. v2 filters the trades it has loaded, and "Load older" fetches 250 more.
- The $10k, $100k and $500k size filters. The design has $100 and $1k.
- The rows-per-page choice, and the ≈ mark on pairs with an indicative reference.

**Leaderboard**

- Links from a trade to the explorer, and its block, age, recipient and token amounts. Pointing at a trade shows its venue, time and hash.
- P5, P25, P75 and P95 for every row at once. The design draws them as a box and prints them for the selected row.
- The choice of how many top trades to list.
- Reading the markout curve's values under the pointer.
