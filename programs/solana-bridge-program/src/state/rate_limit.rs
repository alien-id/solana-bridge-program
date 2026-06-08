use crate::errors::BridgeError;
use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Default)]
pub struct RateLimit {
    pub limit: u64,
    pub period_slots: u64,
    pub remaining: u64,
    pub last_slot: u64,
}

impl RateLimit {
    pub fn validate_config(&self) -> Result<()> {
        if self.limit > 0 {
            require!(self.period_slots > 0, BridgeError::InvalidRateLimitConfig);
        }
        Ok(())
    }

    pub fn consume(&mut self, now_slot: u64, amount: u64) -> Result<()> {
        if self.limit == 0 {
            return Ok(());
        }

        let elapsed = now_slot.saturating_sub(self.last_slot);

        let current = if elapsed >= self.period_slots {
            self.limit
        } else {
            let refill = (elapsed as u128)
                .checked_mul(self.limit as u128)
                .ok_or(BridgeError::Overflow)?
                .checked_div(self.period_slots as u128)
                .ok_or(BridgeError::Overflow)?;
            let grown = (self.remaining as u128)
                .checked_add(refill)
                .ok_or(BridgeError::Overflow)?;
            core::cmp::min(self.limit as u128, grown) as u64
        };

        require!(amount <= current, BridgeError::RateLimitExceeded);

        self.remaining = current - amount;
        self.last_slot = now_slot;
        Ok(())
    }
}
