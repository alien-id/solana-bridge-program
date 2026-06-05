use crate::errors::BridgeError;
use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Default)]
pub struct RateLimit {
    pub limit: u64,
    pub duration: i64,
    pub remaining: u64,
    pub last_ts: i64,
}

impl RateLimit {
    pub fn validate_config(&self) -> Result<()> {
        if self.limit > 0 {
            require!(self.duration > 0, BridgeError::InvalidRateLimitConfig);
        }
        Ok(())
    }

    pub fn consume(&mut self, now: i64, amount: u64) -> Result<()> {
        if self.limit == 0 {
            return Ok(());
        }

        let elapsed = now.saturating_sub(self.last_ts).max(0);

        let current = if elapsed >= self.duration {
            self.limit
        } else {
            let refill = (elapsed as u128)
                .checked_mul(self.limit as u128)
                .ok_or(BridgeError::Overflow)?
                .checked_div(self.duration as u128)
                .ok_or(BridgeError::Overflow)?;
            let grown = (self.remaining as u128)
                .checked_add(refill)
                .ok_or(BridgeError::Overflow)?;
            core::cmp::min(self.limit as u128, grown) as u64
        };

        require!(amount <= current, BridgeError::RateLimitExceeded);

        self.remaining = current - amount;
        self.last_ts = now;
        Ok(())
    }
}
