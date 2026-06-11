use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_lang::solana_program::system_instruction;
use anchor_lang::Discriminator;
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS, SLOTS_PER_DAY};
use crate::errors::BridgeError;
use crate::state::{BridgeConfig, RateLimit};

pub const UNREACHABLE_LIMIT: u64 = 1_000_000_000_000_000_000;

/// On-chain layout BEFORE this migration: the page-model `BridgeConfig` as
/// deployed by the new-ordering migration (318 bytes total = 8 discriminator +
/// 310 payload). It still carries the legacy slot/time-window rate-limit fields
/// and has no L1 limit/timelock fields. `total_orders`/`current_page` are
/// already populated (the page migration ran), so they are carried over as-is.
#[derive(AnchorDeserialize)]
pub struct BridgeConfigV2 {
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
    // legacy slot/time-window rate-limiter — dropped by this migration.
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
    pub total_orders: u64,
    pub current_page: u64,
}

/// Size of the deployed page-model account (BridgeConfigV2): 8 + 310.
const OLD_SIZE: usize = 318;

#[derive(Accounts)]
pub struct MigrateV3<'info> {
    #[account(mut)]
    pub deployer: Signer<'info>,

    /// CHECK: PDA verified via seeds; deserialized as BridgeConfigV2 then rewritten as the
    /// unified BridgeConfig. This is a GROW (318 -> 346), so the deployer tops up rent
    /// for the extra bytes before the resize.
    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<MigrateV3>) -> Result<()> {
    let account_info = ctx.accounts.bridge_config.to_account_info();
    let new_size = 8 + BridgeConfig::INIT_SPACE;
    let current_size = account_info.data_len();

    require!(current_size == OLD_SIZE, BridgeError::AlreadyMigrated);

    // Deserialize the old page-model image BEFORE resizing (total_orders/current_page
    // are the last bytes; resizing first would truncate them).
    let old = {
        let data = account_info.try_borrow_data()?;
        require!(data.len() >= 8, BridgeError::AlreadyMigrated);
        let mut slice: &[u8] = &data[8..];
        BridgeConfigV2::deserialize(&mut slice).map_err(|_| error!(BridgeError::Overflow))?
    };

    let rent = Rent::get()?;
    let new_minimum_balance = rent.minimum_balance(new_size);
    let current_lamports = account_info.lamports();
    if new_minimum_balance > current_lamports {
        invoke(
            &system_instruction::transfer(
                ctx.accounts.deployer.key,
                account_info.key,
                new_minimum_balance.saturating_sub(current_lamports),
            ),
            &[
                ctx.accounts.deployer.to_account_info(),
                account_info.clone(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;
    }

    account_info.resize(new_size)?;

    let merged = BridgeConfig {
        mint_paused: old.mint_paused,
        burn_paused: old.burn_paused,
        admins: old.admins,
        enable_threshold: old.enable_threshold,
        bridge_authority: old.bridge_authority,
        waln_mint: old.waln_mint,
        mint_authority_bump: old.mint_authority_bump,
        total_minted_waln: old.total_minted_waln,
        enable_mint_votes: old.enable_mint_votes,
        enable_burn_votes: old.enable_burn_votes,
        config_votes: old.config_votes,
        pending_config_hash: old.pending_config_hash,
        total_burned: old.total_burned,
        min_bridge_amount: old.min_bridge_amount,
        supply_check_enabled: old.supply_check_enabled,
        // Unreachable limits for devnet
        per_tx_cap_mint: UNREACHABLE_LIMIT,
        per_tx_cap_burn: UNREACHABLE_LIMIT,
        mint_rate: RateLimit {
            limit: UNREACHABLE_LIMIT,
            period_slots: SLOTS_PER_DAY,
            remaining: UNREACHABLE_LIMIT,
            last_slot: 0,
        },
        burn_rate: RateLimit {
            limit: UNREACHABLE_LIMIT,
            period_slots: SLOTS_PER_DAY,
            remaining: UNREACHABLE_LIMIT,
            last_slot: 0,
        },
        config_timelock_secs: 0,
        pending_config_eta: 0,
        // page cursor carried over from the already-applied page migration.
        total_orders: old.total_orders,
        current_page: old.current_page,
    };

    let mut data = account_info.try_borrow_mut_data()?;
    data[..8].copy_from_slice(BridgeConfig::DISCRIMINATOR);
    let mut cursor: &mut [u8] = &mut data[8..];
    merged.serialize(&mut cursor).map_err(|_| error!(BridgeError::Overflow))?;

    Ok(())
}
