use anchor_lang::prelude::*;
use crate::constants::NUM_ADMINS;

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
    pub max_amount_per_slots: u64,
    pub slot_window: u64,
    pub max_amount_per_seconds: u64,
    pub time_window: i64,
    pub slot_window_start: u64,
    pub slot_window_minted: u64,
    pub time_window_start: i64,
    pub time_window_minted: u64,
    pub total_burned: u64,
    pub min_bridge_amount: u64,
    pub supply_check_enabled: bool,
    /// Global running count of orders ever created. A unique, monotonic id /
    /// statistic only — it does NOT determine an order's page or offset.
    pub total_orders: u64,
    /// The page new orders are currently appended to. This is the authoritative
    /// position cursor: combined with the page's own header `count`, it decides
    /// where the next order lands. Decoupled from `total_orders` so a future
    /// entry-size (capacity) change only affects pages created afterwards.
    pub current_page: u64,
}
