use anchor_lang::prelude::*;
use crate::constants::BRIDGE_CONFIG_SEED;
use crate::errors::BridgeError;
use crate::state::BridgeConfig;

#[derive(Accounts)]
pub struct RevokeObserverVote<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,
}

pub fn handler(ctx: Context<RevokeObserverVote>) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    let admin_index = config
        .admins
        .iter()
        .position(|a| a == &admin_key)
        .ok_or(BridgeError::NotAdmin)?;

    require!(config.observer_votes[admin_index], BridgeError::NotVoted);

    config.observer_votes[admin_index] = false;

    let vote_count = config.observer_votes.iter().filter(|&&v| v).count();
    if vote_count == 0 {
        config.pending_observer = Pubkey::default();
    }

    Ok(())
}
