use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_lang::solana_program::system_instruction;
use anchor_lang::Discriminator;
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::state::{BridgeConfig, RateLimit};

#[derive(AnchorDeserialize)]
pub struct BridgeConfigV1 {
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
    pub next_order_id: u64,
    pub min_bridge_amount: u64,
    pub supply_check_enabled: bool,
}

#[derive(Accounts)]
pub struct MigrateV2<'info> {
    #[account(mut)]
    pub deployer: Signer<'info>,

    /// CHECK: PDA verified via seeds; deserialized as BridgeConfigV1 then rewritten as v2.
    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<MigrateV2>) -> Result<()> {
    let account_info = ctx.accounts.bridge_config.to_account_info();
    let new_size = 8 + BridgeConfig::INIT_SPACE;
    let current_size = account_info.data_len();

    require!(current_size < new_size, BridgeError::AlreadyMigrated);

    let v1 = {
        let data = account_info.try_borrow_data()?;
        require!(data.len() >= 8, BridgeError::AlreadyMigrated);
        let mut slice: &[u8] = &data[8..];
        BridgeConfigV1::deserialize(&mut slice).map_err(|_| error!(BridgeError::Overflow))?
    };

    let rent = Rent::get()?;
    let new_minimum_balance = rent.minimum_balance(new_size);
    let current_lamports = account_info.lamports();
    if new_minimum_balance > current_lamports {
        let lamports_diff = new_minimum_balance.saturating_sub(current_lamports);
        invoke(
            &system_instruction::transfer(ctx.accounts.deployer.key, account_info.key, lamports_diff),
            &[
                ctx.accounts.deployer.to_account_info(),
                account_info.clone(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;
    }

    account_info.resize(new_size)?;

    let v2 = BridgeConfig {
        mint_paused: v1.mint_paused,
        burn_paused: v1.burn_paused,
        admins: v1.admins,
        enable_threshold: v1.enable_threshold,
        bridge_authority: v1.bridge_authority,
        waln_mint: v1.waln_mint,
        mint_authority_bump: v1.mint_authority_bump,
        total_minted_waln: v1.total_minted_waln,
        enable_mint_votes: v1.enable_mint_votes,
        enable_burn_votes: v1.enable_burn_votes,
        config_votes: v1.config_votes,
        pending_config_hash: v1.pending_config_hash,
        total_burned: v1.total_burned,
        next_order_id: v1.next_order_id,
        min_bridge_amount: v1.min_bridge_amount,
        supply_check_enabled: v1.supply_check_enabled,
        per_tx_cap_mint: 0,
        per_tx_cap_burn: 0,
        mint_rate: RateLimit::default(),
        burn_rate: RateLimit::default(),
    };

    let mut data = account_info.try_borrow_mut_data()?;
    data[..8].copy_from_slice(BridgeConfig::DISCRIMINATOR);
    let mut cursor: &mut [u8] = &mut data[8..];
    v2.serialize(&mut cursor).map_err(|_| error!(BridgeError::Overflow))?;

    Ok(())
}
