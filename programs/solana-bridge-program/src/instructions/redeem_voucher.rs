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
use crate::state::{BridgeConfig, AlienVoucherRecords, VoucherEntry};

#[derive(Accounts)]
#[instruction(amount: u64, recipient: Pubkey, ttl: i64, alien_id: [u8; 20])]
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
        init_if_needed,
        payer = payer,
        space = AlienVoucherRecords::SIZE,
        seeds = [VOUCHER_SEED, alien_id.as_ref()],
        bump,
    )]
    pub voucher_records: Account<'info, AlienVoucherRecords>,

    pub token_program: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,

    /// CHECK: verified against sysvar::instructions::ID in handler
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
}

/// Message layout (after prefix):
///   [0..8]   amount    (u64 le)
///   [8..40]  recipient (Pubkey, 32 bytes)
///   [40..48] nonce     (u64 le)
///   [48..56] ttl       (i64 le)
///   [56..76] alien_id  ([u8; 20])
const MSG_AMOUNT_OFF: usize = 0;
const MSG_RECIPIENT_OFF: usize = 8;
const MSG_NONCE_OFF: usize = 40;
const MSG_TTL_OFF: usize = 48;
const MSG_ALIEN_OFF: usize = 56;
const MSG_BODY_LEN: usize = 76;

fn extract_nonce_from_ed25519_ix(
    instructions_sysvar: &AccountInfo,
    expected_pubkey: &Pubkey,
    amount: u64,
    recipient: &Pubkey,
    ttl: i64,
    alien_id: &[u8; 20],
) -> Result<u64> {
    let current_idx = load_current_index_checked(instructions_sysvar)? as usize;
    require!(current_idx > 0, BridgeError::InvalidVoucherSignature);
    let expected_msg_len = VOUCHER_MESSAGE_PREFIX.len() + MSG_BODY_LEN;

    let ix = load_instruction_at_checked(current_idx - 1, instructions_sysvar)?;
    require!(
        ix.program_id == pubkey!("Ed25519SigVerify111111111111111111111111111"),
        BridgeError::InvalidVoucherSignature
    );

    let data = &ix.data;

    require!(data.len() >= 2, BridgeError::InvalidVoucherSignature);
    let num_sigs = u16::from_le_bytes([data[0], data[1]]);
    require!(num_sigs == 1, BridgeError::InvalidVoucherSignature);

    require!(data.len() >= 16, BridgeError::InvalidVoucherSignature);

    let sig_offset = u16::from_le_bytes([data[2],  data[3]])  as usize;
    let sig_ix_idx = u16::from_le_bytes([data[4],  data[5]]);
    let pk_offset  = u16::from_le_bytes([data[6],  data[7]])  as usize;
    let pk_ix_idx  = u16::from_le_bytes([data[8],  data[9]]);
    let msg_offset = u16::from_le_bytes([data[10], data[11]]) as usize;
    let msg_size   = u16::from_le_bytes([data[12], data[13]]) as usize;
    let msg_ix_idx = u16::from_le_bytes([data[14], data[15]]);

    require!(sig_ix_idx == u16::MAX, BridgeError::InvalidVoucherSignature);
    require!(pk_ix_idx  == u16::MAX, BridgeError::InvalidVoucherSignature);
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

    require!(msg_size == expected_msg_len, BridgeError::InvalidVoucherSignature);

    let msg = &data[msg_offset..msg_offset + msg_size];

    require!(
        &msg[..VOUCHER_MESSAGE_PREFIX.len()] == VOUCHER_MESSAGE_PREFIX,
        BridgeError::InvalidVoucherSignature
    );

    let body = &msg[VOUCHER_MESSAGE_PREFIX.len()..];

    let signed_amount = u64::from_le_bytes(
        body[MSG_AMOUNT_OFF..MSG_AMOUNT_OFF + 8].try_into().unwrap()
    );
    require!(signed_amount == amount, BridgeError::InvalidVoucherSignature);

    require!(
        &body[MSG_RECIPIENT_OFF..MSG_RECIPIENT_OFF + 32] == recipient.as_ref(),
        BridgeError::InvalidVoucherSignature
    );

    let nonce = u64::from_le_bytes(
        body[MSG_NONCE_OFF..MSG_NONCE_OFF + 8].try_into().unwrap()
    );

    let signed_ttl = i64::from_le_bytes(
        body[MSG_TTL_OFF..MSG_TTL_OFF + 8].try_into().unwrap()
    );
    require!(signed_ttl == ttl, BridgeError::InvalidVoucherSignature);

    require!(
        &body[MSG_ALIEN_OFF..MSG_ALIEN_OFF + 20] == alien_id.as_ref(),
        BridgeError::InvalidVoucherSignature
    );

    Ok(nonce)
}

pub fn handler(
    ctx: Context<RedeemVoucher>,
    amount: u64,
    recipient: Pubkey,
    ttl: i64,
    alien_id: [u8; 20],
) -> Result<()> {
    require!(amount > 0, BridgeError::InvalidAmount);

    let config = &mut ctx.accounts.bridge_config;

    require!(!config.mint_paused, BridgeError::MintPaused);

    let clock = Clock::get()?;
    let now = clock.unix_timestamp;

    require!(ttl >= now, BridgeError::VoucherExpired);

    require!(
        recipient == ctx.accounts.recipient_wallet.key(),
        BridgeError::InvalidPubkey
    );

    let nonce = extract_nonce_from_ed25519_ix(
        &ctx.accounts.instructions_sysvar.to_account_info(),
        &config.bridge_authority,
        amount,
        &recipient,
        ttl,
        &alien_id,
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

    let slots = &mut ctx.accounts.voucher_records.slots;

    require!(
        !slots.iter().any(|s| !s.is_empty() && s.ttl >= now && s.nonce == nonce),
        BridgeError::VoucherAlreadyRedeemed
    );

    let slot_idx = slots
        .iter()
        .position(|s| s.is_empty() || s.ttl < now)
        .ok_or(BridgeError::VoucherSlotsExhausted)?;

    slots[slot_idx] = VoucherEntry { nonce, ttl, redeemed_at: now };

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
        nonce,
        alien_id,
        recipient,
        amount,
        total_minted: new_total,
    });

    Ok(())
}
