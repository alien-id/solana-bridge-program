import { PublicKey } from "@solana/web3.js";

export const ORDER_PAGE_SEED = Buffer.from("order_page");
export const PAGE_DISCRIMINATOR = Buffer.from("ORDRPAGE");

export const HEADER_COUNT_OFF = 8;
export const HEADER_LEN = 12;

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
  // page_hint: floor(total_orders / PAGE_CAPACITY) — pass as instruction arg
  pageHint: bigint;
  // The page where this order is expected to land (seeds = page_hint)
  orderPageLo: PublicKey;
  // The overflow page for when concurrent txs push the counter past the boundary (seeds = page_hint + 1)
  orderPageHi: PublicKey;
}

export function bridgePageAccounts(
  programId: PublicKey,
  totalOrders: bigint
): BridgePageAccounts {
  const pageHint = totalOrders / BigInt(PAGE_CAPACITY);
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
