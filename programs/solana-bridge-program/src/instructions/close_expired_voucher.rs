use anchor_lang::prelude::*;
use crate::constants::VOUCHER_SEED;
use crate::errors::BridgeError;
use crate::state::VoucherRecord;

#[derive(Accounts)]
#[instruction(voucher_id: u64)]
pub struct CloseExpiredVoucher<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VOUCHER_SEED, &voucher_id.to_le_bytes()],
        bump,
        close = caller,
    )]
    pub voucher_record: Account<'info, VoucherRecord>,

    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<CloseExpiredVoucher>, _voucher_id: u64) -> Result<()> {
    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp > ctx.accounts.voucher_record.ttl,
        BridgeError::VoucherExpired
    );
    Ok(())
}
