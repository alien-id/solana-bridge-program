use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;
use crate::constants::{BRIDGE_CONFIG_SEED, MAX_DIFF_BPS_CAP, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::state::BridgeConfig;

#[derive(AnchorSerialize, AnchorDeserialize)]
pub struct UpdateConfigParams {
    pub max_diff_bps: Option<u16>,
    pub balance_staleness_sec: Option<i64>,
    pub enable_threshold: Option<u8>,
    pub bridge_authority: Option<Pubkey>,
    pub admins: Option<[Pubkey; NUM_ADMINS]>,
    pub max_amount_per_slots: Option<u64>,
    pub slot_window: Option<u64>,
    pub max_amount_per_seconds: Option<u64>,
    pub time_window: Option<i64>,
    pub min_bridge_amount: Option<u64>,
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

    if let Some(staleness) = params.balance_staleness_sec {
        require!(staleness > 0, BridgeError::InvalidParam);
    }
    if let Some(max_diff_bps) = params.max_diff_bps {
        require!(max_diff_bps <= MAX_DIFF_BPS_CAP, BridgeError::MaxDiffBpsTooHigh);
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
    if let Some(admins) = params.admins {
        for i in 0..NUM_ADMINS {
            require!(admins[i] != Pubkey::default(), BridgeError::InvalidPubkey);
            for j in (i + 1)..NUM_ADMINS {
                require!(admins[i] != admins[j], BridgeError::DuplicateAdmin);
            }
        }
    }
    if let Some(time_window) = params.time_window {
        require!(time_window >= 0, BridgeError::InvalidParam);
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
        if let Some(max_diff_bps) = params.max_diff_bps {
            config.max_diff_bps = max_diff_bps;
        }
        if let Some(staleness) = params.balance_staleness_sec {
            config.balance_staleness_sec = staleness;
        }
        if let Some(threshold) = params.enable_threshold {
            config.enable_threshold = threshold;
        }
        if let Some(authority) = params.bridge_authority {
            config.bridge_authority = authority;
        }
        if let Some(admins) = params.admins {
            config.admins = admins;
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
