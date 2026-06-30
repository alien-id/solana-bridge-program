use crate::utils::{
    get_bridge_config_address, get_mint_auth_proposal_address, get_mint_authority_address,
    get_order_page_address, get_voucher_address,
};
use anchor_client::solana_sdk::signature::Keypair;
use anchor_client::{solana_sdk::pubkey::Pubkey, Program};
use anchor_lang::solana_program::system_program;
use anyhow::{anyhow, Result};
use solana_bridge_program::{
    constants::NUM_ADMINS,
    instructions::update_config::{ReplaceAdmin, UpdateConfigParams},
    state::{read_count, BridgeConfig, MintAuthorityProposal, OrderEntry, PauseTarget},
};
use std::sync::Arc;

fn derive_order_count(config: &BridgeConfig) -> u64 {
    config.total_orders
}

pub fn handle_info(program: &Program<Arc<Keypair>>) -> Result<()> {
    let program_id = program.id();
    let (bridge_config_pubkey, _) = get_bridge_config_address(&program_id);

    let config: BridgeConfig = program
        .account::<BridgeConfig>(bridge_config_pubkey)
        .map_err(|_| anyhow!(
            "Bridge config not found at {}.\nThe program may not be initialized yet. Run `initialize` first.",
            bridge_config_pubkey
        ))?;
    let (mint_authority, _) = get_mint_authority_address(&program_id);
    println!("\n=== Bridge Program State ===\n");
    println!("Program ID:            {}", program_id);
    println!("Bridge Config:         {}", bridge_config_pubkey);
    println!("Mint Authority:        {}", mint_authority);
    println!("Mint Authority Bump:   {}", config.mint_authority_bump);
    println!("WALN Mint:             {}", config.waln_mint);
    println!("Bridge Authority:      {}", config.bridge_authority);
    println!("Mint Paused:           {}", config.mint_paused);
    println!("Burn Paused:           {}", config.burn_paused);
    println!(
        "Supply Check:          {}",
        if config.supply_check_enabled {
            "enabled"
        } else {
            "disabled"
        }
    );

    println!("\n--- Admins ---");
    for (i, admin) in config.admins.iter().enumerate() {
        println!(
            "  Admin {}: {} | enable_mint_vote: {} | enable_burn_vote: {} | config_vote: {}",
            i + 1,
            admin,
            config.enable_mint_votes[i],
            config.enable_burn_votes[i],
            config.config_votes[i],
        );
    }

    println!("\n--- Config ---");
    println!(
        "Enable Threshold:      {}/{}",
        config.enable_threshold, NUM_ADMINS
    );
    println!(
        "Min Bridge Amount:     {} ({:.6} WALN)",
        config.min_bridge_amount,
        config.min_bridge_amount as f64 / 1e9
    );
    println!("Order Count:           {}", derive_order_count(&config));
    println!("Current Page:          {}", config.current_page);
    println!("Config Timelock:       {} s", config.config_timelock_secs);

    println!("\n--- Balances ---");
    println!(
        "Total Minted WALN:     {} ({:.6} WALN)",
        config.total_minted_waln,
        config.total_minted_waln as f64 / 1e9
    );
    println!(
        "Total Burned WALN:     {} ({:.6} WALN)",
        config.total_burned,
        config.total_burned as f64 / 1e9
    );

    println!("\n--- Per-Tx Caps ---");
    println!(
        "Per-Tx Cap Mint:       {} ({:.6} WALN){}",
        config.per_tx_cap_mint,
        config.per_tx_cap_mint as f64 / 1e9,
        if config.per_tx_cap_mint == 0 {
            "  [BLOCKED]"
        } else {
            ""
        },
    );
    println!(
        "Per-Tx Cap Burn:       {} ({:.6} WALN){}",
        config.per_tx_cap_burn,
        config.per_tx_cap_burn as f64 / 1e9,
        if config.per_tx_cap_burn == 0 {
            "  [BLOCKED]"
        } else {
            ""
        },
    );

    println!("\n--- Rate Limiters (token buckets) ---");
    println!(
        "Mint: limit {} ({:.6} WALN) / {} slots, remaining {} ({:.6} WALN), last_slot {}{}",
        config.mint_rate.limit,
        config.mint_rate.limit as f64 / 1e9,
        config.mint_rate.period_slots,
        config.mint_rate.remaining,
        config.mint_rate.remaining as f64 / 1e9,
        config.mint_rate.last_slot,
        if config.mint_rate.limit == 0 {
            "  [disabled]"
        } else {
            ""
        },
    );
    println!(
        "Burn: limit {} ({:.6} WALN) / {} slots, remaining {} ({:.6} WALN), last_slot {}{}",
        config.burn_rate.limit,
        config.burn_rate.limit as f64 / 1e9,
        config.burn_rate.period_slots,
        config.burn_rate.remaining,
        config.burn_rate.remaining as f64 / 1e9,
        config.burn_rate.last_slot,
        if config.burn_rate.limit == 0 {
            "  [disabled]"
        } else {
            ""
        },
    );

    println!("\n--- Observer ---");
    if config.observer != Pubkey::default() {
        println!("Observer:              {}", config.observer);
    } else {
        println!("Observer:              (not set)");
    }
    if config.pending_observer != Pubkey::default() {
        println!("Pending Observer:      {}", config.pending_observer);
        let votes: Vec<String> = config
            .admins
            .iter()
            .zip(config.observer_votes.iter())
            .enumerate()
            .filter(|(_, (_, &voted))| voted)
            .map(|(i, (pk, _))| format!("  admin[{}] {}", i, pk))
            .collect();
        println!(
            "Observer Votes ({}/{}):",
            votes.len(),
            config.enable_threshold
        );
        for v in &votes {
            println!("{}", v);
        }
    } else {
        println!("Pending Observer:      none");
    }

    println!("\n--- Pending Config Vote ---");
    if config.pending_config_hash != [0u8; 32] {
        let hash_hex: String = config
            .pending_config_hash
            .iter()
            .map(|b| format!("{:02x}", b))
            .collect();
        println!("Pending Config Hash:   {}", hash_hex);
    } else {
        println!("Pending Config Hash:   none");
    }

    println!("\n--- Mint Authority Transfer ---");
    let (proposal_pubkey, _) = get_mint_auth_proposal_address(&program_id);
    match program.account::<MintAuthorityProposal>(proposal_pubkey) {
        Ok(proposal) => {
            println!("Proposal Account:      {}", proposal_pubkey);
            println!("New Mint Authority:    {}", proposal.new_authority);
            let votes: Vec<String> = config
                .admins
                .iter()
                .zip(proposal.votes.iter())
                .enumerate()
                .filter(|(_, (_, &voted))| voted)
                .map(|(i, (pk, _))| format!("  admin[{}] {}", i, pk))
                .collect();
            println!(
                "Transfer Votes ({}/{}):",
                votes.len(),
                config.enable_threshold
            );
            for v in &votes {
                println!("{}", v);
            }
            if proposal.eta != 0 {
                println!("Status:                queued (eta unix {})", proposal.eta);
            } else {
                println!("Status:                collecting votes");
            }
        }
        Err(_) => println!("Proposal:              none"),
    }

    Ok(())
}

pub fn handle_initialize(
    program: &Program<Arc<Keypair>>,
    waln_mint: Pubkey,
    admins: [Pubkey; NUM_ADMINS],
    enable_threshold: u8,
    bridge_authority: Pubkey,
    min_bridge_amount: u64,
    mint_rate_limit: u64,
    mint_rate_period_slots: u64,
    burn_rate_limit: u64,
    burn_rate_period_slots: u64,
    per_tx_cap_mint: u64,
    per_tx_cap_burn: u64,
    config_timelock_secs: u32,
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);
    let (mint_authority, _) = get_mint_authority_address(&program_id);

    println!("Initializing bridge program...");
    println!("  WALN Mint:            {}", waln_mint);
    for (i, admin) in admins.iter().enumerate() {
        println!("  Admin {}:              {}", i + 1, admin);
    }
    println!(
        "  Enable Threshold:     {}/{}",
        enable_threshold, NUM_ADMINS
    );
    println!("  Bridge Authority:     {}", bridge_authority);
    println!(
        "  Min Bridge Amount:    {} ({:.6} WALN)",
        min_bridge_amount,
        min_bridge_amount as f64 / 1e9
    );

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::Initialize {
            deployer: program.payer(),
            bridge_config,
            waln_mint,
            mint_authority,
            token_program: anchor_spl::token_2022::ID,
            system_program: system_program::ID,
        })
        .args(solana_bridge_program::instruction::Initialize {
            params: solana_bridge_program::instructions::InitializeParams {
                admins,
                enable_threshold,
                bridge_authority,
                min_bridge_amount,
                mint_rate_limit,
                mint_rate_period_slots,
                burn_rate_limit,
                burn_rate_period_slots,
                per_tx_cap_mint,
                per_tx_cap_burn,
                config_timelock_secs,
            },
        })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_disable(program: &Program<Arc<Keypair>>, target: PauseTarget) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);

    let target_str = match target {
        PauseTarget::Mint => "mint",
        PauseTarget::Burn => "burn",
    };
    println!("Pausing {} ...", target_str);

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::Disable {
            admin: program.payer(),
            bridge_config,
        })
        .args(solana_bridge_program::instruction::Disable { target })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_vote_enable(program: &Program<Arc<Keypair>>, target: PauseTarget) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);

    let target_str = match target {
        PauseTarget::Mint => "mint",
        PauseTarget::Burn => "burn",
    };
    println!("Voting to unpause {} ...", target_str);

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::VoteEnable {
            admin: program.payer(),
            bridge_config,
        })
        .args(solana_bridge_program::instruction::VoteEnable { target })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_vote_update_config(
    program: &Program<Arc<Keypair>>,
    enable_threshold: Option<u8>,
    bridge_authority: Option<Pubkey>,
    replace_admin_index: Option<u8>,
    replace_admin_pubkey: Option<Pubkey>,
    mint_rate_limit: Option<u64>,
    mint_rate_period_slots: Option<u64>,
    burn_rate_limit: Option<u64>,
    burn_rate_period_slots: Option<u64>,
    per_tx_cap_mint: Option<u64>,
    per_tx_cap_burn: Option<u64>,
    min_bridge_amount: Option<u64>,
    supply_check_enabled: Option<bool>,
    config_timelock_secs: Option<u32>,
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);

    println!("Voting to update config...");
    if let Some(v) = enable_threshold {
        println!("  enable_threshold:     {}/{}", v, NUM_ADMINS);
    }
    if let Some(v) = bridge_authority {
        println!("  bridge_authority:     {}", v);
    }
    if let (Some(idx), Some(pk)) = (replace_admin_index, replace_admin_pubkey) {
        println!("  replace_admin:        index={}, pubkey={}", idx, pk);
    }
    if let Some(v) = mint_rate_limit {
        println!("  mint_rate_limit:      {} ({:.6} WALN)", v, v as f64 / 1e9);
    }
    if let Some(v) = mint_rate_period_slots {
        println!("  mint_rate_period_slots: {} slots", v);
    }
    if let Some(v) = burn_rate_limit {
        println!("  burn_rate_limit:      {} ({:.6} WALN)", v, v as f64 / 1e9);
    }
    if let Some(v) = burn_rate_period_slots {
        println!("  burn_rate_period_slots: {} slots", v);
    }
    if let Some(v) = per_tx_cap_mint {
        println!("  per_tx_cap_mint:      {} ({:.6} WALN)", v, v as f64 / 1e9);
    }
    if let Some(v) = per_tx_cap_burn {
        println!("  per_tx_cap_burn:      {} ({:.6} WALN)", v, v as f64 / 1e9);
    }
    if let Some(v) = min_bridge_amount {
        println!("  min_bridge_amount:    {} ({:.6} WALN)", v, v as f64 / 1e9);
    }
    if let Some(v) = supply_check_enabled {
        println!("  supply_check_enabled: {}", v);
    }
    if let Some(v) = config_timelock_secs {
        println!("  config_timelock_secs: {} s", v);
    }

    let params = build_config_params(
        enable_threshold,
        bridge_authority,
        replace_admin_index,
        replace_admin_pubkey,
        mint_rate_limit,
        mint_rate_period_slots,
        burn_rate_limit,
        burn_rate_period_slots,
        per_tx_cap_mint,
        per_tx_cap_burn,
        min_bridge_amount,
        supply_check_enabled,
        config_timelock_secs,
    )?;

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::VoteUpdateConfig {
            admin: program.payer(),
            bridge_config,
        })
        .args(solana_bridge_program::instruction::VoteUpdateConfig { params })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_redeem_voucher(
    program: &Program<Arc<Keypair>>,
    voucher_id: [u8; 32],
    amount: u64,
    recipient: Pubkey,
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config_pubkey, _) = get_bridge_config_address(&program_id);
    let (mint_authority, _) = get_mint_authority_address(&program_id);
    let (voucher_record, _) = get_voucher_address(&program_id, &voucher_id);

    let config: BridgeConfig = program
        .account::<BridgeConfig>(bridge_config_pubkey)
        .map_err(|e| anyhow!("Failed to fetch bridge config: {}", e))?;

    let waln_mint = config.waln_mint;
    let recipient_token_account =
        anchor_spl::associated_token::get_associated_token_address_with_program_id(
            &recipient,
            &waln_mint,
            &anchor_spl::token_2022::ID,
        );

    println!("Redeeming voucher {}...", hex::encode(voucher_id));
    println!("  Recipient:            {}", recipient);
    println!(
        "  Amount:               {} ({:.6} WALN)",
        amount,
        amount as f64 / 1e9
    );

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::RedeemVoucher {
            payer: program.payer(),
            bridge_config: bridge_config_pubkey,
            waln_mint,
            recipient_wallet: recipient,
            recipient_token_account,
            mint_authority,
            voucher_record,
            token_program: anchor_spl::token_2022::ID,
            associated_token_program: anchor_spl::associated_token::ID,
            system_program: system_program::ID,
            instructions_sysvar: anchor_lang::solana_program::sysvar::instructions::ID,
        })
        .args(solana_bridge_program::instruction::RedeemVoucher {
            voucher_id,
            amount,
            recipient,
        })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_revoke_config_vote(program: &Program<Arc<Keypair>>) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);

    println!("Revoking config vote...");

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::RevokeConfigVote {
            admin: program.payer(),
            bridge_config,
        })
        .args(solana_bridge_program::instruction::RevokeConfigVote {})
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_replace_bridge_authority(
    program: &Program<Arc<Keypair>>,
    bridge_authority: Pubkey,
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);

    println!("Voting to replace bridge authority...");
    println!("  New Bridge Authority: {}", bridge_authority);

    let params = UpdateConfigParams {
        enable_threshold: None,
        bridge_authority: Some(bridge_authority),
        replace_admin: None,
        mint_rate_limit: None,
        mint_rate_period_slots: None,
        burn_rate_limit: None,
        burn_rate_period_slots: None,
        per_tx_cap_mint: None,
        per_tx_cap_burn: None,
        min_bridge_amount: None,
        supply_check_enabled: None,
        config_timelock_secs: None,
    };

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::VoteUpdateConfig {
            admin: program.payer(),
            bridge_config,
        })
        .args(solana_bridge_program::instruction::VoteUpdateConfig { params })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn build_config_params(
    enable_threshold: Option<u8>,
    bridge_authority: Option<Pubkey>,
    replace_admin_index: Option<u8>,
    replace_admin_pubkey: Option<Pubkey>,
    mint_rate_limit: Option<u64>,
    mint_rate_period_slots: Option<u64>,
    burn_rate_limit: Option<u64>,
    burn_rate_period_slots: Option<u64>,
    per_tx_cap_mint: Option<u64>,
    per_tx_cap_burn: Option<u64>,
    min_bridge_amount: Option<u64>,
    supply_check_enabled: Option<bool>,
    config_timelock_secs: Option<u32>,
) -> Result<UpdateConfigParams> {
    let replace_admin = match (replace_admin_index, replace_admin_pubkey) {
        (Some(index), Some(new_pubkey)) => Some(ReplaceAdmin { index, new_pubkey }),
        (None, None) => None,
        _ => {
            return Err(anyhow!(
                "Both --replace-admin-index and --replace-admin-pubkey must be provided together"
            ))
        }
    };

    Ok(UpdateConfigParams {
        enable_threshold,
        bridge_authority,
        mint_rate_limit,
        mint_rate_period_slots,
        burn_rate_limit,
        burn_rate_period_slots,
        per_tx_cap_mint,
        per_tx_cap_burn,
        min_bridge_amount,
        config_timelock_secs,
        replace_admin,
        supply_check_enabled,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn handle_execute_config(
    program: &Program<Arc<Keypair>>,
    enable_threshold: Option<u8>,
    bridge_authority: Option<Pubkey>,
    replace_admin_index: Option<u8>,
    replace_admin_pubkey: Option<Pubkey>,
    mint_rate_limit: Option<u64>,
    mint_rate_period_slots: Option<u64>,
    burn_rate_limit: Option<u64>,
    burn_rate_period_slots: Option<u64>,
    per_tx_cap_mint: Option<u64>,
    per_tx_cap_burn: Option<u64>,
    min_bridge_amount: Option<u64>,
    supply_check_enabled: Option<bool>,
    config_timelock_secs: Option<u32>,
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);

    println!("Executing the queued config change...");

    let params = build_config_params(
        enable_threshold,
        bridge_authority,
        replace_admin_index,
        replace_admin_pubkey,
        mint_rate_limit,
        mint_rate_period_slots,
        burn_rate_limit,
        burn_rate_period_slots,
        per_tx_cap_mint,
        per_tx_cap_burn,
        min_bridge_amount,
        supply_check_enabled,
        config_timelock_secs,
    )?;

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::VoteUpdateConfig {
            admin: program.payer(),
            bridge_config,
        })
        .args(solana_bridge_program::instruction::ExecuteConfig { params })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_cancel_config(program: &Program<Arc<Keypair>>) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);

    println!("Cancelling the queued config change...");

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::VoteUpdateConfig {
            admin: program.payer(),
            bridge_config,
        })
        .args(solana_bridge_program::instruction::CancelConfig {})
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_order_info(program: &Program<Arc<Keypair>>, order_id: u64) -> Result<()> {
    let program_id = program.id();
    let (bridge_config_pubkey, _) = get_bridge_config_address(&program_id);

    let config: BridgeConfig = program
        .account::<BridgeConfig>(bridge_config_pubkey)
        .map_err(|e| anyhow!("Failed to fetch bridge config: {}", e))?;

    let order_count = derive_order_count(&config);
    if order_id >= order_count {
        return Err(anyhow!(
            "Order {} does not exist yet (order_count = {}).",
            order_id,
            order_count
        ));
    }

    // Positioning is no longer derivable from order_id (pages are self-describing
    // and may differ in capacity). Walk pages in order, accumulating each page's
    // own count, until the page holding this global order index is found.
    let rpc = program.rpc();
    let mut page_index = 0u64;
    let mut base = 0u64;
    let (page_pubkey, offset, data) = loop {
        let (page_pubkey, _) = get_order_page_address(&program_id, page_index);
        let data = rpc.get_account_data(&page_pubkey).map_err(|_| {
            anyhow!(
                "Order page {} not found at {} while locating order {}.",
                page_index,
                page_pubkey,
                order_id
            )
        })?;
        let count = read_count(&data)
            .map_err(|e| anyhow!("Order page {} has a bad header: {:?}", page_index, e))?
            as u64;
        if order_id < base + count {
            break (page_pubkey, (order_id - base) as usize, data);
        }
        base += count;
        page_index += 1;
    };

    let entry = OrderEntry::decode_from(&data, offset).map_err(|e| {
        anyhow!(
            "Failed to decode order {} (page {}): {:?}",
            order_id,
            page_index,
            e
        )
    })?;

    println!("\n=== Bridge Order #{} ===\n", order_id);
    println!("Order ID:              {}", order_id);
    println!("Page index:            {}", page_index);
    println!("In-page offset:        {}", offset);
    println!("Page PDA:              {}", page_pubkey);
    println!("Entry version:         {}", entry.version);
    println!(
        "Amount:                {} ({:.6} WALN)",
        entry.amount,
        entry.amount as f64 / 1e9
    );
    println!(
        "Alien Address:         {}",
        hex::encode(entry.alien_address)
    );

    Ok(())
}

pub fn handle_vote_set_observer(
    program: &Program<Arc<Keypair>>,
    new_observer: Pubkey,
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);

    println!("Voting to set observer...");
    println!("  New observer:         {}", new_observer);

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::VoteSetObserver {
            admin: program.payer(),
            bridge_config,
        })
        .args(solana_bridge_program::instruction::VoteSetObserver { new_observer })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_vote_transfer_mint_authority(
    program: &Program<Arc<Keypair>>,
    new_authority: Pubkey,
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);
    let (proposal, _) = get_mint_auth_proposal_address(&program_id);

    println!("Voting to transfer the WALN mint authority...");
    println!("  New mint authority:   {}", new_authority);
    println!("  Proposal account:     {}", proposal);

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::VoteTransferMintAuthority {
            admin: program.payer(),
            bridge_config,
            proposal,
            system_program: system_program::ID,
        })
        .args(solana_bridge_program::instruction::VoteTransferMintAuthority { new_authority })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_execute_transfer_mint_authority(program: &Program<Arc<Keypair>>) -> Result<()> {
    let program_id = program.id();
    let (bridge_config_pubkey, _) = get_bridge_config_address(&program_id);
    let (mint_authority, _) = get_mint_authority_address(&program_id);
    let (proposal, _) = get_mint_auth_proposal_address(&program_id);

    let config: BridgeConfig = program
        .account::<BridgeConfig>(bridge_config_pubkey)
        .map_err(|e| anyhow!("Failed to fetch bridge config: {}", e))?;
    let proposal_state: MintAuthorityProposal = program
        .account::<MintAuthorityProposal>(proposal)
        .map_err(|_| anyhow!(
            "No mint authority transfer proposal found at {}. Vote first with `vote-transfer-mint-authority`.",
            proposal
        ))?;

    println!("Executing the queued mint authority transfer...");
    println!("  New mint authority:   {}", proposal_state.new_authority);
    println!("  WALN mint:            {}", config.waln_mint);
    println!("  Rent refund to:       {}", proposal_state.payer);
    println!("  WARNING: this is irreversible; the program can no longer mint afterwards.");

    let tx = program
        .request()
        .accounts(
            solana_bridge_program::accounts::ExecuteTransferMintAuthority {
                admin: program.payer(),
                bridge_config: bridge_config_pubkey,
                proposal,
                payer: proposal_state.payer,
                waln_mint: config.waln_mint,
                mint_authority,
                token_program: anchor_spl::token_2022::ID,
            },
        )
        .args(solana_bridge_program::instruction::ExecuteTransferMintAuthority {})
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_cancel_transfer_mint_authority(program: &Program<Arc<Keypair>>) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);
    let (proposal, _) = get_mint_auth_proposal_address(&program_id);

    let proposal_state: MintAuthorityProposal = program
        .account::<MintAuthorityProposal>(proposal)
        .map_err(|_| {
            anyhow!(
                "No mint authority transfer proposal found at {} to cancel.",
                proposal
            )
        })?;

    println!("Cancelling the mint authority transfer proposal...");
    println!("  Rent refund to:       {}", proposal_state.payer);

    let tx = program
        .request()
        .accounts(
            solana_bridge_program::accounts::CancelTransferMintAuthority {
                admin: program.payer(),
                bridge_config,
                proposal,
                payer: proposal_state.payer,
            },
        )
        .args(solana_bridge_program::instruction::CancelTransferMintAuthority {})
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_bridge(
    program: &Program<Arc<Keypair>>,
    amount: u64,
    alien_address: [u8; 16],
    caller: Option<Pubkey>,
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config_pubkey, _) = get_bridge_config_address(&program_id);

    let config: BridgeConfig = program
        .account::<BridgeConfig>(bridge_config_pubkey)
        .map_err(|e| anyhow!("Failed to fetch bridge config: {}", e))?;

    let waln_mint = config.waln_mint;
    let user = program.payer();
    let caller = caller.unwrap_or(user);

    let user_token_account =
        anchor_spl::associated_token::get_associated_token_address_with_program_id(
            &user,
            &waln_mint,
            &anchor_spl::token_2022::ID,
        );

    let total_orders = derive_order_count(&config);
    // page_hint is the active page cursor; the program accepts current_page or
    // current_page + 1 and the +1 (hi) account covers a roll-over in flight.
    let page_hint = config.current_page;
    let (order_page_lo, _) = get_order_page_address(&program_id, page_hint);
    let (order_page_hi, _) = get_order_page_address(&program_id, page_hint + 1);

    println!(
        "Bridging {} WALN ({} base units)...",
        amount as f64 / 1e9,
        amount
    );
    println!("  Caller (fee payer):   {}", caller);
    println!("  User:                 {}", user);
    println!("  User ATA:             {}", user_token_account);
    println!("  Order ID (predicted): {}", total_orders);
    println!(
        "  Page hint:            {} (lo: {})",
        page_hint, order_page_lo
    );
    println!(
        "  Page hint+1:          {} (hi: {})",
        page_hint + 1,
        order_page_hi
    );
    println!("  Alien address:        {}", hex::encode(alien_address));

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::Bridge {
            caller,
            user,
            bridge_config: bridge_config_pubkey,
            waln_mint,
            user_token_account,
            order_page_lo,
            order_page_hi,
            token_program: anchor_spl::token_2022::ID,
            system_program: system_program::ID,
        })
        .args(solana_bridge_program::instruction::Bridge {
            amount,
            alien_address,
            page_hint,
        })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}
