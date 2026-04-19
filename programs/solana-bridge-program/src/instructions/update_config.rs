use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::events::{FramePubkeyUpdated, AdminReplaced};
use crate::state::BridgeConfig;

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ReplaceAdmin {
    pub index: u8,
    pub new_pubkey: Pubkey,
}

#[derive(AnchorSerialize, AnchorDeserialize)]
pub struct UpdateConfigParams {
    pub enable_threshold: Option<u8>,
    pub bridge_authority: Option<Pubkey>,
    pub max_amount_per_slots: Option<u64>,
    pub slot_window: Option<u64>,
    pub max_amount_per_seconds: Option<u64>,
    pub time_window: Option<i64>,
    pub min_bridge_amount: Option<u64>,
    pub frame_pubkey: Option<Pubkey>,
    pub replace_admin: Option<ReplaceAdmin>,
}

#[derive(Accounts)]
pub struct VoteUpdateConfig<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,
}

fn compute_params_hash(params: &UpdateConfigParams) -> Result<[u8; 32]> {
    let mut buf = Vec::new();
    params.serialize(&mut buf).map_err(|_| error!(BridgeError::Overflow))?;
    Ok(hashv(&[&buf]).to_bytes())
}

pub fn handler(ctx: Context<VoteUpdateConfig>, params: UpdateConfigParams) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    let admin_index = config
        .admins
        .iter()
        .position(|a| a == &admin_key)
        .ok_or(BridgeError::NotAdmin)?;

    require!(!config.config_votes[admin_index], BridgeError::AlreadyVoted);

    if let Some(replace) = &params.replace_admin {
        require!(
            (replace.index as usize) < NUM_ADMINS,
            BridgeError::InvalidAdminIndex
        );
        require!(
            admin_index != replace.index as usize,
            BridgeError::ReplacedAdminCannotVote
        );
    }

    if let Some(threshold) = params.enable_threshold {
        require!(
            threshold >= 2 && threshold <= NUM_ADMINS as u8,
            BridgeError::InvalidThreshold
        );
    }
    if let Some(authority) = params.bridge_authority {
        require!(authority != Pubkey::default(), BridgeError::InvalidPubkey);
    }
    if let Some(time_window) = params.time_window {
        require!(time_window >= 0, BridgeError::InvalidParam);
    }
    if let Some(fp) = params.frame_pubkey {
        require!(fp != Pubkey::default(), BridgeError::InvalidFramePubkey);
    }
    if let Some(replace) = &params.replace_admin {
        require!(replace.new_pubkey != Pubkey::default(), BridgeError::InvalidPubkey);
    }

    let params_hash = compute_params_hash(&params)?;

    let votes_before = config.config_votes.iter().filter(|&&v| v).count();
    if votes_before == 0 {
        config.pending_config_hash = params_hash;
    } else {
        require!(
            params_hash == config.pending_config_hash,
            BridgeError::ConfigParamsMismatch
        );
    }

    config.config_votes[admin_index] = true;

    let vote_count = config.config_votes.iter().filter(|&&v| v).count();
    if vote_count >= config.enable_threshold as usize {
        if let Some(threshold) = params.enable_threshold {
            config.enable_threshold = threshold;
        }
        if let Some(authority) = params.bridge_authority {
            config.bridge_authority = authority;
        }
        if let Some(max_amount_per_slots) = params.max_amount_per_slots {
            config.max_amount_per_slots = max_amount_per_slots;
            config.slot_window_start = 0;
            config.slot_window_minted = 0;
        }
        if let Some(slot_window) = params.slot_window {
            config.slot_window = slot_window;
            config.slot_window_start = 0;
            config.slot_window_minted = 0;
        }
        if let Some(max_amount_per_seconds) = params.max_amount_per_seconds {
            config.max_amount_per_seconds = max_amount_per_seconds;
            config.time_window_start = 0;
            config.time_window_minted = 0;
        }
        if let Some(time_window) = params.time_window {
            config.time_window = time_window;
            config.time_window_start = 0;
            config.time_window_minted = 0;
        }
        if let Some(min_bridge_amount) = params.min_bridge_amount {
            config.min_bridge_amount = min_bridge_amount;
        }

        if config.max_amount_per_slots > 0 {
            require!(config.slot_window > 0, BridgeError::InvalidRateLimitConfig);
        }
        if config.max_amount_per_seconds > 0 {
            require!(config.time_window > 0, BridgeError::InvalidRateLimitConfig);
        }

        if let Some(fp) = params.frame_pubkey {
            let old_pubkey = config.frame_pubkey;
            config.frame_pubkey = fp;
            emit!(FramePubkeyUpdated { old_pubkey, new_pubkey: fp });
        }

        if let Some(replace) = &params.replace_admin {
            let idx = replace.index as usize;
            let new_pk = replace.new_pubkey;

            require!(
                new_pk != config.bridge_authority,
                BridgeError::AdminIsBridgeAuthority
            );
            for (i, admin) in config.admins.iter().enumerate() {
                if i != idx {
                    require!(*admin != new_pk, BridgeError::DuplicateAdmin);
                }
            }

            let old_pubkey = config.admins[idx];
            config.admins[idx] = new_pk;
            config.config_votes[idx] = false;
            config.enable_mint_votes[idx] = false;
            config.enable_burn_votes[idx] = false;

            emit!(AdminReplaced { index: replace.index, old_pubkey, new_pubkey: new_pk });
        }

        for admin in &config.admins {
            require!(
                *admin != config.bridge_authority,
                BridgeError::AdminIsBridgeAuthority
            );
        }

        config.config_votes = [false; NUM_ADMINS];
        config.pending_config_hash = [0u8; 32];
        config.enable_mint_votes = [false; NUM_ADMINS];
        config.enable_burn_votes = [false; NUM_ADMINS];
    }

    Ok(())
}
