use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct BridgeOrder {
    pub id: u64,
    pub sender: Pubkey,
    pub amount: u64,
    pub alien_address: [u8; 32],
}
