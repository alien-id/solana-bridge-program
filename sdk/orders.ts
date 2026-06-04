import { PublicKey } from "@solana/web3.js";

export const ORDER_PAGE_SEED = Buffer.from("order_page");
export const PAGE_DISCRIMINATOR = Buffer.from("ORDRPAGE");

export const HEADER_COUNT_OFF = 8;
// Self-describing header fields (must mirror state/order_page.rs):
//   [8..12] count u32, [12..16] capacity u32, [16..18] entry_len u16
export const HEADER_CAPACITY_OFF = 12;
export const HEADER_ENTRY_LEN_OFF = 16;
export const HEADER_LEN = 18;

export const ENTRY_VERSION_OFF = 0;
export const ENTRY_AMOUNT_OFF = 2;
export const ENTRY_ALIEN_OFF = 10;
export const ENTRY_LEN = 26;

export const ENTRY_VERSION = 0;

export const PAGE_LEN = 10_240;
export const PAGE_CAPACITY = Math.floor((PAGE_LEN - HEADER_LEN) / ENTRY_LEN);

export interface OrderEntry {
  version: number;
  amount: bigint;
  alienAddress: Uint8Array;
}

export function findOrderPagePda(programId: PublicKey, pageIndex: bigint): PublicKey {
  const idxBuf = Buffer.alloc(8);
  idxBuf.writeBigUInt64LE(pageIndex);
  const [pda] = PublicKey.findProgramAddressSync([ORDER_PAGE_SEED, idxBuf], programId);
  return pda;
}

// NOTE: order positioning is decoupled from order_id on-chain. The three helpers
// below are only valid while EVERY page shares the same PAGE_CAPACITY (true for
// the current build). They will be wrong across a future entry-size change — for
// a capacity-agnostic lookup, walk pages accumulating each page's own
// readPageCount(...) until the cumulative count exceeds the target order_id.
export function pageIndexForOrderId(orderId: bigint): bigint {
  return orderId / BigInt(PAGE_CAPACITY);
}

export function offsetForOrderId(orderId: bigint): number {
  return Number(orderId % BigInt(PAGE_CAPACITY));
}

export function orderIdFor(pageIndex: bigint, offset: number): bigint {
  return pageIndex * BigInt(PAGE_CAPACITY) + BigInt(offset);
}

export function hasValidPageHeader(page: Uint8Array): boolean {
  return (
    page.length >= HEADER_LEN &&
    Buffer.from(page.subarray(0, 8)).equals(PAGE_DISCRIMINATOR)
  );
}

export function readPageCount(page: Uint8Array): number {
  if (!hasValidPageHeader(page)) {
    throw new Error("order page: bad header (length or discriminator mismatch)");
  }
  return Buffer.from(page).readUInt32LE(HEADER_COUNT_OFF);
}

// This page's self-described capacity (max entries it can hold).
export function readPageCapacity(page: Uint8Array): number {
  if (!hasValidPageHeader(page)) {
    throw new Error("order page: bad header (length or discriminator mismatch)");
  }
  return Buffer.from(page).readUInt32LE(HEADER_CAPACITY_OFF);
}

// This page's self-described entry length (bytes per entry).
export function readPageEntryLen(page: Uint8Array): number {
  if (!hasValidPageHeader(page)) {
    throw new Error("order page: bad header (length or discriminator mismatch)");
  }
  return Buffer.from(page).readUInt16LE(HEADER_ENTRY_LEN_OFF);
}

export function decodeOrderEntry(page: Uint8Array, offset: number): OrderEntry {
  const start = HEADER_LEN + offset * ENTRY_LEN;
  if (page.length < start + ENTRY_LEN) {
    throw new Error(`order page: entry offset ${offset} out of range`);
  }
  const buf = Buffer.from(page);
  const version = buf.readUInt16LE(start + ENTRY_VERSION_OFF);
  switch (version) {
    case ENTRY_VERSION:
      return decodeOrderEntryV0(buf, start);
    default:
      throw new Error(`order page: unsupported entry version ${version}`);
  }
}

function decodeOrderEntryV0(buf: Buffer, start: number): OrderEntry {
  const amount = buf.readBigUInt64LE(start + ENTRY_AMOUNT_OFF);
  const alienAddress = Uint8Array.prototype.slice.call(
    buf,
    start + ENTRY_ALIEN_OFF,
    start + ENTRY_ALIEN_OFF + 16
  );
  return { version: ENTRY_VERSION, amount, alienAddress };
}

export interface BridgePageAccounts {
  // page_hint: the active page cursor (bridge_config.current_page) — pass as instruction arg
  pageHint: bigint;
  // The page where this order is expected to land (seeds = page_hint)
  orderPageLo: PublicKey;
  // The roll-over page for when another tx filled the active page and advanced
  // current_page one ahead of this hint (seeds = page_hint + 1)
  orderPageHi: PublicKey;
}

// Build the page accounts from bridge_config.current_page (NOT total_orders).
// Positioning is decoupled from the order counter on-chain, so the hint must be
// the cursor the program actually validates against.
export function bridgePageAccounts(
  programId: PublicKey,
  currentPage: bigint
): BridgePageAccounts {
  const pageHint = currentPage;
  return {
    pageHint,
    orderPageLo: findOrderPagePda(programId, pageHint),
    orderPageHi: findOrderPagePda(programId, pageHint + 1n),
  };
}

// order count == total_orders; the counter is the direct source of truth.
export function deriveOrderCount(totalOrders: bigint): bigint {
  return totalOrders;
}
