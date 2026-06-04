use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_lang::system_program::{self, Allocate, Assign, CreateAccount, Transfer};
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount, spl_token_2022};
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS, ORDER_PAGE_SEED};
use crate::errors::BridgeError;
use crate::events::{BridgeOrderCreated, SupplyMismatchPaused};
use crate::state::{
    BridgeConfig, OrderEntry, ENTRY_VERSION, PAGE_CAPACITY, PAGE_LEN, write_count, write_header,
};

#[derive(Accounts)]
#[instruction(amount: u64, alien_address: [u8; 16], page_hint: u64)]
pub struct Bridge<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [BRIDGE_CONFIG_SEED],
        bump,
    )]
    pub bridge_config: Account<'info, BridgeConfig>,

    #[account(
        mut,
        address = bridge_config.waln_mint,
        mint::token_program = token_program,
    )]
    pub waln_mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = waln_mint,
        associated_token::authority = user,
        associated_token::token_program = token_program,
    )]
    pub user_token_account: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: raw byte buffer; seeds bind it to page_hint. Created lazily on
    /// first write to this page. The client passes page_hint = total_orders / PAGE_CAPACITY
    /// so this account is valid whether the order lands here or overflows to order_page_hi.
    #[account(
        mut,
        seeds = [ORDER_PAGE_SEED, &page_hint.to_le_bytes()],
        bump,
    )]
    pub order_page_lo: UncheckedAccount<'info>,

    /// CHECK: raw byte buffer; seeds bind it to page_hint + 1. Covers the case
    /// where concurrent transactions push total_orders past a page boundary and
    /// this order lands one page ahead of the hint. `wrapping_add` keeps the seed
    /// derivation panic-free for adversarial page_hint == u64::MAX; the handler
    /// rejects that case cleanly via `checked_add`.
    #[account(
        mut,
        seeds = [ORDER_PAGE_SEED, &page_hint.wrapping_add(1).to_le_bytes()],
        bump,
    )]
    pub order_page_hi: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<Bridge<'_>>, amount: u64, alien_address: [u8; 16], page_hint: u64) -> Result<()> {
    require!(alien_address != [0u8; 16], BridgeError::InvalidPubkey);

    let config = &mut ctx.accounts.bridge_config;

    require!(!config.burn_paused, BridgeError::BurnPaused);

    let amount = if amount == 0 {
        let balance = ctx.accounts.user_token_account.amount;
        require!(balance > 0, BridgeError::InvalidAmount);
        balance
    } else {
        amount
    };

    require!(amount >= config.min_bridge_amount, BridgeError::AmountBelowMinimum);

    // Atomically claim an order slot from the monotonic counter.
    // order_id is exclusively owned by this transaction after this point.
    let order_id = config.total_orders;
    config.total_orders = config.total_orders.checked_add(1).ok_or(BridgeError::Overflow)?;

    let actual_page   = order_id / PAGE_CAPACITY as u64;
    let actual_offset = (order_id % PAGE_CAPACITY as u64) as u32;

    // page_hint must equal the page this order lands on, or be one page behind
    // (valid when concurrent txs pushed the counter past a page boundary before
    // this tx executed — the hi account covers the overflow). checked_add gives a
    // clean InvalidPageHint instead of a panic when page_hint == u64::MAX.
    let hint_hi = page_hint.checked_add(1).ok_or(BridgeError::InvalidPageHint)?;
    require!(
        actual_page == page_hint || actual_page == hint_hi,
        BridgeError::InvalidPageHint
    );

    // Select the target page account
    let (target_ai, target_bump) = if actual_page == page_hint {
        (ctx.accounts.order_page_lo.to_account_info(), ctx.bumps.order_page_lo)
    } else {
        (ctx.accounts.order_page_hi.to_account_info(), ctx.bumps.order_page_hi)
    };

    let user_ai   = ctx.accounts.user.to_account_info();
    let system_ai = ctx.accounts.system_program.to_account_info();

    // Lazily create the page on first write (page 0 on program init, or any new page after overflow).
    if target_ai.data_is_empty() {
        create_page(
            &target_ai,
            &user_ai,
            &system_ai,
            actual_page,
            target_bump,
            ctx.program_id,
        )?;
    }

    // Write the entry and bump the page's own count.
    // actual_offset == the page's current count because total_orders is the
    // sole authority on ordering; no gaps can exist.
    {
        let mut data = target_ai.try_borrow_mut_data()?;
        let entry = OrderEntry { version: ENTRY_VERSION, amount, alien_address };
        entry
            .encode_into(&mut data, actual_offset as usize)
            .map_err(|_| error!(BridgeError::InvalidOrderPage))?;
        write_count(&mut data, actual_offset + 1)
            .map_err(|_| error!(BridgeError::InvalidOrderPage))?;
    }

    let ix = spl_token_2022::instruction::burn_checked(
        &spl_token_2022::id(),
        &ctx.accounts.user_token_account.key(),
        &ctx.accounts.waln_mint.key(),
        &ctx.accounts.user.key(),
        &[],
        amount,
        ctx.accounts.waln_mint.decimals,
    ).map_err(|_| error!(BridgeError::CpiError))?;

    invoke(
        &ix,
        &[
            ctx.accounts.user_token_account.to_account_info(),
            ctx.accounts.waln_mint.to_account_info(),
            ctx.accounts.user.to_account_info(),
        ],
    )?;

    ctx.accounts.waln_mint.reload()?;

    let on_chain_supply = ctx.accounts.waln_mint.supply;
    let config = &mut ctx.accounts.bridge_config;
    config.total_burned = config.total_burned.checked_add(amount).ok_or(BridgeError::Overflow)?;

    if config.supply_check_enabled {
        let expected_supply = config.total_minted_waln
            .checked_sub(config.total_burned)
            .ok_or(BridgeError::Overflow)?;

        // Only an *over*-supply (more tokens in existence than the bridge has
        // accounted for) signals an unauthorized mint and warrants halting.
        // An under-supply (on_chain < expected) is benign: it just means holders
        // burned tokens directly through the token program, reducing only their
        // own balance with no solvency impact. Treating `!=` as the trigger let
        // anyone freeze the bridge by burning a single unit out-of-band, so we
        // compare strictly greater-than instead.
        if on_chain_supply > expected_supply {
            // Latch the pause persistently. This instruction returns Ok below,
            // so the write survives (a `return Err` here would roll it back).
            // The user's burn + order entry are legitimate and stay committed.
            config.mint_paused = true;
            config.enable_mint_votes = [false; NUM_ADMINS];
            emit!(SupplyMismatchPaused { on_chain_supply, expected_supply });
        }
    }

    emit!(BridgeOrderCreated {
        order_id,
        page_index: actual_page,
        offset: actual_offset,
        sender: ctx.accounts.user.key(),
        amount,
        alien_address,
    });

    Ok(())
}

/// Create a fixed-size order page PDA (`PAGE_LEN` bytes) and write its header.
///
/// Uses the create-or-init pattern: a bare `create_account` would fail if the
/// page PDA already holds lamports, so anyone could permanently brick rollover by
/// pre-funding the next page's (deterministic) address with 1 lamport. When the
/// account is already funded we top it up to rent-exemption, then `allocate` +
/// `assign` it under the program — operations that succeed even on a pre-funded,
/// system-owned account, neutralising the griefing vector.
fn create_page<'info>(
    page: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    page_index: u64,
    bump: u8,
    program_id: &Pubkey,
) -> Result<()> {
    let needed = Rent::get()?.minimum_balance(PAGE_LEN);
    let idx = page_index.to_le_bytes();
    let seeds: &[&[u8]] = &[ORDER_PAGE_SEED, &idx, &[bump]];

    if page.lamports() == 0 {
        // Fast path: pristine address — a single create_account CPI.
        system_program::create_account(
            CpiContext::new_with_signer(
                system_program.clone(),
                CreateAccount {
                    from: payer.clone(),
                    to: page.clone(),
                },
                &[seeds],
            ),
            needed,
            PAGE_LEN as u64,
            program_id,
        )?;
    } else {
        // Pre-funded (possibly attacker-griefed): top up to rent-exemption, then
        // allocate space and assign ownership — both signed by the page PDA seeds.
        let current = page.lamports();
        if needed > current {
            system_program::transfer(
                CpiContext::new(
                    system_program.clone(),
                    Transfer {
                        from: payer.clone(),
                        to: page.clone(),
                    },
                ),
                needed - current,
            )?;
        }
        system_program::allocate(
            CpiContext::new_with_signer(
                system_program.clone(),
                Allocate {
                    account_to_allocate: page.clone(),
                },
                &[seeds],
            ),
            PAGE_LEN as u64,
        )?;
        system_program::assign(
            CpiContext::new_with_signer(
                system_program.clone(),
                Assign {
                    account_to_assign: page.clone(),
                },
                &[seeds],
            ),
            program_id,
        )?;
    }

    let mut data = page.try_borrow_mut_data()?;
    write_header(&mut data).map_err(|_| error!(BridgeError::InvalidOrderPage))?;
    Ok(())
}
