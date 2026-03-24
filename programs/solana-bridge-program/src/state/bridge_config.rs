use anchor_lang::prelude::*;
use crate::constants::NUM_ADMINS;

#[account]
#[derive(InitSpace)]
pub struct BridgeConfig {
    pub is_active: bool,
    pub admins: [Pubkey; NUM_ADMINS],
    pub enable_threshold: u8,
    pub bridge_authority: Pubkey,
    pub waln_mint: Pubkey,
    pub mint_authority_bump: u8,
    pub locked_aln_balance: u64,
    pub total_minted_waln: u64,
    pub max_diff_bps: u16,
    pub last_balance_update: i64,
    pub balance_staleness_sec: i64,
    pub enable_votes: [bool; NUM_ADMINS],
    pub config_votes: [bool; NUM_ADMINS],
    pub pending_config_hash: [u8; 32],
}
