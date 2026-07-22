use anchor_lang::pubkey;
use anchor_lang::solana_program::pubkey::Pubkey;

pub const BRIDGE_CONFIG_SEED: &[u8] = b"bridge_config";
pub const MINT_AUTHORITY_SEED: &[u8] = b"mint_authority";
pub const ORDER_PAGE_SEED: &[u8] = b"order_page";
pub const VOUCHER_SEED: &[u8] = b"voucher";
pub const NUM_ADMINS: usize = 5;
pub const SLOTS_PER_DAY: u64 = 216_000;
pub const MAX_TIMELOCK_SECS: u32 = 2_592_000;

#[cfg(all(feature = "localnet", feature = "devnet"))]
compile_error!("features `localnet` and `devnet` are mutually exclusive");

#[cfg(feature = "localnet")]
pub const DEPLOYER_PUBKEY: Pubkey = pubkey!("AdtrCkey9eyeDnWT8yMCUPRxku8WrR8ymvJgeeCsnqiR");

#[cfg(feature = "devnet")]
pub const DEPLOYER_PUBKEY: Pubkey = pubkey!("36F5zUBoG9gXi8MYkVVTXy5fUABhdc8Q3pmSh2e2RpWH");

#[cfg(not(any(feature = "localnet", feature = "devnet")))]
pub const DEPLOYER_PUBKEY: Pubkey = pubkey!("13Z1ypmKdAvQbbtu7Za1sbDmvEVN2vj7mDSVRXCMuk9H");
