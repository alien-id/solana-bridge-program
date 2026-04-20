use anchor_lang::prelude::*;

#[error_code]
pub enum BridgeError {
    #[msg("Bridge is not active")]
    BridgeNotActive,
    #[msg("Unauthorized: signer is not a valid admin")]
    NotAdmin,
    #[msg("Unauthorized: signer is not the bridge authority")]
    NotBridgeAuthority,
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
    #[msg("Invalid parameter value")]
    InvalidParam,
    #[msg("Minting is paused")]
    MintPaused,
    #[msg("Burning is paused")]
    BurnPaused,
    #[msg("Supply mismatch: on-chain supply differs from total_minted_waln")]
    SupplyMismatch,
    #[msg("Rate limit exceeded")]
    RateLimitExceeded,
    #[msg("Admin address must not equal bridge authority")]
    AdminIsBridgeAuthority,
    #[msg("CPI call failed")]
    CpiError,
    #[msg("Rate limit window must be > 0 when max amount is set")]
    InvalidRateLimitConfig,
    #[msg("Target is not currently paused")]
    NotPaused,
    #[msg("Amount is below the minimum bridge amount")]
    AmountBelowMinimum,
    #[msg("Order ID does not match the order account")]
    InvalidOrderId,
    #[msg("Admin has not voted on the pending config")]
    NotVoted,
    #[msg("Target is already paused")]
    AlreadyPaused,
    #[msg("Invalid transfer hook accounts")]
    InvalidHookAccounts,
    #[msg("Invalid number of transfer hook accounts: expected 8")]
    InvalidHookAccountsCount,
    #[msg("Invalid voucher signature")]
    InvalidVoucherSignature,
    #[msg("Voucher has expired")]
    VoucherExpired,
    #[msg("Voucher has not yet expired")]
    VoucherNotYetExpired,
    #[msg("Voucher has already been redeemed")]
    VoucherAlreadyRedeemed,
    #[msg("Frame pubkey is not set")]
    FramePubkeyNotSet,
    #[msg("Invalid frame pubkey")]
    InvalidFramePubkey,
    #[msg("Admin being replaced cannot vote on this proposal")]
    ReplacedAdminCannotVote,
    #[msg("Invalid admin index")]
    InvalidAdminIndex,
}
