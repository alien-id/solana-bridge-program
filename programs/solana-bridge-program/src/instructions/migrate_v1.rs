use anchor_lang::prelude::*;
use crate::constants::BRIDGE_CONFIG_SEED;

#[derive(Accounts)]
pub struct MigrateV1<'info> {
    #[account(mut)]
    pub deployer: Signer<'info>,

    /// CHECK: PDA verified via seeds; handler is inert, superseded by migrate_v2.
    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

pub fn handler(_ctx: Context<MigrateV1>) -> Result<()> {
    Err(error!(crate::errors::BridgeError::AlreadyMigrated))
}
