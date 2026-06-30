use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod state;

use instructions::*;

declare_id!("ALNxxwxd2McX728T7dFkpuvowFsA1BWvg39x7byfqeHK");

#[cfg(not(feature = "no-entrypoint"))]
use solana_security_txt::security_txt;

#[cfg(not(feature = "no-entrypoint"))]
security_txt! {
    name: "WALN Bridge Program",
    project_url: "https://alien.org/",
    contacts: "email:aliensol@eti.gg, twitter:@alienorg",
    policy: "https://alien.org/sol-security-policy",
    preferred_languages: "en",
    source_code: "https://github.com/alien-id/enclaved-bridge"
}

#[program]
pub mod solana_bridge_program {
    use super::*;

    pub fn initialize(
        ctx: Context<Initialize>,
        params: initialize::InitializeParams,
    ) -> Result<()> {
        initialize::handler(ctx, params)
    }

    pub fn redeem_voucher(
        ctx: Context<RedeemVoucher>,
        voucher_id: [u8; 32],
        amount: u64,
        recipient: Pubkey,
    ) -> Result<()> {
        redeem_voucher::handler(ctx, voucher_id, amount, recipient)
    }

    pub fn disable(ctx: Context<Disable>, target: state::PauseTarget) -> Result<()> {
        disable::handler(ctx, target)
    }

    pub fn vote_enable(ctx: Context<VoteEnable>, target: state::PauseTarget) -> Result<()> {
        vote_enable::handler(ctx, target)
    }

    pub fn vote_update_config(
        ctx: Context<VoteUpdateConfig>,
        params: update_config::UpdateConfigParams,
    ) -> Result<()> {
        update_config::handler(ctx, params)
    }

    pub fn execute_config(
        ctx: Context<VoteUpdateConfig>,
        params: update_config::UpdateConfigParams,
    ) -> Result<()> {
        update_config::execute_config(ctx, params)
    }

    pub fn cancel_config(ctx: Context<VoteUpdateConfig>) -> Result<()> {
        update_config::cancel_config(ctx)
    }

    pub fn bridge(
        ctx: Context<Bridge<'_>>,
        amount: u64,
        alien_address: [u8; 16],
        page_hint: u64,
    ) -> Result<()> {
        bridge::handler(ctx, amount, alien_address, page_hint)
    }

    pub fn revoke_config_vote(ctx: Context<RevokeConfigVote>) -> Result<()> {
        revoke_config_vote::handler(ctx)
    }

    pub fn vote_set_observer(ctx: Context<VoteSetObserver>, new_observer: Pubkey) -> Result<()> {
        vote_set_observer::handler(ctx, new_observer)
    }

    pub fn vote_transfer_mint_authority(
        ctx: Context<VoteTransferMintAuthority>,
        new_authority: Pubkey,
    ) -> Result<()> {
        transfer_mint_authority::vote(ctx, new_authority)
    }

    pub fn execute_transfer_mint_authority(
        ctx: Context<ExecuteTransferMintAuthority>,
    ) -> Result<()> {
        transfer_mint_authority::execute(ctx)
    }

    pub fn cancel_transfer_mint_authority(ctx: Context<CancelTransferMintAuthority>) -> Result<()> {
        transfer_mint_authority::cancel(ctx)
    }
}
