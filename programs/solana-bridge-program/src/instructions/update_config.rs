use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;
use crate::constants::{BRIDGE_CONFIG_SEED, MAX_TIMELOCK_SECS, NUM_ADMINS};
use crate::errors::BridgeError;
use crate::events::{AdminReplaced, BridgeAuthorityRotated, ConfigCancelled, ConfigQueued, ConfigVoteCleared};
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
    pub mint_rate_limit: Option<u64>,
    pub mint_rate_period_slots: Option<u64>,
    pub burn_rate_limit: Option<u64>,
    pub burn_rate_period_slots: Option<u64>,
    pub per_tx_cap_mint: Option<u64>,
    pub per_tx_cap_burn: Option<u64>,
    pub min_bridge_amount: Option<u64>,
    pub config_timelock_secs: Option<u32>,
    pub replace_admin: Option<ReplaceAdmin>,
    pub supply_check_enabled: Option<bool>,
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

fn requires_timelock(config: &BridgeConfig, params: &UpdateConfigParams) -> bool {
    if let Some(v) = params.per_tx_cap_mint {
        if v > config.per_tx_cap_mint {
            return true;
        }
    }
    if let Some(v) = params.per_tx_cap_burn {
        if v > config.per_tx_cap_burn {
            return true;
        }
    }
    if let Some(v) = params.mint_rate_limit {
        if v > config.mint_rate.limit {
            return true;
        }
    }
    if let Some(v) = params.mint_rate_period_slots {
        if v < config.mint_rate.period_slots {
            return true;
        }
    }
    if let Some(v) = params.burn_rate_limit {
        if v > config.burn_rate.limit {
            return true;
        }
    }
    if let Some(v) = params.burn_rate_period_slots {
        if v < config.burn_rate.period_slots {
            return true;
        }
    }
    if let Some(a) = params.bridge_authority {
        if a != config.bridge_authority {
            return true;
        }
    }
    if params.replace_admin.is_some() {
        return true;
    }
    if let Some(t) = params.enable_threshold {
        if t != config.enable_threshold {
            return true;
        }
    }
    if let Some(s) = params.config_timelock_secs {
        if s != config.config_timelock_secs {
            return true;
        }
    }
    if let Some(b) = params.supply_check_enabled {
        if b != config.supply_check_enabled {
            return true;
        }
    }
    false
}

fn validate_params(config: &BridgeConfig, params: &UpdateConfigParams) -> Result<()> {
    if let Some(v) = params.per_tx_cap_mint {
        require!(v > 0, BridgeError::InvalidParam);
    }
    if let Some(v) = params.per_tx_cap_burn {
        require!(v > 0, BridgeError::InvalidParam);
    }
    if let Some(s) = params.config_timelock_secs {
        require!(s <= MAX_TIMELOCK_SECS, BridgeError::TimelockExceedsMax);
    }

    let new_limit = params.mint_rate_limit.unwrap_or(config.mint_rate.limit);
    let new_period = params
        .mint_rate_period_slots
        .unwrap_or(config.mint_rate.period_slots);
    require!(new_limit > 0, BridgeError::InvalidRateLimitConfig);
    require!(new_period > 0, BridgeError::InvalidRateLimitConfig);

    let new_burn_limit = params.burn_rate_limit.unwrap_or(config.burn_rate.limit);
    let new_burn_period = params
        .burn_rate_period_slots
        .unwrap_or(config.burn_rate.period_slots);
    require!(new_burn_limit > 0, BridgeError::InvalidRateLimitConfig);
    require!(new_burn_period > 0, BridgeError::InvalidRateLimitConfig);

    let new_authority = params.bridge_authority.unwrap_or(config.bridge_authority);
    if let Some(replace) = &params.replace_admin {
        let idx = replace.index as usize;
        let new_pk = replace.new_pubkey;
        for (i, admin) in config.admins.iter().enumerate() {
            if i != idx {
                require!(*admin != new_pk, BridgeError::DuplicateAdmin);
            }
        }
    }
    for (i, admin) in config.admins.iter().enumerate() {
        let resulting = match &params.replace_admin {
            Some(r) if i == r.index as usize => r.new_pubkey,
            _ => *admin,
        };
        require!(resulting != new_authority, BridgeError::AdminIsBridgeAuthority);
    }
    Ok(())
}

fn apply_config(config: &mut BridgeConfig, params: &UpdateConfigParams) -> Result<()> {
    validate_params(config, params)?;

    if let Some(threshold) = params.enable_threshold {
        config.enable_threshold = threshold;
    }
    if let Some(authority) = params.bridge_authority {
        let old_authority = config.bridge_authority;
        config.bridge_authority = authority;
        if old_authority != authority {
            emit!(BridgeAuthorityRotated {
                old_authority,
                new_authority: authority,
            });
        }
    }
    if let Some(v) = params.mint_rate_limit {
        config.mint_rate.limit = v;
        config.mint_rate.remaining = v;
        config.mint_rate.last_slot = 0;
    }
    if let Some(v) = params.mint_rate_period_slots {
        config.mint_rate.period_slots = v;
        config.mint_rate.remaining = config.mint_rate.limit;
        config.mint_rate.last_slot = 0;
    }
    if let Some(v) = params.burn_rate_limit {
        config.burn_rate.limit = v;
        config.burn_rate.remaining = v;
        config.burn_rate.last_slot = 0;
    }
    if let Some(v) = params.burn_rate_period_slots {
        config.burn_rate.period_slots = v;
        config.burn_rate.remaining = config.burn_rate.limit;
        config.burn_rate.last_slot = 0;
    }
    if let Some(v) = params.per_tx_cap_mint {
        config.per_tx_cap_mint = v;
    }
    if let Some(v) = params.per_tx_cap_burn {
        config.per_tx_cap_burn = v;
    }
    if let Some(min_bridge_amount) = params.min_bridge_amount {
        config.min_bridge_amount = min_bridge_amount;
    }
    if let Some(s) = params.config_timelock_secs {
        config.config_timelock_secs = s;
    }
    if let Some(supply_check_enabled) = params.supply_check_enabled {
        config.supply_check_enabled = supply_check_enabled;
    }
    if let Some(replace) = &params.replace_admin {
        let idx = replace.index as usize;
        let old_pubkey = config.admins[idx];
        config.admins[idx] = replace.new_pubkey;
        emit!(AdminReplaced {
            index: replace.index,
            old_pubkey,
            new_pubkey: replace.new_pubkey,
        });
    }

    config.enable_mint_votes = [false; NUM_ADMINS];
    config.enable_burn_votes = [false; NUM_ADMINS];
    Ok(())
}

pub fn handler(ctx: Context<VoteUpdateConfig>, params: UpdateConfigParams) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    require!(
        config.pending_config_eta == 0,
        BridgeError::ConfigAlreadyPending
    );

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
            threshold > 2 && threshold <= NUM_ADMINS as u8,
            BridgeError::InvalidThreshold
        );
    }
    if let Some(authority) = params.bridge_authority {
        require!(authority != Pubkey::default(), BridgeError::InvalidPubkey);
    }
    if let Some(min_bridge_amount) = params.min_bridge_amount {
        require!(min_bridge_amount > 0, BridgeError::InvalidParam);
    }
    if let Some(replace) = &params.replace_admin {
        require!(replace.new_pubkey != Pubkey::default(), BridgeError::InvalidPubkey);
    }
    if let Some(s) = params.config_timelock_secs {
        require!(s <= MAX_TIMELOCK_SECS, BridgeError::TimelockExceedsMax);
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
        if requires_timelock(config, &params) {
            validate_params(config, &params)?;
            let now = Clock::get()?.unix_timestamp;
            config.pending_config_eta = now
                .checked_add(i64::from(config.config_timelock_secs))
                .ok_or(BridgeError::Overflow)?;
            config.config_votes = [false; NUM_ADMINS];
            emit!(ConfigQueued { eta: config.pending_config_eta });
        } else {
            apply_config(config, &params)?;
            config.config_votes = [false; NUM_ADMINS];
            config.pending_config_hash = [0u8; 32];
        }
    }

    Ok(())
}

pub fn execute_config(ctx: Context<VoteUpdateConfig>, params: UpdateConfigParams) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    require!(
        config.admins.iter().any(|a| a == &admin_key),
        BridgeError::NotAdmin
    );
    require!(config.pending_config_eta != 0, BridgeError::NoPendingConfig);

    let now = Clock::get()?.unix_timestamp;
    require!(
        now >= config.pending_config_eta,
        BridgeError::TimelockNotElapsed
    );

    let params_hash = compute_params_hash(&params)?;
    require!(
        params_hash == config.pending_config_hash,
        BridgeError::ConfigParamsMismatch
    );

    apply_config(config, &params)?;

    config.pending_config_hash = [0u8; 32];
    config.pending_config_eta = 0;
    config.config_votes = [false; NUM_ADMINS];
    Ok(())
}

pub fn cancel_config(ctx: Context<VoteUpdateConfig>) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    require!(
        config.admins.iter().any(|a| a == &admin_key),
        BridgeError::NotAdmin
    );
    require!(config.pending_config_eta != 0, BridgeError::NoPendingConfig);

    config.pending_config_hash = [0u8; 32];
    config.pending_config_eta = 0;
    config.config_votes = [false; NUM_ADMINS];
    emit!(ConfigCancelled { actor: admin_key });
    Ok(())
}

pub fn clear_open_config_vote(ctx: Context<VoteUpdateConfig>) -> Result<()> {
    let config = &mut ctx.accounts.bridge_config;
    let admin_key = ctx.accounts.admin.key();

    require!(
        config.admins.iter().any(|a| a == &admin_key),
        BridgeError::NotAdmin
    );
   
    require!(
        config.pending_config_eta == 0,
        BridgeError::ConfigAlreadyPending
    );
    require!(
        config.config_votes.iter().any(|&v| v),
        BridgeError::NoPendingConfig
    );

    config.config_votes = [false; NUM_ADMINS];
    config.pending_config_hash = [0u8; 32];
    emit!(ConfigVoteCleared { actor: admin_key });
    Ok(())
}
