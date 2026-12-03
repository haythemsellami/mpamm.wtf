<!-- For a NEW VENUE, fill in both sections below (guide: docs/venues.md).
     For any other change, delete the venue section and describe the change. -->

## What

<!-- One paragraph: what this PR adds/changes and why. -->

---

## New venue

**About the venue** (helps review go fast):

- How the venue qualifies as a **propAMM**: who sets the price (the maker/oracle mechanism), and its structure (oracle-anchored AMM / vault-quoted order book / JIT vault). Passive curve DEXes and raw CLOBs are out of scope:
- Who runs the quoting keeper (and who pays for quote updates):
- Docs / audits / contract source:

**Checklist** (from [docs/venues.md](../docs/venues.md); reviewers apply this):

- [ ] One module in `service/crates/venues/src/` + one line in `all()` (+ `shared/registry.json` pair/token entries if adding markets); **no core edits**
- [ ] `meta`: unique kebab-case `id`, both theme colours (distinct + colour-blind safe against the existing palette), `since_utc` = the real first-activity day, `history_from_utc` set
- [ ] Only **registered pairs** emitted; **deterministic trade ids** (`venue-txHash-logIndex`, block-level log index)
- [ ] `decode` is pure (no chain reads); `NotReady` until discovery resolves what `watch` and `decode` need; `discover` **merges**, never replaces
- [ ] Every quote read pinned to the block hash with explicit gas; an outage of every leg is an error
- [ ] `gas_sources` declared, or omitted with a comment saying who pays for quote updates and why it isn't the venue
- [ ] Fees read **on-chain**, not hardcoded from docs
- [ ] Units hand-verified against a real trade (link the tx and show the math):
- [ ] Fixture tests added (`service/crates/venues/tests/<venue>.rs`: real recorded logs, no network)
- [ ] `cargo test --workspace`, fmt and clippy (`service/scripts/cargo-linux.sh`) green
- [ ] While the TypeScript service still serves production: the same venue added there too, and `mpamm-tools decode-range` / `quote-at` identical to it on the same blocks
- [ ] `mpamm-tools verify-venue --venue <id>` output pasted below

<details>
<summary>verify-venue output</summary>

```
(paste here)
```

</details>
