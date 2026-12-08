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
 * A swap sees the legs as they stood when it executed. The block's end state is
 * not that: a `LegsRetiered` later in the same block has already moved the ids.
 * So a swap reads storage at block−1 (the block's start state) and applies, in
 * log order, the retiers logged before it in the same block (`retiered`). An
 * exact (pool, block, id) key is always valid for a read, so nothing is served
 * across blocks, and a replay's older block cannot answer for the live tail.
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

/**
 * A leg read that can never succeed on retry: the id is outside the v14 layout,
 * the pool is not on layout 14 at that block, or the leg is empty. The caller
 * skips that log with a note. Any other error is transient (an RPC failure) and
 * holds the cursor.
 */
export class BtrLegPermanent extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BtrLegPermanent';
  }
}

/** The storage slot holding leg `id`'s token address (low 160 bits). */
export function legTokenSlot(id: number): bigint {
  if (!Number.isInteger(id) || id < 0 || id >= LEG_MAX) throw new BtrLegPermanent(`BTR leg id ${id} is outside the v14 layout`);
  const base = id < 12 ? S_HOT_LEGS + 4n * BigInt(id)
    : id < 44 ? S_WARM_A + 4n * BigInt(id - 12)
      : S_WARM_B + 4n * BigInt(id - 44);
  return base + LO_TOK;
}

const hex = (n: bigint) => `0x${n.toString(16)}` as const;
const key = (pool: string, block: bigint, id: number) => `${pool.toLowerCase()}:${block}:${id}`;

export class BtrLegResolver {
  /** storage reads by (pool, block read, id): a word at a block never changes */
  private readonly reads = new Map<string, `0x${string}`>();
  /** leg tokens after a LegsRetiered in the block being decoded, by (pool, block, id) */
  private readonly moved = new Map<string, `0x${string}`>();

  /**
   * A LegsRetiered at `block`: its args carry the PRE-move tokens (PoolMigratorV14
   * adminRetier reads them before MG.retier), so after it idA holds tokenB and
   * idB holds tokenA.
   */
  retiered(pool: string, block: bigint, idA: number, idB: number, tokenA: string, tokenB: string): void {
    this.moved.set(key(pool, block, idA), tokenB.toLowerCase() as `0x${string}`);
    this.moved.set(key(pool, block, idB), tokenA.toLowerCase() as `0x${string}`);
  }

  /**
   * The token leg `id` holds for a swap at `block`, given the retiers already
   * applied to that block. Reads the block's start state (block−1), unless an
   * earlier retier in the same block moved the id.
   */
  async tokenAt(client: PublicClient, pool: `0x${string}`, id: number, block: bigint): Promise<`0x${string}`> {
    const moved = this.moved.get(key(pool, block, id));
    if (moved) return moved;
    return this.storageToken(client, pool, id, block - 1n);
  }

  private async storageToken(client: PublicClient, pool: `0x${string}`, id: number, readBlock: bigint): Promise<`0x${string}`> {
    const k = key(pool, readBlock, id);
    const hit = this.reads.get(k);
    if (hit) return hit;

    const slot = legTokenSlot(id);
    const tagWord = await client.getStorageAt({ address: pool, slot: hex(S_POOL_HOT), blockNumber: readBlock });
    if (!tagWord) throw new Error(`BTR ${pool} hot word unread at block ${readBlock}`);
    const tag = (BigInt(tagWord) >> PH_LAYOUT_TAG) & 0xffffffffn;
    if (tag !== LAYOUT_TAG) throw new BtrLegPermanent(`BTR ${pool} layout tag ${tag} at block ${readBlock}, not ${LAYOUT_TAG}: leg ${id} unreadable`);

    const word = await client.getStorageAt({ address: pool, slot: hex(slot), blockNumber: readBlock });
    if (!word) throw new Error(`BTR ${pool} leg ${id} token word unread at block ${readBlock}`);
    const addr = BigInt(word) & ADDR_MASK;
    if (addr === 0n) throw new BtrLegPermanent(`BTR ${pool} leg ${id} is empty at block ${readBlock}`);
    const token = `0x${addr.toString(16).padStart(40, '0')}` as `0x${string}`;

    this.reads.set(k, token);
    return token;
  }
}
