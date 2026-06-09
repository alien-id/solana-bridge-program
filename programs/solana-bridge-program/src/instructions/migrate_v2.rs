use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_lang::solana_program::system_instruction;
use crate::constants::BRIDGE_CONFIG_SEED;
use crate::errors::BridgeError;
use crate::state::BridgeConfig;

// ── Byte offsets in account data (discriminator prefix = 8 bytes) ─────────────
//
// OLD layout on-chain (main, 310 bytes total):
//   [  0..  8]  discriminator
//   [285..293]  total_burned: u64   (struct offset 277)
//   [293..301]  next_order_id: u64  (struct offset 285) ← REMOVED
//   [301..309]  min_bridge_amount: u64  (struct offset 293)
//   [309]       supply_check_enabled: bool (struct offset 301)
//
// NEW layout (this PR, 318 bytes total):
//   [  0..  8]  discriminator
//   [285..293]  total_burned: u64   (unchanged)
//   [293..301]  min_bridge_amount: u64  (shifted -8)
//   [301]       supply_check_enabled: bool (shifted -8)
//   [302..310]  total_orders: u64   (new; seeded from old next_order_id)
//   [310..318]  current_page: u64   (new; 0 — paged log starts fresh)
//
const OLD_SIZE: usize = 310;
const NEW_SIZE: usize = 8 + BridgeConfig::INIT_SPACE;

const OLD_NEXT_ORDER_ID_OFF: usize = 293;
const OLD_MIN_BRIDGE_AMOUNT_OFF: usize = 301;
const OLD_SUPPLY_CHECK_OFF: usize = 309;

const NEW_MIN_BRIDGE_AMOUNT_OFF: usize = 293;
const NEW_SUPPLY_CHECK_OFF: usize = 301;
const NEW_TOTAL_ORDERS_OFF: usize = 302;
const NEW_CURRENT_PAGE_OFF: usize = 310;

#[derive(Accounts)]
pub struct MigrateV2<'info> {
    #[account(mut)]
    pub deployer: Signer<'info>,

    /// CHECK: PDA verified via seeds; deserialization is intentionally skipped
    /// because the on-chain account carries the old BridgeConfig layout
    /// (next_order_id present, total_orders/current_page absent).
    /// We realloc and shift bytes manually.
    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<MigrateV2>) -> Result<()> {
    let account_info = ctx.accounts.bridge_config.to_account_info();
    let current_size = account_info.data_len();

    require!(current_size == OLD_SIZE, BridgeError::AlreadyMigrated);

    // 1. Read the three fields that change position, before any writes.
    let (next_order_id_val, min_bridge_amount_val, supply_check_enabled_val) = {
        let data = account_info.try_borrow_data()?;
        let next_order_id_val = u64::from_le_bytes(
            data[OLD_NEXT_ORDER_ID_OFF..OLD_NEXT_ORDER_ID_OFF + 8]
                .try_into()
                .unwrap(),
        );
        let min_bridge_amount_val = u64::from_le_bytes(
            data[OLD_MIN_BRIDGE_AMOUNT_OFF..OLD_MIN_BRIDGE_AMOUNT_OFF + 8]
                .try_into()
                .unwrap(),
        );
        let supply_check_enabled_val = data[OLD_SUPPLY_CHECK_OFF];
        (next_order_id_val, min_bridge_amount_val, supply_check_enabled_val)
    };

    // 2. Fund rent for the 8 extra bytes if needed.
    let rent = Rent::get()?;
    let new_minimum_balance = rent.minimum_balance(NEW_SIZE);
    let current_lamports = account_info.lamports();

    if new_minimum_balance > current_lamports {
        let lamports_diff = new_minimum_balance.saturating_sub(current_lamports);
        invoke(
            &system_instruction::transfer(
                ctx.accounts.deployer.key,
                account_info.key,
                lamports_diff,
            ),
            &[
                ctx.accounts.deployer.to_account_info(),
                account_info.clone(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;
    }

    // 3. Realloc to new size. New trailing bytes are zero-initialised by runtime.
    account_info.resize(NEW_SIZE)?;

    // 4. Write the new layout.
    let mut data = account_info.try_borrow_mut_data()?;

    // Shift min_bridge_amount 8 bytes earlier (overwrites old next_order_id slot).
    data[NEW_MIN_BRIDGE_AMOUNT_OFF..NEW_MIN_BRIDGE_AMOUNT_OFF + 8]
        .copy_from_slice(&min_bridge_amount_val.to_le_bytes());

    // Shift supply_check_enabled 8 bytes earlier.
    data[NEW_SUPPLY_CHECK_OFF] = supply_check_enabled_val;

    // total_orders = old next_order_id (preserves the running order counter).
    data[NEW_TOTAL_ORDERS_OFF..NEW_TOTAL_ORDERS_OFF + 8]
        .copy_from_slice(&next_order_id_val.to_le_bytes());

    // current_page = 0: the paged order log starts fresh. Old BridgeOrder PDAs
    // were individual accounts, not pages, so no existing page state to recover.
    data[NEW_CURRENT_PAGE_OFF..NEW_CURRENT_PAGE_OFF + 8]
        .copy_from_slice(&0u64.to_le_bytes());

    Ok(())
}
