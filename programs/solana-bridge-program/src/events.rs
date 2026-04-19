use anchor_lang::prelude::*;

#[event]
pub struct WalnMinted {
    pub recipient: Pubkey,
    pub amount: u64,
    pub total_minted: u64,
}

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
    pub sender: Pubkey,
    pub amount: u64,
    pub alien_address: [u8; 16],
}

#[event]
pub struct OrderExecuted {
    pub order_id: u64,
    pub sender: Pubkey,
    pub amount: u64,
}

#[event]
pub struct OrderCancelled {
    pub order_id: u64,
    pub sender: Pubkey,
    pub amount: u64,
}

#[event]
pub struct SupplyMismatchPaused {
    pub on_chain_supply: u64,
    pub expected_supply: u64,
}

#[event]
pub struct VoucherRedeemed {
    pub voucher_id: u64,
    pub recipient: Pubkey,
    pub amount: u64,
    pub total_minted: u64,
}

#[event]
pub struct FramePubkeyUpdated {
    pub old_pubkey: Pubkey,
    pub new_pubkey: Pubkey,
}

#[event]
pub struct AdminReplaced {
    pub index: u8,
    pub old_pubkey: Pubkey,
    pub new_pubkey: Pubkey,
}
