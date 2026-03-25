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
