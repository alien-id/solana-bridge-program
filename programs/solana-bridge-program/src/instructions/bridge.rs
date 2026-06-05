use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount, spl_token_2022};
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS, ORDER_SEED};
use crate::errors::BridgeError;
use crate::events::{BridgeOrderCreated, SupplyMismatchPaused};
use crate::state::{BridgeConfig, BridgeOrder};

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
        init,
        payer = user,
        space = 8 + BridgeOrder::INIT_SPACE,
        seeds = [ORDER_SEED, &bridge_config.next_order_id.to_le_bytes()],
        bump,
    )]
    pub order: Account<'info, BridgeOrder>,

    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<Bridge<'_>>, amount: u64, alien_address: [u8; 16]) -> Result<()> {
    require!(alien_address != [0u8; 16], BridgeError::InvalidPubkey);

    let config = &mut ctx.accounts.bridge_config;

    require!(!config.burn_paused, BridgeError::BurnPaused);

    let amount = if amount == 0 {
        let balance = ctx.accounts.user_token_account.amount;
        require!(balance > 0, BridgeError::InvalidAmount);
        balance
    } else {
        amount
    };

    require!(amount >= config.min_bridge_amount, BridgeError::AmountBelowMinimum);

    require!(
        config.per_tx_cap_burn > 0 && amount <= config.per_tx_cap_burn,
        BridgeError::PerTxCapExceeded
    );

    let now = Clock::get()?.unix_timestamp;

    config.burn_rate.consume(now, amount)?;

    let order_id = config.next_order_id;
    config.next_order_id = config.next_order_id.checked_add(1).ok_or(BridgeError::Overflow)?;

    let order = &mut ctx.accounts.order;
    order.id = order_id;
    order.sender = ctx.accounts.user.key();
    order.amount = amount;
    order.alien_address = alien_address;

    let ix = spl_token_2022::instruction::burn_checked(
        &spl_token_2022::id(),
        &ctx.accounts.user_token_account.key(),
        &ctx.accounts.waln_mint.key(),
        &ctx.accounts.user.key(),
        &[],
        amount,
        ctx.accounts.waln_mint.decimals,
    ).map_err(|_| error!(BridgeError::CpiError))?;

    invoke(
        &ix,
        &[
            ctx.accounts.user_token_account.to_account_info(),
            ctx.accounts.waln_mint.to_account_info(),
            ctx.accounts.user.to_account_info(),
        ],
    )?;

    ctx.accounts.waln_mint.reload()?;

    let on_chain_supply = ctx.accounts.waln_mint.supply;
    let config = &mut ctx.accounts.bridge_config;
    config.total_burned = config.total_burned.checked_add(amount).ok_or(BridgeError::Overflow)?;

    if config.supply_check_enabled {
        let expected_supply = config.total_minted_waln
            .checked_sub(config.total_burned)
            .ok_or(BridgeError::Overflow)?;

        if on_chain_supply != expected_supply {
            config.mint_paused = true;
            config.enable_mint_votes = [false; NUM_ADMINS];
            emit!(SupplyMismatchPaused { on_chain_supply, expected_supply });
            return Err(error!(BridgeError::SupplyMismatch));
        }
    }

    emit!(BridgeOrderCreated {
        order_id,
        sender: ctx.accounts.user.key(),
        amount,
        alien_address,
    });

    Ok(())
}
