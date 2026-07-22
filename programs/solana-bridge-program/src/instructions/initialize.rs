use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, spl_token_2022};
use crate::constants::{BRIDGE_CONFIG_SEED, DEPLOYER_PUBKEY, MAX_TIMELOCK_SECS, MINT_AUTHORITY_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::state::{BridgeConfig, RateLimit};

#[derive(AnchorSerialize, AnchorDeserialize)]
pub struct InitializeParams {
    pub admins: [Pubkey; NUM_ADMINS],
    pub enable_threshold: u8,
    pub bridge_authority: Pubkey,
    pub min_bridge_amount: u64,
    pub mint_rate_limit: u64,
    pub mint_rate_period_slots: u64,
    pub burn_rate_limit: u64,
    pub burn_rate_period_slots: u64,
    pub per_tx_cap_mint: u64,
    pub per_tx_cap_burn: u64,
    pub config_timelock_secs: u32,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut, address = DEPLOYER_PUBKEY @ BridgeError::NotAdmin)]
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
        params.enable_threshold > 2 && params.enable_threshold <= NUM_ADMINS as u8,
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

    require!(params.per_tx_cap_mint > 0, BridgeError::InvalidParam);
    require!(params.per_tx_cap_burn > 0, BridgeError::InvalidParam);
    require!(
        params.config_timelock_secs <= MAX_TIMELOCK_SECS,
        BridgeError::TimelockExceedsMax
    );

    let mint_rate = RateLimit {
        limit: params.mint_rate_limit,
        period_slots: params.mint_rate_period_slots,
        remaining: params.mint_rate_limit,
        last_slot: 0,
    };
    mint_rate.validate_config()?;

    let burn_rate = RateLimit {
        limit: params.burn_rate_limit,
        period_slots: params.burn_rate_period_slots,
        remaining: params.burn_rate_limit,
        last_slot: 0,
    };
    burn_rate.validate_config()?;

    // The supply-integrity check assumes accounting starts from zero
    // (total_minted_waln = total_burned = 0). A mint that already has supply at
    // init would make on_chain_supply > expected_supply on the first redeem/bridge
    // and immediately trip the breaker, so require a fresh, empty mint.
    require!(
        ctx.accounts.waln_mint.supply == 0,
        BridgeError::InvalidParam
    );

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
    config.mint_rate = mint_rate;
    config.burn_rate = burn_rate;
    config.per_tx_cap_mint = params.per_tx_cap_mint;
    config.per_tx_cap_burn = params.per_tx_cap_burn;
    config.total_burned = 0;
    config.min_bridge_amount = params.min_bridge_amount;
    config.supply_check_enabled = true;
    config.config_timelock_secs = params.config_timelock_secs;
    config.pending_config_eta = 0;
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
