use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::events::{BurnUnpaused, MintUnpaused};
use crate::state::{BridgeConfig, PauseTarget};
use anchor_lang::prelude::*;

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

pub fn handler(ctx: Context<VoteEnable>, target: PauseTarget) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    let admin_index = config
        .admins
        .iter()
        .position(|a| a == &admin_key)
        .ok_or(BridgeError::NotAdmin)?;

    match target {
        PauseTarget::Mint => {
            require!(config.mint_paused, BridgeError::NotPaused);
            require!(
                !config.enable_mint_votes[admin_index],
                BridgeError::AlreadyVoted
            );
            config.enable_mint_votes[admin_index] = true;
            let vote_count = config.enable_mint_votes.iter().filter(|&&v| v).count();
            if vote_count >= config.enable_threshold as usize {
                config.mint_paused = false;
                config.enable_mint_votes = [false; NUM_ADMINS];
                emit!(MintUnpaused { actor: admin_key });
            }
        }
        PauseTarget::Burn => {
            require!(config.burn_paused, BridgeError::NotPaused);
            require!(
                !config.enable_burn_votes[admin_index],
                BridgeError::AlreadyVoted
            );
            config.enable_burn_votes[admin_index] = true;
            let vote_count = config.enable_burn_votes.iter().filter(|&&v| v).count();
            if vote_count >= config.enable_threshold as usize {
                config.burn_paused = false;
                config.enable_burn_votes = [false; NUM_ADMINS];
                emit!(BurnUnpaused { actor: admin_key });
            }
        }
    }

    Ok(())
}
