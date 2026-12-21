//! The service's own event model: the few fields it needs from each ring
//! event, copied out of shared memory. Nothing here depends on the SDK, so
//! block assembly and everything downstream builds and tests on any platform;
//! only `sdk.rs` (Linux) reads the ring itself.

/// A 32-byte hash or id.
pub type B32 = [u8; 32];
/// A 20-byte account address.
pub type Addr = [u8; 20];

/// `BLOCK_START`: a proposal begins executing. Before finalization a block is
/// known by `id`; `number` is the height it will have if it wins.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockStart {
    pub id: B32,
    pub number: u64,
    pub round: u64,
    pub epoch: u64,
    /// When the proposer proposed it, on the proposer's clock (ns since 1970).
    pub proposal_ns: u128,
    /// The proposer's key, SEC1-compressed.
    pub author: [u8; 33],
    /// Ethereum hash of the parent block: links a height to the one below it
    /// when a finalization event was lost.
    pub parent_hash: B32,
    /// Block timestamp, seconds.
    pub timestamp: u64,
    pub base_fee: u128,
    pub gas_limit: u64,
    pub txn_count: u32,
    /// Fee recipient: what `COINBASE` reads.
    pub beneficiary: Addr,
    /// What `PREVRANDAO` reads.
    pub prev_randao: B32,
    /// Not a ring field: the generation of the watch set the reader copied
    /// this block's events with, stamped as it read the `BLOCK_START` (the
    /// set is swapped only there, so one block sees one set).
    pub watch_gen: u64,
}

impl BlockStart {
    /// What the block's execution environment exposes to contracts.
    pub fn env(&self) -> BlockEnv {
        BlockEnv {
            number: self.number,
            timestamp: self.timestamp,
            beneficiary: self.beneficiary,
            prev_randao: self.prev_randao,
            base_fee: self.base_fee,
            gas_limit: self.gas_limit,
        }
    }
}

/// A block's execution environment: what `NUMBER`, `TIMESTAMP`, `COINBASE`,
/// `PREVRANDAO`, `BASEFEE` and `GASLIMIT` read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BlockEnv {
    pub number: u64,
    pub timestamp: u64,
    pub beneficiary: Addr,
    pub prev_randao: B32,
    pub base_fee: u128,
    pub gas_limit: u64,
}

/// Where a state access sits in its block's canonical order. Monad executes
/// transactions in parallel and records their accesses as each one commits,
/// so the ring's order is not the block's: sorting by this key is. Within
/// one context (the block prologue, a transaction, the epilogue) an access is
/// numbered by its account's index in the access list and its own index.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct AccessAt {
    /// 0 block prologue, 1 transaction, 2 block epilogue (`access_context`).
    pub context: u8,
    /// The transaction's index; `None` in the prologue and the epilogue.
    pub txn: Option<u32>,
    pub account: u32,
    pub index: u32,
}

impl AccessAt {
    /// `access_context` values (`MONAD_ACCT_ACCESS_*`).
    pub const PROLOGUE: u8 = 0;
    pub const TRANSACTION: u8 = 1;
    pub const EPILOGUE: u8 = 2;
}

/// `STORAGE_ACCESS` that changed a persistent slot (reads, transient storage
/// and writes a transaction undid are not copied). `start` is the value the
/// context found, `end` the one it left.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageWrite {
    pub at: AccessAt,
    pub address: Addr,
    pub key: B32,
    pub start: B32,
    pub end: B32,
}

/// `ACCOUNT_ACCESS` of a watched account, read or written: its state as the
/// context found it and what the context changed. The ring reports no code
/// change: a code hash that differs from the mirror's, an authorization, or
/// a creation (a dead prestate whose nonce changed) is how one is seen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountChange {
    pub at: AccessAt,
    pub address: Addr,
    pub prestate_nonce: u64,
    /// Big-endian.
    pub prestate_balance: B32,
    pub code_hash: B32,
    /// The new balance (big-endian), when the context changed it.
    pub balance: Option<B32>,
    /// The new nonce, when the context changed it.
    pub nonce: Option<u64>,
}

/// `TXN_AUTH_LIST_ENTRY` whose signature recovered to a watched account: an
/// EIP-7702 authorization that may set (or clear) code on `authority`. The
/// ring doesn't say whether it applied (its nonce or chain id may skip it),
/// and no account event reports code, so the authority's code is unknown
/// after the transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Authorization {
    pub txn_index: u32,
    pub index: u32,
    pub authority: Addr,
    pub delegate: Addr,
}

/// Every watched state change of one block, in canonical order once the
/// block has ended: applying them in order leaves each slot and account as
/// the block did (the last writer in block order wins).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StateDiff {
    pub storage: Vec<StorageWrite>,
    pub accounts: Vec<AccountChange>,
    pub authorizations: Vec<Authorization>,
}

impl StateDiff {
    pub fn is_empty(&self) -> bool {
        self.storage.is_empty() && self.accounts.is_empty() && self.authorizations.is_empty()
    }
}

/// `TXN_HEADER_START` for one transaction. `input` is copied only for
/// transactions sent to a watched address (gas destinations, call rules and
/// relays).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxnHeader {
    pub index: u32,
    pub hash: B32,
    pub sender: Addr,
    /// `None` for a contract creation.
    pub to: Option<Addr>,
    /// EIP-2718 type: 0 legacy, 1 access list, 2 EIP-1559, 3 blob, 4 EIP-7702.
    pub kind: u8,
    pub gas_limit: u64,
    /// `gasPrice` for types 0 and 1, the fee cap otherwise.
    pub max_fee_per_gas: u128,
    pub max_priority_fee_per_gas: u128,
    pub input: Vec<u8>,
}

/// `TXN_EVM_OUTPUT`: the receipt of one transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TxnOutput {
    pub index: u32,
    pub status: bool,
    pub log_count: u32,
    pub gas_used: u64,
}

/// `TXN_LOG` from a watched (address, topic0).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Log {
    pub txn_index: u32,
    /// The ring's index counts within the transaction; the block-level index
    /// (what RPC calls `logIndex`) is computed at `BLOCK_END`.
    pub index_in_txn: u32,
    pub address: Addr,
    pub topics: Vec<B32>,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    BlockStart(Box<BlockStart>),
    /// The proposal is invalid; it produces no `BLOCK_END`.
    BlockReject,
    BlockEnd {
        hash: B32,
        gas_used: u64,
    },
    Qc {
        id: B32,
        number: u64,
    },
    Finalized {
        id: B32,
        number: u64,
    },
    Verified {
        number: u64,
    },
    TxnHeader(Box<TxnHeader>),
    TxnReject {
        index: u32,
    },
    TxnOutput(TxnOutput),
    Log(Box<Log>),
    Storage(Box<StorageWrite>),
    Account(Box<AccountChange>),
    Authorization(Box<Authorization>),
    /// The writer could not record an event in full: the block being
    /// executed is incomplete and must be read over RPC instead.
    RecordError,
}

/// Lower-case hex without a prefix.
pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(DIGITS[(b >> 4) as usize] as char);
        s.push(DIGITS[(b & 15) as usize] as char);
    }
    s
}
