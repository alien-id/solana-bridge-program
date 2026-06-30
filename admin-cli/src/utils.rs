use anchor_client::solana_sdk::pubkey::Pubkey;
use solana_bridge_program::constants::{
    BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, MINT_AUTH_PROPOSAL_SEED, ORDER_PAGE_SEED, VOUCHER_SEED,
};

pub(crate) fn get_bridge_config_address(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[BRIDGE_CONFIG_SEED], program_id)
}

pub(crate) fn get_mint_authority_address(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[MINT_AUTHORITY_SEED], program_id)
}

pub(crate) fn get_order_page_address(program_id: &Pubkey, page_index: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[ORDER_PAGE_SEED, &page_index.to_le_bytes()], program_id)
}

pub(crate) fn get_voucher_address(program_id: &Pubkey, voucher_id: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[VOUCHER_SEED, voucher_id.as_ref()], program_id)
}

pub(crate) fn get_mint_auth_proposal_address(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[MINT_AUTH_PROPOSAL_SEED], program_id)
}
