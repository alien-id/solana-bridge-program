use anchor_lang::prelude::*;

#[error_code]
pub enum BridgeError {
    #[msg("Bridge is not active")]
    BridgeNotActive,
    #[msg("Unauthorized: signer is not a valid admin")]
    NotAdmin,
    #[msg("Invalid enable threshold: must be greater than 2 and at most NUM_ADMINS")]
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
    #[msg("Admin has not voted on the pending config")]
    NotVoted,
    #[msg("Target is already paused")]
    AlreadyPaused,
    #[msg("Invalid voucher signature")]
    InvalidVoucherSignature,
    #[msg("Admin being replaced cannot vote on this proposal")]
    ReplacedAdminCannotVote,
    #[msg("Invalid admin index")]
    InvalidAdminIndex,
    #[msg("Amount exceeds the maximum allowed per transaction")]
    PerTxCapExceeded,
    #[msg("Config timelock has not elapsed yet")]
    TimelockNotElapsed,
    #[msg("No pending config change to execute or cancel")]
    NoPendingConfig,
    #[msg("A config change is already pending; execute or cancel it first")]
    ConfigAlreadyPending,
    #[msg("Timelock exceeds the maximum allowed")]
    TimelockExceedsMax,
    #[msg("Order page account has an invalid layout or discriminator")]
    InvalidOrderPage,
    #[msg("page_hint must equal the page where this order lands (or one page behind)")]
    InvalidPageHint,
    #[msg("Proposed observer address does not match previous votes")]
    ObserverVoteMismatch,
    #[msg("Proposed mint authority does not match previous votes")]
    MintAuthorityVoteMismatch,
    #[msg("Mint authority transfer is already queued; execute or cancel it first")]
    TransferAlreadyQueued,
    #[msg("No mint authority transfer is queued for execution")]
    NoPendingTransfer,
}
