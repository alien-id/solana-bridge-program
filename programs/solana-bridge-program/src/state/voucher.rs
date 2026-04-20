use anchor_lang::prelude::*;

pub const MAX_VOUCHER_SLOTS: usize = 16;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default)]
pub struct VoucherEntry {
    pub nonce: u64,
    pub ttl: i64,
    pub redeemed_at: i64,
}

impl VoucherEntry {
    pub const SIZE: usize = 8 + 8 + 8;

    pub fn is_empty(&self) -> bool {
        self.ttl == 0
    }
}

#[account]
pub struct AlienVoucherRecords {
    pub slots: [VoucherEntry; MAX_VOUCHER_SLOTS],
}

impl AlienVoucherRecords {
    pub const SIZE: usize = 8 + MAX_VOUCHER_SLOTS * VoucherEntry::SIZE;
}
