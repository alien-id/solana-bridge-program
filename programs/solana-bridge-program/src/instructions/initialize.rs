use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, spl_token_2022};
use crate::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::state::BridgeConfig;

#[derive(AnchorSerialize, AnchorDeserialize)]
pub struct InitializeParams {
    pub admins: [Pubkey; NUM_ADMINS],
    pub enable_threshold: u8,
    pub bridge_authority: Pubkey,
    pub min_bridge_amount: u64,
    pub max_amount_per_slots: u64,
    pub slot_window: u64,
    pub max_amount_per_seconds: u64,
    pub time_window: i64,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub deployer: Signer<'info>,

    #[account(
        init,
        payer = deployer,
        space = 8 + BridgeConfig::INIT_SPACE,
        seeds = [BRIDGE_CONFIG_SEED],
        bump
    )]
    pub bridge_config: Account<'info, BridgeConfig>,

    #[account(
        mut,
        mint::token_program = token_program,
    )]
    pub waln_mint: InterfaceAccount<'info, Mint>,

    #[account(
        seeds = [MINT_AUTHORITY_SEED],
        bump
    )]
    pub mint_authority: SystemAccount<'info>,

    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<Initialize>, params: InitializeParams) -> Result<()> {
    require!(
        params.enable_threshold >= 2 && params.enable_threshold <= NUM_ADMINS as u8,
        BridgeError::InvalidThreshold
    );

    require!(
        params.bridge_authority != Pubkey::default(),
        BridgeError::InvalidPubkey
    );

    require!(
        params.min_bridge_amount > 0,
        BridgeError::InvalidParam
    );

    // The supply-integrity check assumes accounting starts from zero
    // (total_minted_waln = total_burned = 0). A mint that already has supply at
    // init would make on_chain_supply > expected_supply on the first redeem/bridge
    // and immediately trip the breaker, so require a fresh, empty mint.
    require!(
        ctx.accounts.waln_mint.supply == 0,
        BridgeError::InvalidParam
    );

    if params.max_amount_per_slots > 0 {
        require!(params.slot_window > 0, BridgeError::InvalidRateLimitConfig);
    }
    if params.max_amount_per_seconds > 0 {
        require!(params.time_window > 0, BridgeError::InvalidRateLimitConfig);
    }
    require!(params.time_window >= 0, BridgeError::InvalidParam);

    for i in 0..NUM_ADMINS {
        require!(params.admins[i] != Pubkey::default(), BridgeError::InvalidPubkey);
        require!(
            params.admins[i] != params.bridge_authority,
            BridgeError::AdminIsBridgeAuthority
        );
        for j in (i + 1)..NUM_ADMINS {
            require!(
                params.admins[i] != params.admins[j],
                BridgeError::DuplicateAdmin
            );
        }
    }

    let config = &mut ctx.accounts.bridge_config;
    config.mint_paused = false;
    config.burn_paused = false;
    config.admins = params.admins;
    config.enable_threshold = params.enable_threshold;
    config.bridge_authority = params.bridge_authority;
    config.waln_mint = ctx.accounts.waln_mint.key();
    config.mint_authority_bump = ctx.bumps.mint_authority;
    config.total_minted_waln = 0;
    config.enable_mint_votes = [false; NUM_ADMINS];
    config.enable_burn_votes = [false; NUM_ADMINS];
    config.config_votes = [false; NUM_ADMINS];
    config.pending_config_hash = [0u8; 32];
    config.max_amount_per_slots = params.max_amount_per_slots;
    config.slot_window = params.slot_window;
    config.max_amount_per_seconds = params.max_amount_per_seconds;
    config.time_window = params.time_window;
    config.slot_window_start = 0;
    config.slot_window_minted = 0;
    config.time_window_start = 0;
    config.time_window_minted = 0;
    config.total_burned = 0;
    config.min_bridge_amount = params.min_bridge_amount;
    config.supply_check_enabled = true;
    config.total_orders = 0;
    config.current_page = 0;

    let mint_authority_key = ctx.accounts.mint_authority.key();
    let ix = spl_token_2022::instruction::set_authority(
        &spl_token_2022::id(),
        &ctx.accounts.waln_mint.key(),
        Some(&mint_authority_key),
        spl_token_2022::instruction::AuthorityType::MintTokens,
        &ctx.accounts.deployer.key(),
        &[],
    ).map_err(|_| error!(BridgeError::CpiError))?;
    invoke(
        &ix,
        &[
            ctx.accounts.waln_mint.to_account_info(),
            ctx.accounts.deployer.to_account_info(),
        ],
    )?;

    Ok(())
}
