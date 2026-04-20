use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::solana_program::sysvar::instructions::{
    load_current_index_checked, load_instruction_at_checked,
};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount, spl_token_2022};
use crate::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, NUM_ADMINS, VOUCHER_SEED, VOUCHER_MESSAGE_PREFIX};
use crate::errors::BridgeError;
use crate::events::{VoucherRedeemed, SupplyMismatchPaused};
use crate::state::{BridgeConfig, VoucherRecord};

#[derive(Accounts)]
#[instruction(amount: u64, recipient: Pubkey, voucher_id: u64, ttl: i64)]
pub struct RedeemVoucher<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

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

    /// CHECK: address is validated against the voucher recipient parameter inside the handler
    pub recipient_wallet: UncheckedAccount<'info>,

    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = waln_mint,
        associated_token::authority = recipient_wallet,
        associated_token::token_program = token_program,
    )]
    pub recipient_token_account: InterfaceAccount<'info, TokenAccount>,

    #[account(
        seeds = [MINT_AUTHORITY_SEED],
        bump = bridge_config.mint_authority_bump,
    )]
    pub mint_authority: SystemAccount<'info>,

    #[account(
        init,
        payer = payer,
        space = 8 + VoucherRecord::INIT_SPACE,
        seeds = [VOUCHER_SEED, &voucher_id.to_le_bytes()],
        bump,
    )]
    pub voucher_record: Account<'info, VoucherRecord>,

    pub token_program: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,

    /// CHECK: verified against sysvar::instructions::ID in handler
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
}

fn verify_ed25519_ix(
    instructions_sysvar: &AccountInfo,
    expected_pubkey: &Pubkey,
    expected_message: &[u8],
) -> Result<()> {
    let current_idx = load_current_index_checked(instructions_sysvar)? as usize;

    let mut found = false;
    for i in 0..current_idx {
        let ix = load_instruction_at_checked(i, instructions_sysvar)?;
        if ix.program_id == pubkey!("Ed25519SigVerify111111111111111111111111111") {
            let data = &ix.data;

            require!(data.len() >= 2, BridgeError::InvalidVoucherSignature);
            let num_sigs = u16::from_le_bytes([data[0], data[1]]);
            require!(num_sigs == 1, BridgeError::InvalidVoucherSignature);

            require!(data.len() >= 16, BridgeError::InvalidVoucherSignature);

            let sig_offset = u16::from_le_bytes([data[2], data[3]]) as usize;
            let sig_ix_idx = u16::from_le_bytes([data[4], data[5]]);
            let pk_offset = u16::from_le_bytes([data[6], data[7]]) as usize;
            let pk_ix_idx = u16::from_le_bytes([data[8], data[9]]);
            let msg_offset = u16::from_le_bytes([data[10], data[11]]) as usize;
            let msg_size = u16::from_le_bytes([data[12], data[13]]) as usize;
            let msg_ix_idx = u16::from_le_bytes([data[14], data[15]]);

            require!(sig_ix_idx == u16::MAX, BridgeError::InvalidVoucherSignature);
            require!(pk_ix_idx == u16::MAX, BridgeError::InvalidVoucherSignature);
            require!(msg_ix_idx == u16::MAX, BridgeError::InvalidVoucherSignature);

            require!(
                data.len() >= sig_offset.checked_add(64).ok_or(BridgeError::InvalidVoucherSignature)?,
                BridgeError::InvalidVoucherSignature
            );
            require!(
                data.len() >= pk_offset.checked_add(32).ok_or(BridgeError::InvalidVoucherSignature)?,
                BridgeError::InvalidVoucherSignature
            );
            require!(
                data.len() >= msg_offset.checked_add(msg_size).ok_or(BridgeError::InvalidVoucherSignature)?,
                BridgeError::InvalidVoucherSignature
            );

            require!(
                &data[pk_offset..pk_offset + 32] == expected_pubkey.as_ref(),
                BridgeError::InvalidVoucherSignature
            );

            require!(
                msg_size == expected_message.len(),
                BridgeError::InvalidVoucherSignature
            );
            require!(
                &data[msg_offset..msg_offset + msg_size] == expected_message,
                BridgeError::InvalidVoucherSignature
            );

            found = true;
            break;
        }
    }

    require!(found, BridgeError::InvalidVoucherSignature);
    Ok(())
}

pub fn handler(
    ctx: Context<RedeemVoucher>,
    amount: u64,
    recipient: Pubkey,
    voucher_id: u64,
    ttl: i64,
) -> Result<()> {
    require!(amount > 0, BridgeError::InvalidAmount);

    let config = &mut ctx.accounts.bridge_config;

    require!(!config.mint_paused, BridgeError::MintPaused);
    require!(
        config.frame_pubkey != Pubkey::default(),
        BridgeError::FramePubkeyNotSet
    );

    let clock = Clock::get()?;
    let now = clock.unix_timestamp;

    require!(ttl >= now, BridgeError::VoucherExpired);

    require!(
        recipient == ctx.accounts.recipient_wallet.key(),
        BridgeError::InvalidPubkey
    );

    let mut message = Vec::with_capacity(VOUCHER_MESSAGE_PREFIX.len() + 8 + 32 + 8 + 8);
    message.extend_from_slice(VOUCHER_MESSAGE_PREFIX);
    message.extend_from_slice(&amount.to_le_bytes());
    message.extend_from_slice(recipient.as_ref());
    message.extend_from_slice(&voucher_id.to_le_bytes());
    message.extend_from_slice(&ttl.to_le_bytes());

    verify_ed25519_ix(
        &ctx.accounts.instructions_sysvar.to_account_info(),
        &config.frame_pubkey,
        &message,
    )?;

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

    let current_slot = clock.slot;

    if config.max_amount_per_slots > 0 {
        if current_slot.saturating_sub(config.slot_window_start) >= config.slot_window {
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
        if now.saturating_sub(config.time_window_start) >= config.time_window {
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
    config.total_minted_waln = new_total;

    if config.max_amount_per_slots > 0 {
        config.slot_window_minted = config.slot_window_minted.checked_add(amount).ok_or(BridgeError::Overflow)?;
    }
    if config.max_amount_per_seconds > 0 {
        config.time_window_minted = config.time_window_minted.checked_add(amount).ok_or(BridgeError::Overflow)?;
    }

    let voucher_record = &mut ctx.accounts.voucher_record;
    voucher_record.redeemed_at = now;
    voucher_record.ttl = ttl;
    voucher_record.payer = ctx.accounts.payer.key();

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

    emit!(VoucherRedeemed {
        voucher_id,
        recipient,
        amount,
        total_minted: new_total,
    });

    Ok(())
}
