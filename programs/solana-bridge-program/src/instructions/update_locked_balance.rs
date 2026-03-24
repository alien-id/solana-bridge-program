use anchor_lang::prelude::*;
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::state::BridgeConfig;

#[derive(Accounts)]
pub struct UpdateLockedBalance<'info> {
    pub bridge_authority: Signer<'info>,

    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
        constraint = bridge_config.bridge_authority == bridge_authority.key() @ BridgeError::NotBridgeAuthority,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,
}

pub fn handler(ctx: Context<UpdateLockedBalance>, new_balance: u64) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;

    config.locked_aln_balance = new_balance;
    config.last_balance_update = Clock::get()?.unix_timestamp;

    let max_allowed_u128 = (new_balance as u128)
        .checked_mul((10000u128).checked_add(config.max_diff_bps as u128).ok_or(BridgeError::Overflow)?)
        .ok_or(BridgeError::Overflow)?
        .checked_div(10000)
        .ok_or(BridgeError::Overflow)?;

    let max_allowed = u64::try_from(max_allowed_u128).map_err(|_| error!(BridgeError::SafeCastOverflow))?;

    if config.total_minted_waln > max_allowed {
        config.is_active = false;
        config.enable_votes = [false; NUM_ADMINS];
        config.config_votes = [false; NUM_ADMINS];
        config.pending_config_hash = [0u8; 32];
    }

    Ok(())
}
