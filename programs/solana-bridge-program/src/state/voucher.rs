use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct VoucherRecord {
    pub amount: u64,
    pub recipient: Pubkey,
    pub redeemed_at: i64,
}
