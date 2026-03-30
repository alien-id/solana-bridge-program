use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount, spl_token_2022};
use crate::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::events::{WalnMinted, SupplyMismatchPaused};
use crate::state::BridgeConfig;

#[derive(Accounts)]
pub struct MintWaln<'info> {
    pub bridge_authority: Signer<'info>,

    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
        constraint = bridge_config.bridge_authority == bridge_authority.key() @ BridgeError::NotBridgeAuthority,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,

    #[account(
        mut,
        address = bridge_config.waln_mint,
        mint::token_program = token_program,
    )]
    pub waln_mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = waln_mint,
        associated_token::authority = recipient,
        associated_token::token_program = token_program,
    )]
    pub recipient_token_account: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: recipient is just the owner of the token account
    pub recipient: UncheckedAccount<'info>,

    #[account(
        seeds = [MINT_AUTHORITY_SEED],
        bump = bridge_config.mint_authority_bump,
    )]
    pub mint_authority: SystemAccount<'info>,

    pub token_program: Program<'info, Token2022>,
}

pub fn handler(ctx: Context<MintWaln>, amount: u64) -> Result<()> {
    require!(amount > 0, BridgeError::InvalidAmount);

    let config = &mut ctx.accounts.bridge_config;

    require!(!config.mint_paused, BridgeError::MintPaused);

    let on_chain_supply = ctx.accounts.waln_mint.supply;
    let expected_supply = config.total_minted_waln
        .checked_sub(config.total_burned)
        .ok_or(BridgeError::Overflow)?;
    if on_chain_supply != expected_supply {
        config.mint_paused = true;
        config.enable_mint_votes = [false; NUM_ADMINS];
        emit!(SupplyMismatchPaused { on_chain_supply, expected_supply });
        return Err(error!(BridgeError::SupplyMismatch));
    }

    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let current_slot = clock.slot;

    require!(
        now - config.last_balance_update < config.balance_staleness_sec,
        BridgeError::StaleBalance
    );

    if config.max_amount_per_slots > 0 {
        if current_slot - config.slot_window_start >= config.slot_window {
            config.slot_window_start = current_slot;
            config.slot_window_minted = 0;
        }
        require!(
            config.slot_window_minted.checked_add(amount).ok_or(BridgeError::Overflow)? <= config.max_amount_per_slots,
            BridgeError::RateLimitExceeded
        );
    } else {
        config.slot_window_minted = 0;
    }

    if config.max_amount_per_seconds > 0 {
        if now - config.time_window_start >= config.time_window {
            config.time_window_start = now;
            config.time_window_minted = 0;
        }
        require!(
            config.time_window_minted.checked_add(amount).ok_or(BridgeError::Overflow)? <= config.max_amount_per_seconds,
            BridgeError::RateLimitExceeded
        );
    } else {
        config.time_window_minted = 0;
    }

    let new_total = config
        .total_minted_waln
        .checked_add(amount)
        .ok_or(BridgeError::Overflow)?;

    let new_net_supply = new_total
        .checked_sub(config.total_burned)
        .ok_or(BridgeError::Overflow)?;

    let max_allowed_u128 = (config.locked_aln_balance as u128)
        .checked_mul((10000u128).checked_add(config.max_diff_bps as u128).ok_or(BridgeError::Overflow)?)
        .ok_or(BridgeError::Overflow)?
        .checked_div(10000)
        .ok_or(BridgeError::Overflow)?;

    let max_allowed = u64::try_from(max_allowed_u128).map_err(|_| error!(BridgeError::SafeCastOverflow))?;

    require!(new_net_supply <= max_allowed, BridgeError::ExcessiveDiff);

    config.total_minted_waln = new_total;

    if config.max_amount_per_slots > 0 {
        config.slot_window_minted = config.slot_window_minted.checked_add(amount).ok_or(BridgeError::Overflow)?;
    }
    if config.max_amount_per_seconds > 0 {
        config.time_window_minted = config.time_window_minted.checked_add(amount).ok_or(BridgeError::Overflow)?;
    }

    let bump = config.mint_authority_bump;
    let seeds: &[&[u8]] = &[MINT_AUTHORITY_SEED, &[bump]];
    let signer_seeds: &[&[&[u8]]] = &[seeds];

    let ix = spl_token_2022::instruction::mint_to(
        &spl_token_2022::id(),
        &ctx.accounts.waln_mint.key(),
        &ctx.accounts.recipient_token_account.key(),
        &ctx.accounts.mint_authority.key(),
        &[],
        amount,
    ).map_err(|_| error!(BridgeError::CpiError))?;
    invoke_signed(
        &ix,
        &[
            ctx.accounts.waln_mint.to_account_info(),
            ctx.accounts.recipient_token_account.to_account_info(),
            ctx.accounts.mint_authority.to_account_info(),
        ],
        signer_seeds,
    )?;

    emit!(WalnMinted {
        recipient: ctx.accounts.recipient.key(),
        amount,
        total_minted: new_total,
    });

    Ok(())
}
