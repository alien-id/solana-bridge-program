use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::events::{BurnPaused, MintPaused};
use crate::state::{BridgeConfig, PauseTarget};
use anchor_lang::prelude::*;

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
    let is_observer = config.observer != Pubkey::default() && config.observer == admin_key;
    require!(is_admin || is_observer, BridgeError::NotAdmin);

    match target {
        PauseTarget::Mint => {
            require!(!config.mint_paused, BridgeError::AlreadyPaused);
            config.mint_paused = true;
            config.enable_mint_votes = [false; NUM_ADMINS];
            emit!(MintPaused { actor: admin_key });
        }
        PauseTarget::Burn => {
            require!(!config.burn_paused, BridgeError::AlreadyPaused);
            config.burn_paused = true;
            config.enable_burn_votes = [false; NUM_ADMINS];
            emit!(BurnPaused { actor: admin_key });
        }
    }

    Ok(())
}
