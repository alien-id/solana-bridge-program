use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount, transfer_checked, TransferChecked};
use crate::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, ORDER_SEED};
use crate::errors::BridgeError;
use crate::events::BridgeOrderCreated;
use crate::state::{BridgeConfig, BridgeOrder};

#[derive(Accounts)]
#[instruction(amount: u64, alien_address: [u8; 32])]
pub struct Bridge<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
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
        associated_token::authority = user,
        associated_token::token_program = token_program,
    )]
    pub user_token_account: InterfaceAccount<'info, TokenAccount>,

    #[account(
        init_if_needed,
        payer = user,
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

    #[account(
        init,
        payer = user,
        space = 8 + BridgeOrder::INIT_SPACE,
        seeds = [ORDER_SEED, &bridge_config.next_order_id.to_le_bytes()],
        bump,
    )]
    pub order: Account<'info, BridgeOrder>,

    pub token_program: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<Bridge>, amount: u64, alien_address: [u8; 32]) -> Result<()> {
    require!(amount > 0, BridgeError::InvalidAmount);
    require!(alien_address != [0u8; 32], BridgeError::InvalidPubkey);

    let config = &mut ctx.accounts.bridge_config;

    require!(!config.burn_paused, BridgeError::BurnPaused);
    require!(amount >= config.min_bridge_amount, BridgeError::AmountBelowMinimum);

    let order_id = config.next_order_id;
    config.next_order_id = config.next_order_id.checked_add(1).ok_or(BridgeError::Overflow)?;

    let order = &mut ctx.accounts.order;
    order.id = order_id;
    order.sender = ctx.accounts.user.key();
    order.amount = amount;
    order.alien_address = alien_address;

    let cpi_accounts = TransferChecked {
        from: ctx.accounts.user_token_account.to_account_info(),
        mint: ctx.accounts.waln_mint.to_account_info(),
        to: ctx.accounts.vault.to_account_info(),
        authority: ctx.accounts.user.to_account_info(),
    };
    let cpi_ctx = CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts);
    transfer_checked(cpi_ctx, amount, ctx.accounts.waln_mint.decimals)?;

    emit!(BridgeOrderCreated {
        order_id,
        sender: ctx.accounts.user.key(),
        amount,
        alien_address,
    });

    Ok(())
}
