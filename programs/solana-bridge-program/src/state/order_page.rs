//! Raw byte schema for an append-only orders page (v2: bounded-size pages).
//!
//! A page is one PDA account capped at `PAGE_LEN`, grown incrementally by
//! exactly one entry's worth of bytes per append (see `ensure_page_len` in
//! `instructions/bridge.rs`) rather than allocated in full upfront. Orders
//! are fixed-size entries packed by byte offset. An order's location is the pair
//! (`page_index`, `in_page_offset`); pages fill sequentially and each page stores
//! its own `count`/`capacity`, so a reader walks pages by their self-described
//! counts rather than dividing a global counter by a constant capacity (which
//! would break the moment a future page uses a different entry size). We never
//! Borsh-deserialize the whole account — it is treated as a raw byte buffer with
//! the hand-rolled schema below, shared verbatim with the relayer.

/// 8-byte type tag written at the start of every page on creation.
pub const PAGE_DISCRIMINATOR: [u8; 8] = *b"ORDRPAGE";

// ---- header (little-endian) ----
//   [0..8]    discriminator
//   [8..12]   count      : u32   (entries written in THIS page == in-page offset cursor)
//   [12..16]  capacity   : u32   (max entries THIS page can hold — self-describing)
//   [16..18]  entry_len  : u16   (bytes per entry on THIS page — self-describing)
// The page index is NOT stored: it is implied by the PDA seed. `capacity` and
// `entry_len` are stamped per page so readers (and the roll-over check) never have
// to assume a single global, eternal `PAGE_CAPACITY`: a future entry-size change
// only affects pages created afterwards, and old pages keep their own width.
pub const HEADER_COUNT_OFF: usize = 8;
pub const HEADER_CAPACITY_OFF: usize = 12;
pub const HEADER_ENTRY_LEN_OFF: usize = 16;
pub const HEADER_LEN: usize = 18;

// ---- per-entry layout (packed, no alignment padding) ----
//   [0..1]    version : u8
//   [1..9]    amount  : u64
//   [9..25]   alien   : [u8; 16]
pub const ENTRY_VERSION_OFF: usize = 0;
pub const ENTRY_AMOUNT_OFF: usize = 1;
pub const ENTRY_ALIEN_OFF: usize = 9;
pub const ENTRY_LEN: usize = 25;

/// Current entry schema version stamped on every appended entry.
pub const ENTRY_VERSION: u8 = 0;

/// A page account grows incrementally (one caller pays for exactly the bytes
/// their own entry adds — see `ensure_page_len` in `instructions/bridge.rs`),
/// so this is a ceiling on how large a page is ever allowed to get, not an
/// upfront allocation cost. Bumping it only affects pages created afterwards —
/// each page stamps its own `capacity`/`entry_len` into its header at creation
/// (see module docs above), so historical pages keep whatever width they were
/// created with.
pub const PAGE_LEN: usize = 10_240;

/// Fixed-size entries that fit in a single page after the header.
pub const PAGE_CAPACITY: usize = (PAGE_LEN - HEADER_LEN) / ENTRY_LEN; // = 408

/// Decoded view of one order-page entry. Not stored as a struct on-chain; this
/// is only the in-memory shape produced/consumed by the codec below.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OrderEntry {
    pub version: u8,
    pub amount: u64,
    pub alien_address: [u8; 16],
}

/// Errors from the manual page codec. Kept dependency-free so both the program
/// and off-chain clients (admin-cli, relayer) can use the same functions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrderPageError {
    /// Buffer too small / discriminator mismatch.
    BadPageHeader,
    /// Requested entry index falls outside the buffer.
    BadEntryOffset,
    /// Entry carries a `version` this build does not know how to decode.
    UnsupportedVersion(u8),
}

/// Write a fresh page header: discriminator, `count = 0`, and this build's
/// `capacity` / `entry_len` so the page is self-describing.
pub fn write_header(page: &mut [u8]) -> Result<(), OrderPageError> {
    if page.len() < HEADER_LEN {
        return Err(OrderPageError::BadPageHeader);
    }
    page[0..8].copy_from_slice(&PAGE_DISCRIMINATOR);
    page[HEADER_COUNT_OFF..HEADER_COUNT_OFF + 4].copy_from_slice(&0u32.to_le_bytes());
    page[HEADER_CAPACITY_OFF..HEADER_CAPACITY_OFF + 4]
        .copy_from_slice(&(PAGE_CAPACITY as u32).to_le_bytes());
    page[HEADER_ENTRY_LEN_OFF..HEADER_ENTRY_LEN_OFF + 2]
        .copy_from_slice(&(ENTRY_LEN as u16).to_le_bytes());
    Ok(())
}

/// Read the in-page entry count, validating the discriminator and length.
pub fn read_count(page: &[u8]) -> Result<u32, OrderPageError> {
    if page.len() < HEADER_LEN || page[0..8] != PAGE_DISCRIMINATOR {
        return Err(OrderPageError::BadPageHeader);
    }
    Ok(u32::from_le_bytes(
        page[HEADER_COUNT_OFF..HEADER_COUNT_OFF + 4]
            .try_into()
            .unwrap(),
    ))
}

/// Read this page's self-described capacity (max entries it can hold).
pub fn read_capacity(page: &[u8]) -> Result<u32, OrderPageError> {
    if page.len() < HEADER_LEN || page[0..8] != PAGE_DISCRIMINATOR {
        return Err(OrderPageError::BadPageHeader);
    }
    Ok(u32::from_le_bytes(
        page[HEADER_CAPACITY_OFF..HEADER_CAPACITY_OFF + 4]
            .try_into()
            .unwrap(),
    ))
}

/// Read this page's self-described entry length (bytes per entry).
pub fn read_entry_len(page: &[u8]) -> Result<u16, OrderPageError> {
    if page.len() < HEADER_LEN || page[0..8] != PAGE_DISCRIMINATOR {
        return Err(OrderPageError::BadPageHeader);
    }
    Ok(u16::from_le_bytes(
        page[HEADER_ENTRY_LEN_OFF..HEADER_ENTRY_LEN_OFF + 2]
            .try_into()
            .unwrap(),
    ))
}

/// Overwrite the in-page entry count in the header.
pub fn write_count(page: &mut [u8], count: u32) -> Result<(), OrderPageError> {
    if page.len() < HEADER_LEN {
        return Err(OrderPageError::BadPageHeader);
    }
    page[HEADER_COUNT_OFF..HEADER_COUNT_OFF + 4].copy_from_slice(&count.to_le_bytes());
    Ok(())
}

/// Byte range of entry `i` within a page buffer, bounds-checked.
fn entry_slice(page: &[u8], i: usize) -> Result<(usize, usize), OrderPageError> {
    let start = HEADER_LEN + i * ENTRY_LEN;
    let end = start + ENTRY_LEN;
    if page.len() < end {
        return Err(OrderPageError::BadEntryOffset);
    }
    Ok((start, end))
}

impl OrderEntry {
    /// Encode `self` into `page` at in-page index `i`, dispatching on the entry's
    /// own `version`. Same-size formats only — `ENTRY_LEN` is fixed per page.
    pub fn encode_into(&self, page: &mut [u8], i: usize) -> Result<(), OrderPageError> {
        let (start, end) = entry_slice(page, i)?;
        match self.version {
            ENTRY_VERSION => encode_v0(self, &mut page[start..end]),
            v => return Err(OrderPageError::UnsupportedVersion(v)),
        }
        Ok(())
    }

    /// Decode entry `i` from `page`, dispatching on the stored `version`.
    pub fn decode_from(page: &[u8], i: usize) -> Result<Self, OrderPageError> {
        let (start, end) = entry_slice(page, i)?;
        let buf = &page[start..end];
        let version = buf[ENTRY_VERSION_OFF];
        match version {
            ENTRY_VERSION => Ok(decode_v0(buf)),
            v => Err(OrderPageError::UnsupportedVersion(v)),
        }
    }
}

/// version 0: `[0..1] version=0`, `[1..9] amount`, `[9..25] alien`.
fn encode_v0(e: &OrderEntry, out: &mut [u8]) {
    out[ENTRY_VERSION_OFF] = 0u8;
    out[ENTRY_AMOUNT_OFF..ENTRY_AMOUNT_OFF + 8].copy_from_slice(&e.amount.to_le_bytes());
    out[ENTRY_ALIEN_OFF..ENTRY_ALIEN_OFF + 16].copy_from_slice(&e.alien_address);
}

fn decode_v0(buf: &[u8]) -> OrderEntry {
    let amount =
        u64::from_le_bytes(buf[ENTRY_AMOUNT_OFF..ENTRY_AMOUNT_OFF + 8].try_into().unwrap());
    let mut alien_address = [0u8; 16];
    alien_address.copy_from_slice(&buf[ENTRY_ALIEN_OFF..ENTRY_ALIEN_OFF + 16]);
    OrderEntry { version: 0, amount, alien_address }
}
