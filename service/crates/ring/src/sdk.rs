//! Reading the node's ring with the execution-event SDK (Linux only).
//!
//! The SDK's zero-copy filter takes a plain `fn`, so the watch set reaches it
//! through a thread-local set by the reader thread (`set_watch`). The filter
//! runs while the payload may still be overwritten; the SDK discards the copy
//! (`Expired`) if that happened, so nothing half-read leaves this module.
//!
//! A state access's transaction index is not in its payload: the descriptor's
//! flow tags carry it (and the account's index in the access list), so the
//! filter reads the raw descriptor info as well as the payload.

use std::{
    cell::RefCell,
    ffi::CStr,
    io::Read,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use arc_swap::ArcSwap;
use monad_event_ring::{
    DecodedEventRing, EventDecoder, EventDescriptorInfo, EventNextResult, EventPayloadResult, EventReader,
    EventRingPath,
};
use monad_exec_events::{
    ffi::{self, monad_c_uint256_ne},
    ExecEventDecoder, ExecEventReaderExt, ExecEventRef, ExecEventRing, ExecEventType,
};

use crate::{
    event::{AccessAt, AccountChange, Authorization, BlockStart, Event, Log, StorageWrite, TxnHeader, TxnOutput, B32},
    watch::WatchSet,
};

/// A reader over the execution ring.
pub type Reader<'ring> = EventReader<'ring, ExecEventDecoder>;

/// Where `monad-execution --exec-event-ring` writes by default.
pub const DEFAULT_RING: &str = "/var/lib/hugetlbfs/user/monad/pagesize-2MB/event-rings/monad-exec-events";

thread_local! {
    static WATCH: RefCell<Arc<WatchSet>> = RefCell::new(Arc::new(WatchSet::default()));
}

/// Sets what this thread's reads copy out of the ring, from the next event.
/// A live reader swaps it only at a `BLOCK_START` ([`poll_watched`]).
pub fn set_watch(watch: Arc<WatchSet>) {
    WATCH.with(|w| *w.borrow_mut() = watch);
}

fn u128_of(x: &monad_c_uint256_ne) -> u128 {
    if x.limbs[2] != 0 || x.limbs[3] != 0 {
        return u128::MAX;
    }
    u128::from(x.limbs[0]) | (u128::from(x.limbs[1]) << 64)
}

/// A native-endian uint256 (least significant limb first) as 32 big-endian
/// bytes.
fn be_of(x: &monad_c_uint256_ne) -> B32 {
    let mut out = [0u8; 32];
    for (i, limb) in x.limbs.iter().rev().enumerate() {
        out[8 * i..8 * i + 8].copy_from_slice(&limb.to_be_bytes());
    }
    out
}

/// An index that doesn't fit is out of every block's range: the tracker
/// marks its block incomplete rather than the event being dropped.
fn index(i: impl TryInto<u32>) -> u32 {
    i.try_into().unwrap_or(u32::MAX)
}

fn pick(info: EventDescriptorInfo<ExecEventDecoder>, bytes: &[u8]) -> Option<Event> {
    let txn = info.flow_info.txn_idx.map(index);
    let account = index(info.flow_info.account_idx);
    match ExecEventDecoder::raw_to_event_ref(info, bytes) {
        ExecEventRef::BlockStart(s) => {
            let mut author = [0u8; 33];
            author[0] = 2 + (s.author.y_parity & 1);
            author[1..].copy_from_slice(&s.author.x.bytes);
            Some(Event::BlockStart(Box::new(BlockStart {
                id: s.block_tag.id.bytes,
                number: s.block_tag.block_number,
                round: s.round,
                epoch: s.epoch,
                // bindgen may render __uint128_t as u128 or as [u64; 2]; both
                // are 16 little-endian bytes on x86_64.
                proposal_ns: unsafe { std::mem::transmute_copy::<_, u128>(&s.proposal_epoch_nanos) },
                author,
                parent_hash: s.parent_eth_hash.bytes,
                timestamp: s.eth_block_input.timestamp,
                base_fee: u128_of(&s.eth_block_input.base_fee_per_gas),
                gas_limit: s.eth_block_input.gas_limit,
                txn_count: u32::try_from(s.eth_block_input.txn_count).unwrap_or(u32::MAX),
                beneficiary: s.eth_block_input.beneficiary.bytes,
                prev_randao: s.eth_block_input.prev_randao.bytes,
                watch_gen: WATCH.with(|w| w.borrow().watch_gen),
            })))
        }
        // A write the transaction kept (reverted writes never set
        // `modified`), to a watched slot; reads and transient storage are
        // skipped before anything is copied.
        ExecEventRef::StorageAccess(s) => {
            if !s.modified || s.transient || !WATCH.with(|w| w.borrow().wants_slot(&s.address.bytes, &s.key.bytes)) {
                return None;
            }
            Some(Event::Storage(Box::new(StorageWrite {
                at: AccessAt { context: s.access_context, txn, account, index: s.index },
                address: s.address.bytes,
                key: s.key.bytes,
                start: s.start_value.bytes,
                end: s.end_value.bytes,
            })))
        }
        ExecEventRef::AccountAccess(a) => {
            if !WATCH.with(|w| w.borrow().wants_account(&a.address.bytes)) {
                return None;
            }
            Some(Event::Account(Box::new(AccountChange {
                at: AccessAt { context: a.access_context, txn, account: a.index, index: 0 },
                address: a.address.bytes,
                prestate_nonce: a.prestate.nonce,
                prestate_balance: be_of(&a.prestate.balance),
                code_hash: a.prestate.code_hash.bytes,
                balance: a.is_balance_modified.then(|| be_of(&a.modified_balance)),
                nonce: a.is_nonce_modified.then_some(a.modified_nonce),
            })))
        }
        // A signature that didn't recover authorizes nothing.
        ExecEventRef::TxnAuthListEntry { txn_index, txn_auth_list_entry: e } => {
            if !e.is_valid_authority || !WATCH.with(|w| w.borrow().wants_account(&e.authority.bytes)) {
                return None;
            }
            Some(Event::Authorization(Box::new(Authorization {
                txn_index: index(txn_index),
                index: e.index,
                authority: e.authority.bytes,
                delegate: e.entry.address.bytes,
            })))
        }
        ExecEventRef::BlockReject(_) => Some(Event::BlockReject),
        ExecEventRef::BlockEnd(e) => {
            Some(Event::BlockEnd { hash: e.eth_block_hash.bytes, gas_used: e.exec_output.gas_used })
        }
        ExecEventRef::BlockQC(q) => Some(Event::Qc { id: q.block_tag.id.bytes, number: q.block_tag.block_number }),
        ExecEventRef::BlockFinalized(f) => Some(Event::Finalized { id: f.id.bytes, number: f.block_number }),
        ExecEventRef::BlockVerified(v) => Some(Event::Verified { number: v.block_number }),
        ExecEventRef::TxnHeaderStart { txn_index, txn_header_start: h, data_bytes, .. } => WATCH.with(|w| {
            let w = w.borrow();
            if !w.txn_headers {
                return None;
            }
            let to = (!h.txn_header.is_contract_creation).then_some(h.txn_header.to.bytes);
            Some(Event::TxnHeader(Box::new(TxnHeader {
                index: u32::try_from(txn_index).ok()?,
                hash: h.txn_hash.bytes,
                sender: h.sender.bytes,
                to,
                kind: h.txn_header.txn_type,
                gas_limit: h.txn_header.gas_limit,
                max_fee_per_gas: u128_of(&h.txn_header.max_fee_per_gas),
                max_priority_fee_per_gas: u128_of(&h.txn_header.max_priority_fee_per_gas),
                input: if w.wants_input(to.as_ref()) { data_bytes.to_vec() } else { Vec::new() },
            })))
        }),
        ExecEventRef::TxnReject { txn_index, .. } => Some(Event::TxnReject { index: u32::try_from(txn_index).ok()? }),
        ExecEventRef::TxnEvmOutput { txn_index, output } => Some(Event::TxnOutput(TxnOutput {
            index: u32::try_from(txn_index).ok()?,
            status: output.receipt.status,
            log_count: output.receipt.log_count,
            gas_used: output.receipt.gas_used,
        })),
        ExecEventRef::TxnLog { txn_index, txn_log, topic_bytes, data_bytes } => {
            let topic0: Option<&B32> = topic_bytes.get(..32).and_then(|t| t.try_into().ok());
            if !WATCH.with(|w| w.borrow().wants_log(&txn_log.address.bytes, topic0)) {
                return None;
            }
            let topics = topic_bytes.as_chunks::<32>().0.to_vec();
            Some(Event::Log(Box::new(Log {
                txn_index: u32::try_from(txn_index).ok()?,
                index_in_txn: txn_log.index,
                address: txn_log.address.bytes,
                topics,
                data: data_bytes.to_vec(),
            })))
        }
        ExecEventRef::RecordError(_) => Some(Event::RecordError),
        _ => None,
    }
}

/// One step of the reader.
#[derive(Debug)]
pub enum Polled {
    /// A watched event, with its sequence number and this host's record time.
    Event { seqno: u64, t_ns: u64, event: Event },
    /// An event the watch set skips.
    Skipped { seqno: u64 },
    /// The reader fell behind the writer: events were lost. The reader has
    /// been reset to the newest event.
    Gap,
    /// A payload was overwritten while it was being read: the same as a gap.
    Expired { seqno: u64 },
    /// Nothing new yet.
    Idle,
}

/// Reads the next event. On a gap or an expired payload the reader is reset
/// to the writer's newest event and the caller must treat in-flight state as
/// incomplete.
pub fn poll(reader: &mut Reader<'_>) -> Polled {
    poll_with(reader, || {})
}

/// [`poll`] following a published watch set: a set published since
/// `applied` takes effect just before the next `BLOCK_START` is read, never
/// mid-block, so every block is copied with one set and carries its
/// generation. A block copied with a smaller set than a publisher needed is
/// recognisable by that generation alone.
pub fn poll_watched(reader: &mut Reader<'_>, watch: &ArcSwap<WatchSet>, applied: &mut Arc<WatchSet>) -> Polled {
    poll_with(reader, || {
        let current = watch.load();
        if !Arc::ptr_eq(&current, applied) {
            *applied = Arc::clone(&current);
            set_watch(Arc::clone(applied));
        }
    })
}

/// `BLOCK_START`'s event type, from the SDK's metadata table (indexed by
/// type, naming each): the SDK keeps the constant itself private.
fn block_start_type() -> u16 {
    static TYPE: OnceLock<u16> = OnceLock::new();
    *TYPE.get_or_init(|| {
        (0..ffi::MONAD_EXEC_EVENT_COUNT)
            // SAFETY: the table has MONAD_EXEC_EVENT_COUNT entries, each with a static C string.
            .find(|&t| {
                unsafe { CStr::from_ptr(ffi::g_monad_exec_event_metadata[t].c_name) }.to_bytes() == b"BLOCK_START"
            })
            .and_then(|t| u16::try_from(t).ok())
            .expect("the SDK's event metadata names BLOCK_START")
    })
}

fn poll_with(reader: &mut Reader<'_>, at_block_start: impl FnOnce()) -> Polled {
    match reader.next_descriptor() {
        EventNextResult::Gap => {
            reader.reset();
            Polled::Gap
        }
        EventNextResult::NotReady => Polled::Idle,
        EventNextResult::Ready(desc) => {
            let info = desc.info();
            if info.event_type == block_start_type() {
                at_block_start();
            }
            match desc.try_filter_map_raw(pick) {
                EventPayloadResult::Expired => {
                    reader.reset();
                    Polled::Expired { seqno: info.seqno }
                }
                EventPayloadResult::Ready(Some(event)) => {
                    Polled::Event { seqno: info.seqno, t_ns: info.record_epoch_nanos, event }
                }
                EventPayloadResult::Ready(None) => Polled::Skipped { seqno: info.seqno },
            }
        }
    }
}

/// An open ring and the identity of the file it maps, so a node restart that
/// recreates the file is noticed.
pub struct Ring {
    pub path: EventRingPath,
    pub ring: ExecEventRing,
    pub file: PathBuf,
    inode: u64,
}

impl Ring {
    pub fn open(file: &Path) -> Result<Self, String> {
        let path = EventRingPath::resolve(file)?;
        let ring = ExecEventRing::new(&path)?;
        let inode = std::fs::metadata(file).map(|m| m.ino()).map_err(|e| format!("stat {}: {e}", file.display()))?;
        Ok(Self { path, ring, file: file.to_path_buf(), inode })
    }

    /// Whether the file at the ring's path is no longer the one mapped (the
    /// node recreated it, or it is gone).
    pub fn replaced(&self) -> bool {
        std::fs::metadata(&self.file).map(|m| m.ino() != self.inode).unwrap_or(true)
    }

    /// A reader at the start of the newest block (a live reader begins at the
    /// newest event, usually mid-block).
    pub fn reader_at_newest_block(&self) -> Reader<'_> {
        let mut reader = self.ring.create_reader();
        reader.consensus_prev(Some(ExecEventType::BlockStart));
        reader
    }

    /// A reader positioned to replay from before `height`: at the latest
    /// `BLOCK_START` three heights below, which precedes every proposal at
    /// `height` (heights below a final one are never re-proposed). `None` if
    /// that block has left the ring.
    pub fn reader_before(&self, height: u64) -> Option<Reader<'_>> {
        let mut reader = self.ring.create_reader();
        reader.block_number_prev(height.saturating_sub(3), Some(ExecEventType::BlockStart))?;
        Some(reader)
    }

    /// A reader at the oldest `BLOCK_START` still in the ring.
    pub fn reader_at_oldest(&self, newest: u64) -> Option<(Reader<'_>, u64)> {
        let (oldest, _) = self.oldest_block(newest)?;
        let mut reader = self.ring.create_reader();
        reader.block_number_prev(oldest, Some(ExecEventType::BlockStart))?;
        Some((reader, oldest))
    }

    /// The number of the newest block that has started executing.
    pub fn newest_block(&self) -> Option<u64> {
        let mut reader = self.ring.create_reader();
        let desc = reader.consensus_prev(Some(ExecEventType::BlockStart))?;
        match desc.try_filter_map_raw(pick) {
            EventPayloadResult::Ready(Some(Event::BlockStart(s))) => Some(s.number),
            _ => None,
        }
    }

    /// The oldest block whose `BLOCK_START` is still in the ring and its
    /// record time, by binary search (absent below it, present above).
    pub fn oldest_block(&self, newest: u64) -> Option<(u64, u64)> {
        let probe = |n: u64| -> Option<u64> {
            let mut reader = self.ring.create_reader();
            reader.block_number_prev(n, Some(ExecEventType::BlockStart)).map(|d| d.info().record_epoch_nanos)
        };
        let mut hi = newest;
        let mut hi_ns = probe(hi)?;
        let mut lo = newest.saturating_sub(4_000_000);
        if let Some(ns) = probe(lo) {
            return Some((lo, ns));
        }
        while hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            match probe(mid) {
                Some(ns) => {
                    hi = mid;
                    hi_ns = ns;
                }
                None => lo = mid,
            }
        }
        Some((hi, hi_ns))
    }

    /// The ring header's fixed fields: capacity, payload buffer size and the
    /// writer's last sequence number.
    pub fn header(&self) -> Option<Header> {
        read_header(&self.path)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Header {
    pub descriptor_capacity: u64,
    pub payload_buf_bytes: u64,
    pub last_seqno: u64,
}

/// The header layout (category/core/event/event_ring.h): magic[6], content
/// type u16, schema hash[32], then descriptor capacity, payload buffer size
/// and context size (u64 each), then the writer's control block, 64-byte
/// aligned, whose first field is the last allocated sequence number.
fn read_header(path: &EventRingPath) -> Option<Header> {
    let mut buf = [0u8; 72];
    path.open().ok()?.read_exact(&mut buf).ok()?;
    if &buf[0..4] != b"RING" {
        return None;
    }
    let u64_at = |o: usize| u64::from_le_bytes(buf[o..o + 8].try_into().unwrap());
    Some(Header { descriptor_capacity: u64_at(40), payload_buf_bytes: u64_at(48), last_seqno: u64_at(64) })
}
