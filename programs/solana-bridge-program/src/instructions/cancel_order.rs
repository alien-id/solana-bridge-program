use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::AccountMeta;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount};
use crate::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, ORDER_SEED};
use crate::errors::BridgeError;
use crate::events::OrderCancelled;
use crate::state::{BridgeConfig, BridgeOrder};
use crate::utils::{get_hook_program_id, validate_hook_accounts, build_transfer_checked_ix};

#[derive(Accounts)]
#[instruction(order_id: u64)]
pub struct CancelOrder<'info> {
    #[account(mut)]
    pub bridge_authority: Signer<'info>,

    #[account(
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

    /// CHECK: the original order sender, receives tokens and rent refund when order is closed
    #[account(mut, address = order.sender)]
    pub sender: UncheckedAccount<'info>,

    #[account(
        init_if_needed,
        payer = bridge_authority,
        associated_token::mint = waln_mint,
        associated_token::authority = sender,
        associated_token::token_program = token_program,
    )]
    pub sender_token_account: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handler<'info>(ctx: Context<'_, '_, '_, 'info, CancelOrder<'info>>, order_id: u64) -> Result<()> {
    let amount = ctx.accounts.order.amount;
    let decimals = ctx.accounts.waln_mint.decimals;

    let bump = ctx.accounts.bridge_config.mint_authority_bump;
    let seeds: &[&[u8]] = &[MINT_AUTHORITY_SEED, &[bump]];
    let signer_seeds: &[&[&[u8]]] = &[seeds];

    let hook_offset: usize = match get_hook_program_id(&ctx.accounts.waln_mint.to_account_info())? {
        Some(hook_program_id) => {
            validate_hook_accounts(
                &ctx.remaining_accounts[..8],
                &ctx.accounts.waln_mint.key(),
                &ctx.accounts.mint_authority.key(),
                &hook_program_id,
            )?;
            8
        }
        None => 0,
    };

    let hook_accounts = &ctx.remaining_accounts[..hook_offset];

    let mut ix = build_transfer_checked_ix(
        &ctx.accounts.token_program.key(),
        &ctx.accounts.vault.key(),
        &ctx.accounts.waln_mint.key(),
        &ctx.accounts.sender_token_account.key(),
        &ctx.accounts.mint_authority.key(),
        amount,
        decimals,
    )?;

    for acc in hook_accounts.iter() {
        ix.accounts.push(AccountMeta {
            pubkey: acc.key(),
            is_signer: acc.is_signer,
            is_writable: acc.is_writable,
        });
    }

    let mut account_infos = vec![
        ctx.accounts.vault.to_account_info(),
        ctx.accounts.waln_mint.to_account_info(),
        ctx.accounts.sender_token_account.to_account_info(),
        ctx.accounts.mint_authority.to_account_info(),
    ];
    for acc in hook_accounts.iter() {
        account_infos.push(acc.clone());
    }

    invoke_signed(&ix, &account_infos, signer_seeds)?;

    emit!(OrderCancelled {
        order_id,
        sender: ctx.accounts.sender.key(),
        amount,
    });

    Ok(())
}
