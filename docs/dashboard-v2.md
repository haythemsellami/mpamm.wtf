# Dashboard v2

The dashboard is being rebuilt to the design in [`design/`](../design/) (start at `Ticket.dc.html`): Standard, the default view, and Pro, the dense one, each on desktop and phone, light and dark.

It lives in `web/src/v2/` and is what `main` builds and serves. v1's header, tour and other tabs are deleted; [`358bf84`](https://github.com/haythemsellami/mpamm.wtf/tree/358bf842c4dfa3a47e6b72260f49b795281e0049/web/src) is the last commit on `main` with all of v1, for anything the list below brings back. Each step is its own PR into `main`. **No release is cut and nothing is deployed until every step is merged and tested.**

| Step | State |
| --- | --- |
| The design | Done (#241) |
| Shared parts: tokens, fonts, header, phone navigation, view and theme switches | Done |
| Volume | Done |
| Leaderboard | Done |
| Markouts | Done |
| Execution | Next |
| v2 in place of v1 for everyone | Done |
| The rest of v1 deleted, and the features listed below decided | |

Until Execution is built, v1's tab shows inside the new header.

## Decisions

- **The design wins.** Where v1 has something the design doesn't, v2 leaves it out and the list below records it.
- **Pro Execution's market list** shows the markets that are quoted, grouped by asset, with the search box over all of them. The design's 14 hand-grouped markets are a sample of the registry's 182.
- **Two things the design doesn't draw stay.** The source link is the AGPL's offer to visitors. A line under the header says when the feed is stalled or reconnecting, or when trades trail the chain: "Live" would be false then.

## In v1, not in the design

To be decided one by one before the release: keep, move or drop.

**Everywhere**

- The first-visit tour. Its text and recordings show v1.
- Keys 1 to 4 to change tab.
- The MON price, the UTC clock, the network badge and the RPC status chip in the header, and the dot for the block's commit state.
- The "what do these fields mean" legends on Markouts and Leaderboard.

**Execution**

- The venue picker, which also turns on the baselines that are off by default (Uniswap v4). The design draws Uniswap v4 as if it were always on.
- On the quote chart: pan, zoom, reading past quotes under the pointer, the best bid and ask line, full screen and the pop-out window.
- Greying a venue that missed the newest block, with how many blocks late it is ([Render rules](architecture.md#render-rules)).
- The notes on how a pair's reference is built (wrapped assets, stable crosses, thin books), and the hint about which sizes a venue can fill.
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
