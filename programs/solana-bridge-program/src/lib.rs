use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod state;
pub mod instructions;

use instructions::*;

declare_id!("7gDJ56S4S1FTj2JHAwoGRbcgYeBQc1BiPAfK5KpQqcTz");

#[program]
pub mod solana_bridge_program {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, params: initialize::InitializeParams) -> Result<()> {
        initialize::handler(ctx, params)
    }

    pub fn redeem_voucher(ctx: Context<RedeemVoucher>, voucher_id: [u8; 32], amount: u64, recipient: Pubkey) -> Result<()> {
        redeem_voucher::handler(ctx, voucher_id, amount, recipient)
    }

    pub fn disable(ctx: Context<Disable>, target: state::PauseTarget) -> Result<()> {
        disable::handler(ctx, target)
    }

    pub fn vote_enable(ctx: Context<VoteEnable>, target: state::PauseTarget) -> Result<()> {
        vote_enable::handler(ctx, target)
    }

    pub fn vote_update_config(ctx: Context<VoteUpdateConfig>, params: update_config::UpdateConfigParams) -> Result<()> {
        update_config::handler(ctx, params)
    }

    pub fn execute_config(ctx: Context<VoteUpdateConfig>, params: update_config::UpdateConfigParams) -> Result<()> {
        update_config::execute_config(ctx, params)
    }

    pub fn cancel_config(ctx: Context<VoteUpdateConfig>) -> Result<()> {
        update_config::cancel_config(ctx)
    }

    pub fn bridge(ctx: Context<Bridge<'_>>, amount: u64, alien_address: [u8; 16]) -> Result<()> {
        bridge::handler(ctx, amount, alien_address)
    }

    pub fn revoke_config_vote(ctx: Context<RevokeConfigVote>) -> Result<()> {
        revoke_config_vote::handler(ctx)
    }

    pub fn migrate_v1(ctx: Context<MigrateV1>) -> Result<()> {
        migrate_v1::handler(ctx)
    }

    pub fn migrate_v2(ctx: Context<MigrateV2>) -> Result<()> {
        migrate_v2::handler(ctx)
    }
}
