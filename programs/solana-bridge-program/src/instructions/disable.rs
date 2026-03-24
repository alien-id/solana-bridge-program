use anchor_lang::prelude::*;
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::state::BridgeConfig;

#[derive(Accounts)]
pub struct Disable<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,
}

pub fn handler(ctx: Context<Disable>) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    let is_admin = config.admins.iter().any(|a| a == &admin_key);
    require!(is_admin, BridgeError::NotAdmin);

    config.is_active = false;
    config.enable_votes = [false; NUM_ADMINS];
    config.config_votes = [false; NUM_ADMINS];
    config.pending_config_hash = [0u8; 32];

    Ok(())
}
