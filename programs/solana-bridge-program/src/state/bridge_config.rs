use anchor_lang::prelude::*;
use crate::constants::NUM_ADMINS;
use crate::state::RateLimit;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum PauseTarget {
    Mint,
    Burn,
}

#[account]
#[derive(InitSpace)]
pub struct BridgeConfig {
    pub mint_paused: bool,
    pub burn_paused: bool,
    pub admins: [Pubkey; NUM_ADMINS],
    pub enable_threshold: u8,
    pub bridge_authority: Pubkey,
    pub waln_mint: Pubkey,
    pub mint_authority_bump: u8,
    pub total_minted_waln: u64,
    pub enable_mint_votes: [bool; NUM_ADMINS],
    pub enable_burn_votes: [bool; NUM_ADMINS],
    pub config_votes: [bool; NUM_ADMINS],
    pub pending_config_hash: [u8; 32],
    pub total_burned: u64,
    pub next_order_id: u64,
    pub min_bridge_amount: u64,
    pub supply_check_enabled: bool,
    pub per_tx_cap_mint: u64,
    pub per_tx_cap_burn: u64,
    pub mint_rate: RateLimit,
    pub config_timelock_secs: u32,
    pub pending_config_eta: i64,
}
