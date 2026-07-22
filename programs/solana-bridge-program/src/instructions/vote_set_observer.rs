use anchor_lang::prelude::*;
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::events::{ObserverSet, ObserverVoteCleared};
use crate::state::BridgeConfig;

#[derive(Accounts)]
pub struct VoteSetObserver<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,
}

pub fn handler(ctx: Context<VoteSetObserver>, new_observer: Pubkey) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    let admin_index = config
        .admins
        .iter()
        .position(|a| a == &admin_key)
        .ok_or(BridgeError::NotAdmin)?;

    require!(new_observer != Pubkey::default(), BridgeError::InvalidPubkey);

    let votes_before = config.observer_votes.iter().filter(|&&v| v).count();
    if votes_before == 0 {
        config.pending_observer = new_observer;
    } else {
        require!(
            config.pending_observer == new_observer,
            BridgeError::ObserverVoteMismatch
        );
    }

    require!(!config.observer_votes[admin_index], BridgeError::AlreadyVoted);
    config.observer_votes[admin_index] = true;

    let vote_count = config.observer_votes.iter().filter(|&&v| v).count();
    if vote_count >= config.enable_threshold as usize {
        config.observer = new_observer;
        config.observer_votes = [false; NUM_ADMINS];
        config.pending_observer = Pubkey::default();
        emit!(ObserverSet { new_observer, actor: admin_key });
    }

    Ok(())
}

pub fn clear_open_observer_vote(ctx: Context<VoteSetObserver>) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    require!(
        config.admins.iter().any(|a| a == &admin_key),
        BridgeError::NotAdmin
    );
    require!(
        config.observer_votes.iter().any(|&v| v),
        BridgeError::NoPendingObserverVote
    );

    config.observer_votes = [false; NUM_ADMINS];
    config.pending_observer = Pubkey::default();
    emit!(ObserverVoteCleared { actor: admin_key });
    Ok(())
}
