import type { PublicClient } from 'viem';

/**
 * BTR pool v14 names a swap's legs by id (`Swap14` w0 = sender | inId<<160 |
 * outId<<168 | spread<<176), not by token. The token behind an id is a word in
 * the pool's own storage, so it is read there, never from a table kept here.
 *
 * Layout: dex-evm src/libraries/LayoutV14Lib.sol (legBase, LO_TOK, S_POOL_HOT,
 * PH_LAYOUT_TAG). The BTR indexer reads the same words
 * (back/crates/indexer/src/leg_map.rs). A read is refused unless the pool reports
 * layout 14 at that block, so a v13 word is never taken for a token.
 *
 * An id moves only at `LegsRetiered` and a layout change at `StorageMigrated`.
 * Neither has fired on pool v2 (checked 2026-12-08: StorageMigrated only at the
 * v14 upgrade block). The caller calls forget() on both, in log order. A cached
 * read is served only for blocks at or after the block it was read at; an earlier
 * block is read again.
 */

/** LayoutV14Lib.LEG_MAX: ids run 0..63. */
const LEG_MAX = 64;
const S_HOT_LEGS = 45n;
const S_WARM_A = 128n;
const S_WARM_B = 256n;
/** TOKEN word offset inside a leg's 4-word record */
const LO_TOK = 3n;
/** the pool's hot word, which carries the layout tag */
const S_POOL_HOT = 5n;
const PH_LAYOUT_TAG = 112n;
const LAYOUT_TAG = 14n;
const ADDR_MASK = (1n << 160n) - 1n;

/** The storage slot holding leg `id`'s token address (low 160 bits). */
export function legTokenSlot(id: number): bigint {
  if (!Number.isInteger(id) || id < 0 || id >= LEG_MAX) throw new Error(`BTR leg id ${id} is outside the v14 layout`);
  const base = id < 12 ? S_HOT_LEGS + 4n * BigInt(id)
    : id < 44 ? S_WARM_A + 4n * BigInt(id - 12)
      : S_WARM_B + 4n * BigInt(id - 44);
  return base + LO_TOK;
}

const hex = (n: bigint) => `0x${n.toString(16)}` as const;

export class BtrLegResolver {
  private readonly known = new Map<string, { token: `0x${string}`; at: bigint }>();

  /** Drop everything learned for one pool (its legs may have moved). */
  forget(pool: string): void {
    const prefix = `${pool.toLowerCase()}:`;
    for (const k of this.known.keys()) if (k.startsWith(prefix)) this.known.delete(k);
  }

  /** The token of leg `id` as of `block`. Throws when the pool is not on layout 14
   *  there, or the leg is empty: the caller holds the cursor rather than guess. */
  async tokenOf(client: PublicClient, pool: `0x${string}`, id: number, block: bigint): Promise<`0x${string}`> {
    const key = `${pool.toLowerCase()}:${id}`;
    const hit = this.known.get(key);
    if (hit && block >= hit.at) return hit.token;

    const tagWord = await client.getStorageAt({ address: pool, slot: hex(S_POOL_HOT), blockNumber: block });
    if (!tagWord) throw new Error(`BTR ${pool} hot word unread at block ${block}`);
    const tag = (BigInt(tagWord) >> PH_LAYOUT_TAG) & 0xffffffffn;
    if (tag !== LAYOUT_TAG) throw new Error(`BTR ${pool} layout tag ${tag} at block ${block}, not ${LAYOUT_TAG}: leg ${id} unreadable`);

    const word = await client.getStorageAt({ address: pool, slot: hex(legTokenSlot(id)), blockNumber: block });
    if (!word) throw new Error(`BTR ${pool} leg ${id} token word unread at block ${block}`);
    const addr = BigInt(word) & ADDR_MASK;
    if (addr === 0n) throw new Error(`BTR ${pool} leg ${id} is empty at block ${block}`);
    const token = `0x${addr.toString(16).padStart(40, '0')}` as `0x${string}`;

    if (!hit || block > hit.at) this.known.set(key, { token, at: block });
    return token;
  }
}
