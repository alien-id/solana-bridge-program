use anchor_lang::prelude::*;
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::state::BridgeConfig;

#[derive(Accounts)]
pub struct VoteEnable<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,
}

pub fn handler(ctx: Context<VoteEnable>) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    let admin_index = config
        .admins
        .iter()
        .position(|a| a == &admin_key)
        .ok_or(BridgeError::NotAdmin)?;

    require!(!config.enable_votes[admin_index], BridgeError::AlreadyVoted);

    config.enable_votes[admin_index] = true;

    let vote_count = config.enable_votes.iter().filter(|&&v| v).count();
    if vote_count >= config.enable_threshold as usize {
        config.is_active = true;
        config.enable_votes = [false; NUM_ADMINS];
    }

    Ok(())
}
