use admin_cli::handlers::{
    handle_cancel_order, handle_disable, handle_execute_order, handle_info, handle_initialize,
    handle_mint_waln, handle_revoke_config_vote, handle_update_locked_balance, handle_vote_enable,
    handle_vote_update_config,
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
        enable_threshold: u8,
        #[arg(long)]
        bridge_authority: String,
        #[arg(long)]
        max_diff_bps: u16,
        #[arg(long)]
        balance_staleness_sec: i64,
        #[arg(long)]
        min_bridge_amount: u64,
    },
    Disable {
        #[arg(long, value_parser = parse_pause_target)]
        target: PauseTarget,
    },
    VoteEnable {
        #[arg(long, value_parser = parse_pause_target)]
        target: PauseTarget,
    },
    UpdateLockedBalance {
        new_balance: u64,
    },
    VoteUpdateConfig {
        #[arg(long)]
        max_diff_bps: Option<u16>,
        #[arg(long)]
        balance_staleness_sec: Option<i64>,
        #[arg(long)]
        enable_threshold: Option<u8>,
        #[arg(long)]
        bridge_authority: Option<String>,
        #[arg(long)]
        new_admin1: Option<String>,
        #[arg(long)]
        new_admin2: Option<String>,
        #[arg(long)]
        new_admin3: Option<String>,
        #[arg(long)]
        max_amount_per_slots: Option<u64>,
        #[arg(long)]
        slot_window: Option<u64>,
        #[arg(long)]
        max_amount_per_seconds: Option<u64>,
        #[arg(long)]
        time_window: Option<i64>,
        #[arg(long)]
        min_bridge_amount: Option<u64>,
    },
    MintWaln {
        recipient: String,
        amount: u64,
    },
    ExecuteOrder {
        order_id: u64,
    },
    CancelOrder {
        order_id: u64,
    },
    RevokeConfigVote,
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
            enable_threshold,
            bridge_authority,
            max_diff_bps,
            balance_staleness_sec,
            min_bridge_amount,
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
            let bridge_authority = bridge_authority
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid bridge_authority: {}", e))?;
            handle_initialize(
                &program,
                waln_mint,
                [admin1, admin2, admin3],
                enable_threshold,
                bridge_authority,
                max_diff_bps,
                balance_staleness_sec,
                min_bridge_amount,
            )?
        }
        Commands::Disable { target } => handle_disable(&program, target)?,
        Commands::VoteEnable { target } => handle_vote_enable(&program, target)?,
        Commands::UpdateLockedBalance { new_balance } => {
            handle_update_locked_balance(&program, new_balance)?
        }
        Commands::VoteUpdateConfig {
            max_diff_bps,
            balance_staleness_sec,
            enable_threshold,
            bridge_authority,
            new_admin1,
            new_admin2,
            new_admin3,
            max_amount_per_slots,
            slot_window,
            max_amount_per_seconds,
            time_window,
            min_bridge_amount,
        } => {
            let bridge_authority = bridge_authority
                .map(|s| s.parse::<Pubkey>().map_err(|e| anyhow!("Invalid bridge_authority: {}", e)))
                .transpose()?;

            let new_admins = match (new_admin1, new_admin2, new_admin3) {
                (Some(a1), Some(a2), Some(a3)) => {
                    let a1 = a1.parse::<Pubkey>().map_err(|e| anyhow!("Invalid new_admin1: {}", e))?;
                    let a2 = a2.parse::<Pubkey>().map_err(|e| anyhow!("Invalid new_admin2: {}", e))?;
                    let a3 = a3.parse::<Pubkey>().map_err(|e| anyhow!("Invalid new_admin3: {}", e))?;
                    Some([a1, a2, a3])
                }
                (None, None, None) => None,
                _ => return Err(anyhow!("All three of --new-admin1, --new-admin2, --new-admin3 must be provided together")),
            };

            handle_vote_update_config(
                &program,
                max_diff_bps,
                balance_staleness_sec,
                enable_threshold,
                bridge_authority,
                new_admins,
                max_amount_per_slots,
                slot_window,
                max_amount_per_seconds,
                time_window,
                min_bridge_amount,
            )?
        }
        Commands::MintWaln { recipient, amount } => {
            let recipient = recipient
                .parse::<Pubkey>()
                .map_err(|e| anyhow!("Invalid recipient: {}", e))?;
            handle_mint_waln(&program, recipient, amount)?
        }
        Commands::ExecuteOrder { order_id } => handle_execute_order(&program, order_id)?,
        Commands::CancelOrder { order_id } => handle_cancel_order(&program, order_id)?,
        Commands::RevokeConfigVote => handle_revoke_config_vote(&program)?,
    }

    Ok(())
}
