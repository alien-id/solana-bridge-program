use anchor_lang::prelude::*;

#[error_code]
pub enum BridgeError {
    #[msg("Bridge is not active")]
    BridgeNotActive,
    #[msg("Unauthorized: signer is not a valid admin")]
    NotAdmin,
    #[msg("Unauthorized: signer is not the bridge authority")]
    NotBridgeAuthority,
    #[msg("Locked balance report is stale")]
    StaleBalance,
    #[msg("Minting would exceed the allowed difference from locked balance")]
    ExcessiveDiff,
    #[msg("Invalid enable threshold: must be between 1 and NUM_ADMINS")]
    InvalidThreshold,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("Admin already voted")]
    AlreadyVoted,
    #[msg("Duplicate admin address")]
    DuplicateAdmin,
    #[msg("Invalid pubkey: zero address not allowed")]
    InvalidPubkey,
    #[msg("Amount must be greater than zero")]
    InvalidAmount,
    #[msg("Proposed config params do not match previous votes")]
    ConfigParamsMismatch,
    #[msg("Arithmetic overflow on safe cast")]
    SafeCastOverflow,
    #[msg("Invalid parameter value")]
    InvalidParam,
}
