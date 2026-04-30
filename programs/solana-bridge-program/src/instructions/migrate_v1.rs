use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_lang::solana_program::system_instruction;
use crate::constants::BRIDGE_CONFIG_SEED;
use crate::state::BridgeConfig;

#[derive(Accounts)]
pub struct MigrateV1<'info> {
    #[account(mut)]
    pub deployer: Signer<'info>,

    /// CHECK: PDA verified via seeds; deserialization is intentionally skipped
    /// because the on-chain account was created with the old BridgeConfig layout
    /// (missing supply_check_enabled). We realloc and write the byte manually.
    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<MigrateV1>) -> Result<()> {
    let account_info = ctx.accounts.bridge_config.to_account_info();
    let new_size = 8 + BridgeConfig::INIT_SPACE;
    let current_size = account_info.data_len();

    require!(current_size < new_size, crate::errors::BridgeError::AlreadyMigrated);

    let rent = Rent::get()?;
    let new_minimum_balance = rent.minimum_balance(new_size);
    let current_lamports = account_info.lamports();

    if new_minimum_balance > current_lamports {
        let lamports_diff = new_minimum_balance.saturating_sub(current_lamports);
        invoke(
            &system_instruction::transfer(
                ctx.accounts.deployer.key,
                account_info.key,
                lamports_diff,
            ),
            &[
                ctx.accounts.deployer.to_account_info(),
                account_info.clone(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;
    }

    account_info.resize(new_size)?;

    let mut data = account_info.try_borrow_mut_data()?;
    data[new_size - 1] = 1u8;

    Ok(())
}
