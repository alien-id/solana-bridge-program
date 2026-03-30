use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount, spl_token_2022};
use crate::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, NUM_ADMINS, ORDER_SEED};
use crate::errors::BridgeError;
use crate::events::{OrderExecuted, SupplyMismatchPaused};
use crate::state::{BridgeConfig, BridgeOrder};

#[derive(Accounts)]
#[instruction(order_id: u64)]
pub struct ExecuteOrder<'info> {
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
        seeds = [ORDER_SEED, &order_id.to_le_bytes()],
        bump,
        constraint = order.id == order_id @ BridgeError::InvalidOrderId,
        close = sender,
    )]
    pub order: Account<'info, BridgeOrder>,

    #[account(
        mut,
        associated_token::mint = waln_mint,
        associated_token::authority = mint_authority,
        associated_token::token_program = token_program,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    #[account(
        seeds = [MINT_AUTHORITY_SEED],
        bump = bridge_config.mint_authority_bump,
    )]
    pub mint_authority: SystemAccount<'info>,

    /// CHECK: the original order sender, receives rent refund when order is closed
    #[account(mut, address = order.sender)]
    pub sender: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<ExecuteOrder>, order_id: u64) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;

    require!(!config.burn_paused, BridgeError::BurnPaused);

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

    let amount = ctx.accounts.order.amount;

    config.total_burned = config.total_burned.checked_add(amount).ok_or(BridgeError::Overflow)?;

    let bump = config.mint_authority_bump;
    let seeds: &[&[u8]] = &[MINT_AUTHORITY_SEED, &[bump]];
    let signer_seeds: &[&[&[u8]]] = &[seeds];

    let ix = spl_token_2022::instruction::burn(
        &spl_token_2022::id(),
        &ctx.accounts.vault.key(),
        &ctx.accounts.waln_mint.key(),
        &ctx.accounts.mint_authority.key(),
        &[],
        amount,
    ).map_err(|_| error!(BridgeError::CpiError))?;
    invoke_signed(
        &ix,
        &[
            ctx.accounts.vault.to_account_info(),
            ctx.accounts.waln_mint.to_account_info(),
            ctx.accounts.mint_authority.to_account_info(),
        ],
        signer_seeds,
    )?;

    emit!(OrderExecuted {
        order_id,
        sender: ctx.accounts.sender.key(),
        amount,
    });

    Ok(())
}
