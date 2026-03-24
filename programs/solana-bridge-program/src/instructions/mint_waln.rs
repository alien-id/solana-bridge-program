use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount, spl_token_2022};
use crate::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED};
use crate::errors::BridgeError;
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

    let config = &ctx.accounts.bridge_config;

    require!(config.is_active, BridgeError::BridgeNotActive);

    let now = Clock::get()?.unix_timestamp;
    require!(
        now - config.last_balance_update < config.balance_staleness_sec,
        BridgeError::StaleBalance
    );

    let new_total = config
        .total_minted_waln
        .checked_add(amount)
        .ok_or(BridgeError::Overflow)?;

    let max_allowed_u128 = (config.locked_aln_balance as u128)
        .checked_mul((10000u128).checked_add(config.max_diff_bps as u128).ok_or(BridgeError::Overflow)?)
        .ok_or(BridgeError::Overflow)?
        .checked_div(10000)
        .ok_or(BridgeError::Overflow)?;

    let max_allowed = u64::try_from(max_allowed_u128).map_err(|_| error!(BridgeError::SafeCastOverflow))?;

    require!(new_total <= max_allowed, BridgeError::ExcessiveDiff);

    ctx.accounts.bridge_config.total_minted_waln = new_total;

    let bump = ctx.accounts.bridge_config.mint_authority_bump;
    let seeds: &[&[u8]] = &[MINT_AUTHORITY_SEED, &[bump]];
    let signer_seeds: &[&[&[u8]]] = &[seeds];

    let ix = spl_token_2022::instruction::mint_to(
        &spl_token_2022::id(),
        &ctx.accounts.waln_mint.key(),
        &ctx.accounts.recipient_token_account.key(),
        &ctx.accounts.mint_authority.key(),
        &[],
        amount,
    ).map_err(|_| error!(BridgeError::Overflow))?;
    invoke_signed(
        &ix,
        &[
            ctx.accounts.waln_mint.to_account_info(),
            ctx.accounts.recipient_token_account.to_account_info(),
            ctx.accounts.mint_authority.to_account_info(),
        ],
        signer_seeds,
    )?;

    Ok(())
}
