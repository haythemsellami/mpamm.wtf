// BTR pool event decoders (lp-nav-events.ts) on recorded Monad mainnet logs
// (fixtures/lp-nav-events.json). The decoders are what the LP PnL walk reads.
import { readFileSync } from 'node:fs';
import { decodeEventLog, encodeEventTopics } from 'viem';
import { describe, expect, it } from 'vitest';
import { createBtrAdapter } from '../venues/btr.js';
import { BTR_LP_EVENTS, BTR_LP_REASON, decodeBtrIndexUpdated, decodeBtrSwapLpFee } from '../lp-nav-events.js';

const FX = JSON.parse(readFileSync(new URL('./fixtures/lp-nav-events.json', import.meta.url), 'utf8'));
const USDC = '0x754704bc059f8c67012fed69bc8a327a5aafb603';
const WETH = '0xee8c0e9f1bffb4eb878d8f15f368a02a35481242';
const TOKEN_0BB150 = '0x0bb150dfa86ea5d7742f07fefcd8e8eda81d64ef';

/** a raw log as the core hands it to decode(): viem-decoded args, bigint block, numeric index. */
const asCoreLog = (raw: any) => ({
  ...raw,
  blockNumber: BigInt(raw.blockNumber),
  logIndex: Number(raw.logIndex),
  ...(decodeEventLog({ abi: BTR_LP_EVENTS as any, data: raw.data, topics: raw.topics }) as any),
});
const POOL = FX.swapsUsdcOut[0].address.toLowerCase();

describe('BTR LP event decode', () => {
  it('decodes an IndexUpdated YIELD credit to the verified post-event index and liabilities', () => {
    const ev = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[0]));
    expect(ev).toMatchObject({ kind: 'index', pool: FX.indexUpdated[0].address.toLowerCase(), token: WETH, blockNumber: 123113426, reason: BTR_LP_REASON.YIELD });
    expect(ev!.index).toBe(1000037733599353986n);
    expect(ev!.liabilities).toBe(9961125393863161462n);
  });

  it('decodes an IndexUpdated WRITEDOWN', () => {
    const ev = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[1]));
    expect(ev).toMatchObject({ token: TOKEN_0BB150, reason: BTR_LP_REASON.WRITEDOWN, lpFee: 0n });
    expect(ev!.index).toBe(1000073078592700810n);
    expect(ev!.liabilities).toBe(4822585384n);
  });

  it('decodes a Swapped as the LP fee, protocol fee, coverage toll and post-swap index of its OUT leg', () => {
    const ev = decodeBtrSwapLpFee(asCoreLog(FX.swapsUsdcOut[0]));
    expect(ev).toMatchObject({ kind: 'swap', pool: POOL, token: USDC, blockNumber: 128766470, reason: null });
    expect(ev!.lpFee).toBe(7698n);
    expect(ev!.protoFee).toBeGreaterThan(0n);
    expect(ev!.covToll).toBeGreaterThan(0n);
  });

  it('rejects a log that is not the event it claims to be', () => {
    expect(decodeBtrIndexUpdated(asCoreLog(FX.swapsUsdcOut[0]))).toBeNull();
    expect(decodeBtrSwapLpFee(asCoreLog(FX.indexUpdated[0]))).toBeNull();
    expect(decodeBtrIndexUpdated({ eventName: 'IndexUpdated' })).toBeNull();
  });

  it('keeps the event signatures this module reads identical to the adapter source', () => {
    const adapterEvents = createBtrAdapter().logSources()[0].events as any[];
    const swapped = adapterEvents.find((e) => e.name === 'Swapped');
    expect(encodeEventTopics({ abi: [swapped] as any, eventName: 'Swapped' })[0])
      .toBe(encodeEventTopics({ abi: BTR_LP_EVENTS as any, eventName: 'Swapped' })[0]);
  });
});
