use crate::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, MINT_AUTH_PROPOSAL_SEED};
use crate::errors::BridgeError;
use crate::events::{
    MintAuthorityTransferCancelled, MintAuthorityTransferQueued, MintAuthorityTransferred,
};
use crate::state::{BridgeConfig, MintAuthorityProposal};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{spl_token_2022, Mint};

#[derive(Accounts)]
pub struct VoteTransferMintAuthority<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,

    #[account(
        init_if_needed,
        payer = admin,
        space = 8 + MintAuthorityProposal::INIT_SPACE,
        seeds = [MINT_AUTH_PROPOSAL_SEED],
        bump,
    )]
    pub proposal: Account<'info, MintAuthorityProposal>,

    pub system_program: Program<'info, System>,
}

/// Cast a vote to transfer the WALN mint authority to `new_authority`. The first
/// vote of a round fixes the target; subsequent votes must match it. Once the
/// admin threshold is reached the transfer is queued behind the config timelock
/// and can be executed via `execute_transfer_mint_authority`.
pub fn vote(ctx: Context<VoteTransferMintAuthority>, new_authority: Pubkey) -> Result<()> {
    let config = &ctx.accounts.bridge_config;
    let proposal = &mut ctx.accounts.proposal;
    let admin_key = ctx.accounts.admin.key();

    let admin_index = config
        .admins
        .iter()
        .position(|a| a == &admin_key)
        .ok_or(BridgeError::NotAdmin)?;

    require!(
        new_authority != Pubkey::default(),
        BridgeError::InvalidPubkey
    );

    // Once a round is queued it must be executed or cancelled before re-voting.
    require!(proposal.eta == 0, BridgeError::TransferAlreadyQueued);

    let votes_before = proposal.votes.iter().filter(|&&v| v).count();
    if votes_before == 0 {
        proposal.new_authority = new_authority;
        proposal.payer = admin_key;
    } else {
        require!(
            proposal.new_authority == new_authority,
            BridgeError::MintAuthorityVoteMismatch
        );
    }

    require!(!proposal.votes[admin_index], BridgeError::AlreadyVoted);
    proposal.votes[admin_index] = true;

    let vote_count = proposal.votes.iter().filter(|&&v| v).count();
    if vote_count >= config.enable_threshold as usize {
        let now = Clock::get()?.unix_timestamp;
        proposal.eta = now
            .checked_add(i64::from(config.config_timelock_secs))
            .ok_or(BridgeError::Overflow)?;
        emit!(MintAuthorityTransferQueued {
            new_authority: proposal.new_authority,
            eta: proposal.eta,
        });
    }

    Ok(())
}

#[derive(Accounts)]
pub struct ExecuteTransferMintAuthority<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,

    #[account(
        mut,
        close = payer,
        has_one = payer,
        seeds = [MINT_AUTH_PROPOSAL_SEED],
        bump,
    )]
    pub proposal: Account<'info, MintAuthorityProposal>,

    /// CHECK: rent-refund recipient; constrained to equal `proposal.payer` via `has_one`.
    #[account(mut)]
    pub payer: UncheckedAccount<'info>,

    #[account(
        mut,
        address = bridge_config.waln_mint,
        mint::token_program = token_program,
    )]
    pub waln_mint: InterfaceAccount<'info, Mint>,

    #[account(
        seeds = [MINT_AUTHORITY_SEED],
        bump = bridge_config.mint_authority_bump,
    )]
    pub mint_authority: SystemAccount<'info>,

    pub token_program: Program<'info, Token2022>,
}

/// Execute a queued transfer once the timelock has elapsed. CPIs `set_authority`
/// with the program's `mint_authority` PDA signing, handing the WALN mint's
/// `MintTokens` authority to the proposed address. This is irreversible: after
/// this the program can no longer mint (redeems/bridge mints will fail).
pub fn execute(ctx: Context<ExecuteTransferMintAuthority>) -> Result<()> {
    let admin_key = ctx.accounts.admin.key();
    require!(
        ctx.accounts
            .bridge_config
            .admins
            .iter()
            .any(|a| a == &admin_key),
        BridgeError::NotAdmin
    );

    let proposal = &ctx.accounts.proposal;
    require!(proposal.eta != 0, BridgeError::NoPendingTransfer);

    let now = Clock::get()?.unix_timestamp;
    require!(now >= proposal.eta, BridgeError::TimelockNotElapsed);

    let new_authority = proposal.new_authority;

    let bump = ctx.accounts.bridge_config.mint_authority_bump;
    let seeds: &[&[u8]] = &[MINT_AUTHORITY_SEED, &[bump]];
    let signer_seeds: &[&[&[u8]]] = &[seeds];

    let ix = spl_token_2022::instruction::set_authority(
        &spl_token_2022::id(),
        &ctx.accounts.waln_mint.key(),
        Some(&new_authority),
        spl_token_2022::instruction::AuthorityType::MintTokens,
        &ctx.accounts.mint_authority.key(),
        &[],
    )
    .map_err(|_| error!(BridgeError::CpiError))?;
    invoke_signed(
        &ix,
        &[
            ctx.accounts.waln_mint.to_account_info(),
            ctx.accounts.mint_authority.to_account_info(),
        ],
        signer_seeds,
    )?;

    emit!(MintAuthorityTransferred {
        new_authority,
        actor: admin_key,
    });

    Ok(())
}

#[derive(Accounts)]
pub struct CancelTransferMintAuthority<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,

    #[account(
        mut,
        close = payer,
        has_one = payer,
        seeds = [MINT_AUTH_PROPOSAL_SEED],
        bump,
    )]
    pub proposal: Account<'info, MintAuthorityProposal>,

    /// CHECK: rent-refund recipient; constrained to equal `proposal.payer` via `has_one`.
    #[account(mut)]
    pub payer: UncheckedAccount<'info>,
}

/// Abort the current transfer round (whether votes are still accumulating or it
/// is already queued) and close the proposal account, refunding rent to the
/// original payer (the admin who opened the round).
pub fn cancel(ctx: Context<CancelTransferMintAuthority>) -> Result<()> {
    let admin_key = ctx.accounts.admin.key();
    require!(
        ctx.accounts
            .bridge_config
            .admins
            .iter()
            .any(|a| a == &admin_key),
        BridgeError::NotAdmin
    );

    emit!(MintAuthorityTransferCancelled { actor: admin_key });
    Ok(())
}
