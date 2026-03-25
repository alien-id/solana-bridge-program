use anchor_lang::prelude::*;
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::events::{MintPaused, BurnPaused};
use crate::state::{BridgeConfig, PauseTarget};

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

pub fn handler(ctx: Context<Disable>, target: PauseTarget) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    let is_admin = config.admins.iter().any(|a| a == &admin_key);
    require!(is_admin, BridgeError::NotAdmin);

    match target {
        PauseTarget::Mint => {
            config.mint_paused = true;
            config.enable_mint_votes = [false; NUM_ADMINS];
            emit!(MintPaused { actor: admin_key });
        }
        PauseTarget::Burn => {
            config.burn_paused = true;
            config.enable_burn_votes = [false; NUM_ADMINS];
            emit!(BurnPaused { actor: admin_key });
        }
    }

    Ok(())
}
