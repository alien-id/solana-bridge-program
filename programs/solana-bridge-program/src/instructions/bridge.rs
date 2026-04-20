use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::AccountMeta;
use anchor_lang::solana_program::program::invoke;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount};
use crate::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, ORDER_SEED};
use crate::errors::BridgeError;
use crate::events::BridgeOrderCreated;
use crate::state::{BridgeConfig, BridgeOrder};
use crate::utils::{get_hook_program_id, validate_hook_accounts, build_transfer_checked_ix};

#[derive(Accounts)]
#[instruction(amount: u64, alien_address: [u8; 16])]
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

pub fn handler<'info>(ctx: Context<'_, '_, '_, 'info, Bridge<'info>>, amount: u64, alien_address: [u8; 16]) -> Result<()> {
    require!(amount > 0, BridgeError::InvalidAmount);
    require!(alien_address != [0u8; 16], BridgeError::InvalidPubkey);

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

    let hook_offset: usize = match get_hook_program_id(&ctx.accounts.waln_mint.to_account_info())? {
        Some(hook_program_id) => {
            validate_hook_accounts(
                &ctx.remaining_accounts[..8],
                &ctx.accounts.waln_mint.key(),
                &ctx.accounts.user.key(),
                &hook_program_id,
            )?;
            8
        }
        None => 0,
    };

    let hook_accounts = &ctx.remaining_accounts[..hook_offset];

    let mut ix = build_transfer_checked_ix(
        &ctx.accounts.token_program.key(),
        &ctx.accounts.user_token_account.key(),
        &ctx.accounts.waln_mint.key(),
        &ctx.accounts.vault.key(),
        &ctx.accounts.user.key(),
        amount,
        ctx.accounts.waln_mint.decimals,
    )?;

    for acc in hook_accounts.iter() {
        ix.accounts.push(AccountMeta {
            pubkey: acc.key(),
            is_signer: acc.is_signer,
            is_writable: acc.is_writable,
        });
    }

    let mut account_infos = vec![
        ctx.accounts.user_token_account.to_account_info(),
        ctx.accounts.waln_mint.to_account_info(),
        ctx.accounts.vault.to_account_info(),
        ctx.accounts.user.to_account_info(),
    ];
    for acc in hook_accounts.iter() {
        account_infos.push(acc.clone());
    }

    invoke(&ix, &account_infos)?;

    emit!(BridgeOrderCreated {
        order_id,
        sender: ctx.accounts.user.key(),
        amount,
        alien_address,
    });

    Ok(())
}
