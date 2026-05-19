use crate::utils::{get_bridge_config_address, get_mint_authority_address, get_order_address, get_voucher_address};
use anchor_client::{solana_sdk::pubkey::Pubkey, Program};
use anchor_lang::solana_program::system_program;
use anyhow::{anyhow, Result};
use solana_bridge_program::{
    constants::NUM_ADMINS,
    instructions::update_config::{UpdateConfigParams, ReplaceAdmin},
    state::{BridgeConfig, BridgeOrder, PauseTarget},
};
use std::sync::Arc;
use anchor_client::solana_sdk::signature::Keypair;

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
    println!("Supply Check:          {}", if config.supply_check_enabled { "enabled" } else { "disabled" });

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
    println!("Enable Threshold:      {}/{}", config.enable_threshold, NUM_ADMINS);
    println!(
        "Min Bridge Amount:     {} ({:.6} WALN)",
        config.min_bridge_amount,
        config.min_bridge_amount as f64 / 1e9
    );
    println!("Next Order ID:         {}", config.next_order_id);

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

    println!("\n--- Rate Limiter (Slot-based) ---");
    if config.max_amount_per_slots > 0 {
        println!(
            "Max Amount Per Slots:  {} ({:.6} WALN)",
            config.max_amount_per_slots,
            config.max_amount_per_slots as f64 / 1e9,
        );
    } else {
        println!("Max Amount Per Slots:  disabled (0)");
    }
    println!("Slot Window:           {} slots", config.slot_window);
    println!("Slot Window Start:     {}", config.slot_window_start);
    println!(
        "Slot Window Minted:    {} ({:.6} WALN)",
        config.slot_window_minted,
        config.slot_window_minted as f64 / 1e9,
    );

    println!("\n--- Rate Limiter (Time-based) ---");
    if config.max_amount_per_seconds > 0 {
        println!(
            "Max Amount Per Secs:   {} ({:.6} WALN)",
            config.max_amount_per_seconds,
            config.max_amount_per_seconds as f64 / 1e9,
        );
    } else {
        println!("Max Amount Per Secs:   disabled (0)");
    }
    println!("Time Window:           {} seconds", config.time_window);
    println!("Time Window Start:     {} unix", config.time_window_start);
    println!(
        "Time Window Minted:    {} ({:.6} WALN)",
        config.time_window_minted,
        config.time_window_minted as f64 / 1e9,
    );

    println!("\n--- Pending Config Vote ---");
    if config.pending_config_hash != [0u8; 32] {
        let hash_hex: String = config.pending_config_hash.iter().map(|b| format!("{:02x}", b)).collect();
        println!("Pending Config Hash:   {}", hash_hex);
    } else {
        println!("Pending Config Hash:   none");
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
    max_amount_per_slots: u64,
    slot_window: u64,
    max_amount_per_seconds: u64,
    time_window: i64,
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);
    let (mint_authority, _) = get_mint_authority_address(&program_id);

    println!("Initializing bridge program...");
    println!("  WALN Mint:            {}", waln_mint);
    for (i, admin) in admins.iter().enumerate() {
        println!("  Admin {}:              {}", i + 1, admin);
    }
    println!("  Enable Threshold:     {}/{}", enable_threshold, NUM_ADMINS);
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
                max_amount_per_slots,
                slot_window,
                max_amount_per_seconds,
                time_window,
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
    max_amount_per_slots: Option<u64>,
    slot_window: Option<u64>,
    max_amount_per_seconds: Option<u64>,
    time_window: Option<i64>,
    min_bridge_amount: Option<u64>,
    supply_check_enabled: Option<bool>,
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
    if let Some(v) = max_amount_per_slots {
        println!("  max_amount_per_slots: {} ({:.6} WALN)", v, v as f64 / 1e9);
    }
    if let Some(v) = slot_window {
        println!("  slot_window:          {} slots", v);
    }
    if let Some(v) = max_amount_per_seconds {
        println!("  max_amount_per_seconds: {} ({:.6} WALN)", v, v as f64 / 1e9);
    }
    if let Some(v) = time_window {
        println!("  time_window:          {} seconds", v);
    }
    if let Some(v) = min_bridge_amount {
        println!("  min_bridge_amount:    {} ({:.6} WALN)", v, v as f64 / 1e9);
    }
    if let Some(v) = supply_check_enabled {
        println!("  supply_check_enabled: {}", v);
    }

    let replace_admin = match (replace_admin_index, replace_admin_pubkey) {
        (Some(index), Some(new_pubkey)) => Some(ReplaceAdmin { index, new_pubkey }),
        (None, None) => None,
        _ => return Err(anyhow!("Both --replace-admin-index and --replace-admin-pubkey must be provided together")),
    };

    let params = UpdateConfigParams {
        enable_threshold,
        bridge_authority,
        replace_admin,
        max_amount_per_slots,
        slot_window,
        max_amount_per_seconds,
        time_window,
        min_bridge_amount,
        supply_check_enabled,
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
    let recipient_token_account = anchor_spl::associated_token::get_associated_token_address_with_program_id(
        &recipient,
        &waln_mint,
        &anchor_spl::token_2022::ID,
    );

    println!("Redeeming voucher {}...", hex::encode(voucher_id));
    println!("  Recipient:            {}", recipient);
    println!("  Amount:               {} ({:.6} WALN)", amount, amount as f64 / 1e9);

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
        max_amount_per_slots: None,
        slot_window: None,
        max_amount_per_seconds: None,
        time_window: None,
        min_bridge_amount: None,
        supply_check_enabled: None,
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

pub fn handle_migrate_v1(program: &Program<Arc<Keypair>>) -> Result<()> {
    let program_id = program.id();
    let (bridge_config, _) = get_bridge_config_address(&program_id);

    println!("Running v1 migration (reallocating bridge config + enabling supply check)...");

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::MigrateV1 {
            deployer: program.payer(),
            bridge_config,
            system_program: system_program::ID,
        })
        .args(solana_bridge_program::instruction::MigrateV1 {})
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}

pub fn handle_order_info(program: &Program<Arc<Keypair>>, order_id: u64) -> Result<()> {
    let program_id = program.id();
    let (order_pubkey, _) = get_order_address(&program_id, order_id);

    let order: BridgeOrder = program
        .account::<BridgeOrder>(order_pubkey)
        .map_err(|_| anyhow!(
            "Order {} not found at {}.\nThe order may not exist or may have already been processed.",
            order_id,
            order_pubkey
        ))?;

    println!("\n=== Bridge Order #{} ===\n", order_id);
    println!("Order PDA:             {}", order_pubkey);
    println!("Order ID:              {}", order.id);
    println!("Sender:                {}", order.sender);
    println!(
        "Amount:                {} ({:.6} WALN)",
        order.amount,
        order.amount as f64 / 1e9
    );
    println!("Alien Address:         {}", hex::encode(order.alien_address));

    Ok(())
}

pub fn handle_bridge(
    program: &Program<Arc<Keypair>>,
    amount: u64,
    alien_address: [u8; 16],
) -> Result<()> {
    let program_id = program.id();
    let (bridge_config_pubkey, _) = get_bridge_config_address(&program_id);

    let config: BridgeConfig = program
        .account::<BridgeConfig>(bridge_config_pubkey)
        .map_err(|e| anyhow!("Failed to fetch bridge config: {}", e))?;

    let waln_mint = config.waln_mint;
    let user = program.payer();

    let user_token_account =
        anchor_spl::associated_token::get_associated_token_address_with_program_id(
            &user,
            &waln_mint,
            &anchor_spl::token_2022::ID,
        );

    let next_order_id = config.next_order_id;
    let (order_pubkey, _) = get_order_address(&program_id, next_order_id);

    println!("Bridging {} WALN ({} base units)...", amount as f64 / 1e9, amount);
    println!("  User:                 {}", user);
    println!("  User ATA:             {}", user_token_account);
    println!("  Order ID:             {}", next_order_id);
    println!("  Alien address:        {}", hex::encode(alien_address));

    let tx = program
        .request()
        .accounts(solana_bridge_program::accounts::Bridge {
            user,
            bridge_config: bridge_config_pubkey,
            waln_mint,
            user_token_account,
            order: order_pubkey,
            token_program: anchor_spl::token_2022::ID,
            system_program: system_program::ID,
        })
        .args(solana_bridge_program::instruction::Bridge { amount, alien_address })
        .send()?;

    println!("Transaction successful: {}", tx);
    Ok(())
}
