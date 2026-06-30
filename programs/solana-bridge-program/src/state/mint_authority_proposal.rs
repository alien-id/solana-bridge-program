use crate::constants::NUM_ADMINS;
use anchor_lang::prelude::*;

/// Singleton proposal account for transferring the WALN mint authority away from
/// the program's `mint_authority` PDA to an external address. Created on the first
/// admin vote and closed once the transfer is executed or the round is cancelled,
/// so it never touches the live `BridgeConfig` layout.
#[account]
#[derive(InitSpace)]
pub struct MintAuthorityProposal {
    /// Address the `MintTokens` authority will be handed to once executed.
    pub new_authority: Pubkey,
    /// Admin who funded this proposal's rent (the first voter of the round).
    /// The rent is refunded here when the account is closed on execute/cancel.
    pub payer: Pubkey,
    /// Per-admin votes for this transfer round.
    pub votes: [bool; NUM_ADMINS],
    /// Timelock deadline. `0` while votes are still accumulating; set to
    /// `now + config_timelock_secs` once the threshold is reached.
    pub eta: i64,
}
