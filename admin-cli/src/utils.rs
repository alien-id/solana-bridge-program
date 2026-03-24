use anchor_client::solana_sdk::pubkey::Pubkey;
use solana_bridge_program::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED};

pub(crate) fn get_bridge_config_address(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[BRIDGE_CONFIG_SEED], program_id)
}

pub(crate) fn get_mint_authority_address(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[MINT_AUTHORITY_SEED], program_id)
}
