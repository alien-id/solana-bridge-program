use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct VoucherRecord {
    pub redeemed_at: i64,
    pub ttl: i64,
    pub payer: Pubkey,
}
