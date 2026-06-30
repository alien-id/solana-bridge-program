use anchor_lang::prelude::*;

#[event]
pub struct MintPaused {
    pub actor: Pubkey,
}

#[event]
pub struct MintUnpaused {
    pub actor: Pubkey,
}

#[event]
pub struct BurnPaused {
    pub actor: Pubkey,
}

#[event]
pub struct BurnUnpaused {
    pub actor: Pubkey,
}

#[event]
pub struct BridgeOrderCreated {
    pub order_id: u64,
    pub page_index: u64,
    pub offset: u32,
    pub sender: Pubkey,
    pub amount: u64,
    pub alien_address: [u8; 16],
}

#[event]
pub struct SupplyMismatchPaused {
    pub on_chain_supply: u64,
    pub expected_supply: u64,
}

#[event]
pub struct VoucherRedeemed {
    pub voucher_id: [u8; 32],
    pub recipient: Pubkey,
    pub amount: u64,
    pub total_minted: u64,
}

#[event]
pub struct AdminReplaced {
    pub index: u8,
    pub old_pubkey: Pubkey,
    pub new_pubkey: Pubkey,
}

#[event]
pub struct BridgeAuthorityRotated {
    pub old_authority: Pubkey,
    pub new_authority: Pubkey,
}

#[event]
pub struct ConfigQueued {
    pub eta: i64,
}

#[event]
pub struct ConfigCancelled {
    pub actor: Pubkey,
}

#[event]
pub struct ObserverSet {
    pub new_observer: Pubkey,
    pub actor: Pubkey,
}

#[event]
pub struct MintAuthorityTransferQueued {
    pub new_authority: Pubkey,
    pub eta: i64,
}

#[event]
pub struct MintAuthorityTransferred {
    pub new_authority: Pubkey,
    pub actor: Pubkey,
}

#[event]
pub struct MintAuthorityTransferCancelled {
    pub actor: Pubkey,
}
