use admin_cli::handlers::{
    handle_bridge, handle_disable, handle_info, handle_order_info,
    handle_initialize, handle_redeem_voucher, handle_replace_bridge_authority,
    handle_revoke_config_vote, handle_vote_enable, handle_vote_update_config,
    handle_execute_config, handle_cancel_config,
    handle_vote_set_observer,
};
use anchor_client::solana_sdk::commitment_config::CommitmentConfig;
use anchor_client::solana_sdk::pubkey::Pubkey;
use anchor_client::solana_sdk::signer::Signer;
use anchor_client::{
    solana_sdk::signature::{read_keypair_file, Keypair},
    Client, Cluster, Program,
};
use anyhow::{anyhow, Result};
use clap::{Parser, Subcommand};
use solana_bridge_program::{id, state::PauseTarget};
use std::fs;
use std::sync::Arc;

#[derive(Parser)]
#[command(name = "admin-cli")]
#[command(about = "Admin CLI tool for solana-bridge-program", long_about = None)]
struct Cli {
    #[arg(short, long, default_value = "~/.config/solana/id.json")]
    keypair: String,

    #[arg(long, conflicts_with = "keypair")]
    keypair_base58_file: Option<String>,

    #[arg(short, long, default_value = "devnet")]
    cluster: String,

    #[arg(long, short)]
    override_program_id: Option<String>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    Info,
    Initialize {
        #[arg(long)]
        waln_mint: String,
        #[arg(long)]
        admin1: String,
        #[arg(long)]
        admin2: String,
        #[arg(long)]
        admin3: String,
        #[arg(long)]
        admin4: String,
        #[arg(long)]
        admin5: String,
        #[arg(long)]
        enable_threshold: u8,
        #[arg(long)]
        bridge_authority: String,
        #[arg(long)]
        min_bridge_amount: u64,
        #[arg(long, default_value = "0")]
        mint_rate_limit: u64,
        #[arg(long, default_value_t = solana_bridge_program::constants::SLOTS_PER_DAY)]
        mint_rate_period_slots: u64,
        #[arg(long, default_value = "0")]
        burn_rate_limit: u64,
        #[arg(long, default_value_t = solana_bridge_program::constants::SLOTS_PER_DAY)]
        burn_rate_period_slots: u64,
        #[arg(long)]
        per_tx_cap_mint: u64,
        #[arg(long)]
        per_tx_cap_burn: u64,
        #[arg(long, default_value = "0")]
        config_timelock_secs: u32,
    },
    Disable {
        #[arg(long, value_parser = parse_pause_target)]
        target: PauseTarget,
    },
    VoteEnable {
        #[arg(long, value_parser = parse_pause_target)]
        target: PauseTarget,
    },
    VoteUpdateConfig {
        #[arg(long)]
        enable_threshold: Option<u8>,
        #[arg(long)]
        bridge_authority: Option<String>,
        #[arg(long)]
        replace_admin_index: Option<u8>,
        #[arg(long)]
        replace_admin_pubkey: Option<String>,
        #[arg(long)]
        mint_rate_limit: Option<u64>,
        #[arg(long)]
        mint_rate_period_slots: Option<u64>,
        #[arg(long)]
        burn_rate_limit: Option<u64>,
        #[arg(long)]
        burn_rate_period_slots: Option<u64>,
        #[arg(long)]
        per_tx_cap_mint: Option<u64>,
        #[arg(long)]
        per_tx_cap_burn: Option<u64>,
        #[arg(long)]
        min_bridge_amount: Option<u64>,
        #[arg(long)]
        supply_check_enabled: Option<bool>,
        #[arg(long)]
        config_timelock_secs: Option<u32>,
    },
    ExecuteConfig {
        #[arg(long)]
        enable_threshold: Option<u8>,
        #[arg(long)]
        bridge_authority: Option<String>,
        #[arg(long)]
        replace_admin_index: Option<u8>,
        #[arg(long)]
        replace_admin_pubkey: Option<String>,
        #[arg(long)]
        mint_rate_limit: Option<u64>,
        #[arg(long)]
        mint_rate_period_slots: Option<u64>,
        #[arg(long)]
        burn_rate_limit: Option<u64>,
        #[arg(long)]
        burn_rate_period_slots: Option<u64>,
        #[arg(long)]
        per_tx_cap_mint: Option<u64>,
        #[arg(long)]
        per_tx_cap_burn: Option<u64>,
        #[arg(long)]
        min_bridge_amount: Option<u64>,
        #[arg(long)]
        supply_check_enabled: Option<bool>,
        #[arg(long)]
        config_timelock_secs: Option<u32>,
    },
    CancelConfig {
        #[arg(long)]
        enable_threshold: Option<u8>,
        #[arg(long)]
        bridge_authority: Option<String>,
        #[arg(long)]
        replace_admin_index: Option<u8>,
        #[arg(long)]
        replace_admin_pubkey: Option<String>,
        #[arg(long)]
        mint_rate_limit: Option<u64>,
        #[arg(long)]
        mint_rate_period_slots: Option<u64>,
        #[arg(long)]
        burn_rate_limit: Option<u64>,
        #[arg(long)]
        burn_rate_period_slots: Option<u64>,
        #[arg(long)]
        per_tx_cap_mint: Option<u64>,
        #[arg(long)]
        per_tx_cap_burn: Option<u64>,
        #[arg(long)]
        min_bridge_amount: Option<u64>,
        #[arg(long)]
        supply_check_enabled: Option<bool>,
        #[arg(long)]
        config_timelock_secs: Option<u32>,
    },
    RedeemVoucher {
        #[arg(long, help = "Voucher ID as a 64-character hex string (32 bytes)")]
        voucher_id: String,
        #[arg(long)]
        amount: u64,
        #[arg(long)]
        recipient: String,
    },
    RevokeConfigVote,
    ReplaceBridgeAuthority {
        #[arg(long)]
        bridge_authority: String,
    },
    Bridge {
        #[arg(long)]
        amount: u64,
        /// 16-byte alien chain address as hex string (32 hex chars)
        #[arg(long)]
        alien_address: String,
        /// Fee payer for the transaction (defaults to the signing keypair)
        #[arg(long)]
        caller: Option<String>,
    },
    OrderInfo {
        #[arg(long)]
        order_id: u64,
    },
    /// Vote to set a new observer address (requires enable_threshold votes)
    VoteSetObserver {
        #[arg(long)]
        observer: String,
    },
}

fn parse_pause_target(s: &str) -> Result<PauseTarget, String> {
    match s.to_lowercase().as_str() {
        "mint" => Ok(PauseTarget::Mint),
        "burn" => Ok(PauseTarget::Burn),
        _ => Err(format!("Invalid pause target '{}': must be 'mint' or 'burn'", s)),
    }
}

fn get_program_client(
    keypair_path: &str,
    keypair_base58_file: Option<&str>,
    cluster_str: &str,
    program_id: Pubkey,
) -> Result<(Program<Arc<Keypair>>, Arc<Keypair>)> {
    let keypair = if let Some(base58_path) = keypair_base58_file {
        let content = fs::read_to_string(shellexpand::tilde(base58_path).to_string())
            .map_err(|e| anyhow!("Failed to read keypair file: {}", e))?;
        let bytes = bs58::decode(content.trim())
            .into_vec()
            .map_err(|e| anyhow!("Failed to decode base58 keypair: {}", e))?;
        Keypair::try_from(bytes.as_slice()).map_err(|e| anyhow!("Failed to parse keypair: {}", e))?
    } else {
        read_keypair_file(shellexpand::tilde(keypair_path).to_string())
            .map_err(|e| anyhow!("Failed to read keypair file: {}", e))?
    };
    println!("Using keypair: {}", keypair.pubkey());

    let cluster = match cluster_str {
        "mainnet" => Cluster::Mainnet,
        "devnet" => Cluster::Devnet,
        "localnet" | "localhost" => Cluster::Localnet,
        url => Cluster::Custom(url.to_string(), url.to_string()),
    };

    let keypair = Arc::new(keypair);
    let client = Client::new_with_options(
        cluster.clone(),
        keypair.clone(),
        CommitmentConfig::confirmed(),
    );

    let program = client.program(program_id)?;
    Ok((program, keypair))
}

fn main() -> Result<()> {
    let cli = Cli::parse();

    let program_id = if let Some(override_id) = cli.override_program_id.as_deref() {
        override_id
            .parse::<Pubkey>()
            .map_err(|e| anyhow!("Invalid override program id: {}", e))?
    } else {
        id()
    };

    let (program, _keypair) = get_program_client(
        &cli.keypair,
        cli.keypair_base58_file.as_deref(),
        &cli.cluster,
        program_id,
    )?;

    match cli.command {
        Commands::Info => handle_info(&program)?,
        Commands::Initialize {
            waln_mint,
            admin1,
            admin2,
            admin3,
            admin4,
            admin5,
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
        } => {
            let waln_mint = waln_mint
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid waln_mint: {}", e))?;
            let admin1 = admin1
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid admin1: {}", e))?;
            let admin2 = admin2
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid admin2: {}", e))?;
            let admin3 = admin3
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid admin3: {}", e))?;
            let admin4 = admin4
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid admin4: {}", e))?;
            let admin5 = admin5
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid admin5: {}", e))?;
            let bridge_authority = bridge_authority
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid bridge_authority: {}", e))?;
            handle_initialize(
                &program,
                waln_mint,
                [admin1, admin2, admin3, admin4, admin5],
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
            )?
        }
        Commands::Disable { target } => handle_disable(&program, target)?,
        Commands::VoteEnable { target } => handle_vote_enable(&program, target)?,
        Commands::VoteUpdateConfig {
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
        } => {
            let bridge_authority = bridge_authority
                .map(|s| s.parse::<Pubkey>().map_err(|e| anyhow!("Invalid bridge_authority: {}", e)))
                .transpose()?;
            let replace_admin_pubkey = replace_admin_pubkey
                .map(|s| s.parse::<Pubkey>().map_err(|e| anyhow!("Invalid replace_admin_pubkey: {}", e)))
                .transpose()?;

            handle_vote_update_config(
                &program,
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
            )?
        }
        Commands::RedeemVoucher {
            voucher_id,
            amount,
            recipient,
        } => {
            let voucher_id_bytes = hex::decode(&voucher_id)
                .map_err(|e| anyhow!("Invalid voucher_id hex: {}", e))?;
            let voucher_id: [u8; 32] = voucher_id_bytes
                .try_into()
                .map_err(|_| anyhow!("voucher_id must be exactly 32 bytes (64 hex chars)"))?;
            let recipient = recipient
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid recipient pubkey: {}", e))?;
            handle_redeem_voucher(&program, voucher_id, amount, recipient)?
        }
        Commands::RevokeConfigVote => handle_revoke_config_vote(&program)?,
        Commands::ExecuteConfig {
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
        } => {
            let bridge_authority = bridge_authority
                .map(|s| s.parse::<Pubkey>().map_err(|e| anyhow!("Invalid bridge_authority: {}", e)))
                .transpose()?;
            let replace_admin_pubkey = replace_admin_pubkey
                .map(|s| s.parse::<Pubkey>().map_err(|e| anyhow!("Invalid replace_admin_pubkey: {}", e)))
                .transpose()?;
            handle_execute_config(
                &program,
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
            )?
        }
        Commands::CancelConfig {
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
        } => {
            let bridge_authority = bridge_authority
                .map(|s| s.parse::<Pubkey>().map_err(|e| anyhow!("Invalid bridge_authority: {}", e)))
                .transpose()?;
            let replace_admin_pubkey = replace_admin_pubkey
                .map(|s| s.parse::<Pubkey>().map_err(|e| anyhow!("Invalid replace_admin_pubkey: {}", e)))
                .transpose()?;
            handle_cancel_config(
                &program,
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
            )?
        }
        Commands::ReplaceBridgeAuthority { bridge_authority } => {
            let bridge_authority = bridge_authority
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid bridge_authority: {}", e))?;
            handle_replace_bridge_authority(&program, bridge_authority)?
        }
        Commands::Bridge { amount, alien_address, caller } => {
            let bytes = hex::decode(&alien_address)
                .map_err(|e| anyhow!("Invalid alien_address hex: {}", e))?;
            let addr: [u8; 16] = bytes
                .try_into()
                .map_err(|_| anyhow!("alien_address must be exactly 16 bytes (32 hex chars)"))?;
            let caller = caller
                .map(|s| s.parse::<Pubkey>().map_err(|e| anyhow!("Invalid caller: {}", e)))
                .transpose()?;
            handle_bridge(&program, amount, addr, caller)?
        }
        Commands::OrderInfo { order_id } => handle_order_info(&program, order_id)?,
        Commands::VoteSetObserver { observer } => {
            let observer = observer
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid observer pubkey: {}", e))?;
            handle_vote_set_observer(&program, observer)?
        }
    }

    Ok(())
}
