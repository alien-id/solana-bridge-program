use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod state;
pub mod instructions;
pub mod utils;

use instructions::*;

declare_id!("7PpgJNNMjErw5nS2y4mrKJa7xq3foYhDuC2MeLPBybat");

#[program]
pub mod solana_bridge_program {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, params: initialize::InitializeParams) -> Result<()> {
        initialize::handler(ctx, params)
    }

    pub fn mint_waln(ctx: Context<MintWaln>, amount: u64) -> Result<()> {
        mint_waln::handler(ctx, amount)
    }

    pub fn disable(ctx: Context<Disable>, target: state::PauseTarget) -> Result<()> {
        disable::handler(ctx, target)
    }

    pub fn vote_enable(ctx: Context<VoteEnable>, target: state::PauseTarget) -> Result<()> {
        vote_enable::handler(ctx, target)
    }

    pub fn update_locked_balance(ctx: Context<UpdateLockedBalance>, new_balance: u64) -> Result<()> {
        update_locked_balance::handler(ctx, new_balance)
    }

    pub fn vote_update_config(ctx: Context<VoteUpdateConfig>, params: update_config::UpdateConfigParams) -> Result<()> {
        update_config::handler(ctx, params)
    }

    pub fn bridge<'info>(ctx: Context<'_, '_, '_, 'info, Bridge<'info>>, amount: u64, alien_address: [u8; 32]) -> Result<()> {
        bridge::handler(ctx, amount, alien_address)
    }

    pub fn execute_order(ctx: Context<ExecuteOrder>, order_id: u64) -> Result<()> {
        execute_order::handler(ctx, order_id)
    }

    pub fn cancel_order<'info>(ctx: Context<'_, '_, '_, 'info, CancelOrder<'info>>, order_id: u64) -> Result<()> {
        cancel_order::handler(ctx, order_id)
    }

    pub fn revoke_config_vote(ctx: Context<RevokeConfigVote>) -> Result<()> {
        revoke_config_vote::handler(ctx)
    }
}
