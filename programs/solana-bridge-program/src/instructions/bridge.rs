use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_lang::system_program::{self, Allocate, Assign, CreateAccount, Transfer};
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount, spl_token_2022};
use crate::constants::{BRIDGE_CONFIG_SEED, NUM_ADMINS, ORDER_PAGE_SEED};
use crate::errors::BridgeError;
use crate::events::{BridgeOrderCreated, SupplyMismatchPaused};
use crate::state::{
    BridgeConfig, OrderEntry, ENTRY_LEN, ENTRY_VERSION, HEADER_LEN, read_capacity, read_count,
    write_count, write_header,
};

#[derive(Accounts)]
#[instruction(amount: u64, alien_address: [u8; 16], page_hint: u64)]
pub struct Bridge<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,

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
    /// first write to this page. The client passes page_hint = bridge_config.current_page
    /// so this account is valid whether the order lands here or rolls over to order_page_hi.
    #[account(
        mut,
        seeds = [ORDER_PAGE_SEED, &page_hint.to_le_bytes()],
        bump,
    )]
    pub order_page_lo: UncheckedAccount<'info>,

    /// CHECK: raw byte buffer; seeds bind it to page_hint + 1. Covers the case
    /// where other transactions filled the active page and advanced current_page
    /// one page ahead of the client's hint. `wrapping_add` keeps the seed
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

    require!(
        config.per_tx_cap_burn > 0 && amount <= config.per_tx_cap_burn,
        BridgeError::PerTxCapExceeded
    );

    let now_slot = Clock::get()?.slot;
    config.burn_rate.consume(now_slot, amount)?;

    // Global, layout-independent sequence number. With positioning decoupled
    // below, this is now only a unique id / running statistic — it no longer
    // dictates which page or offset the order lands on.
    let order_id = config.total_orders;
    config.total_orders = config.total_orders.checked_add(1).ok_or(BridgeError::Overflow)?;

    // Positioning is driven by config.current_page plus each page's self-described
    // header (count / capacity), NOT by order_id / PAGE_CAPACITY. A future entry-size
    // (capacity) change therefore only affects pages created afterwards; historical
    // pages keep their own width and stay addressable.
    //
    // The client passes page_hint = its read of config.current_page. Between that
    // read and execution the active page may have filled and rolled forward by one,
    // so we accept current_page == page_hint or page_hint + 1 and select the matching
    // pre-declared account. checked_add keeps page_hint == u64::MAX panic-free.
    let hint_hi = page_hint.checked_add(1).ok_or(BridgeError::InvalidPageHint)?;
    let current_page = config.current_page;
    require!(
        current_page == page_hint || current_page == hint_hi,
        BridgeError::InvalidPageHint
    );

    let caller_ai = ctx.accounts.caller.to_account_info();
    let system_ai = ctx.accounts.system_program.to_account_info();

    // Resolve the account backing config.current_page.
    let (cur_ai, cur_bump) = if current_page == page_hint {
        (ctx.accounts.order_page_lo.to_account_info(), ctx.bumps.order_page_lo)
    } else {
        (ctx.accounts.order_page_hi.to_account_info(), ctx.bumps.order_page_hi)
    };

    // Create the active page lazily, then read its self-described fill state.
    if cur_ai.data_is_empty() {
        create_page(&cur_ai, &caller_ai, &system_ai, current_page, cur_bump, ctx.program_id)?;
    }
    let (cur_count, cur_capacity) = {
        let data = cur_ai.try_borrow_data()?;
        (
            read_count(&data).map_err(|_| error!(BridgeError::InvalidOrderPage))?,
            read_capacity(&data).map_err(|_| error!(BridgeError::InvalidOrderPage))?,
        )
    };

    // Choose the write target: the current page if it has room, otherwise roll
    // forward exactly one page. The roll target (current_page + 1) must be the
    // pre-declared hi account, which is only present when current_page == page_hint;
    // otherwise the client's hint is too stale and must be refreshed.
    let (target_ai, target_page, target_offset) = if cur_count < cur_capacity {
        (cur_ai, current_page, cur_count)
    } else {
        require!(current_page == page_hint, BridgeError::InvalidPageHint);

        let next_ai = ctx.accounts.order_page_hi.to_account_info();
        let next_bump = ctx.bumps.order_page_hi;
        let next_page = current_page.checked_add(1).ok_or(BridgeError::Overflow)?; // == hint_hi

        if next_ai.data_is_empty() {
            create_page(&next_ai, &caller_ai, &system_ai, next_page, next_bump, ctx.program_id)?;
        }
        let next_offset = {
            let data = next_ai.try_borrow_data()?;
            let cap = read_capacity(&data).map_err(|_| error!(BridgeError::InvalidOrderPage))?;
            let cnt = read_count(&data).map_err(|_| error!(BridgeError::InvalidOrderPage))?;
            require!(cnt < cap, BridgeError::InvalidPageHint);
            cnt
        };

        // Advance the persistent cursor so later orders start from the new page.
        config.current_page = next_page;
        (next_ai, next_page, next_offset)
    };

    let needed_len = HEADER_LEN
        .checked_add(
            (target_offset as usize)
                .checked_add(1)
                .ok_or(BridgeError::Overflow)?
                .checked_mul(ENTRY_LEN)
                .ok_or(BridgeError::Overflow)?,
        )
        .ok_or(BridgeError::Overflow)?;
    ensure_page_len(&target_ai, &caller_ai, &system_ai, needed_len)?;

    // Append the entry at the page's own current count and bump that count.
    {
        let mut data = target_ai.try_borrow_mut_data()?;
        let entry = OrderEntry { version: ENTRY_VERSION, amount, alien_address };
        entry
            .encode_into(&mut data, target_offset as usize)
            .map_err(|_| error!(BridgeError::InvalidOrderPage))?;
        write_count(&mut data, target_offset + 1)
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
        page_index: target_page,
        offset: target_offset,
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
    let needed = Rent::get()?.minimum_balance(HEADER_LEN);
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
            HEADER_LEN as u64,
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
            HEADER_LEN as u64,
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

fn ensure_page_len<'info>(
    page: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    needed_len: usize,
) -> Result<()> {
    if page.data_len() >= needed_len {
        return Ok(());
    }

    let needed_lamports = Rent::get()?.minimum_balance(needed_len);
    let current_lamports = page.lamports();
    if needed_lamports > current_lamports {
        system_program::transfer(
            CpiContext::new(
                system_program.clone(),
                Transfer {
                    from: payer.clone(),
                    to: page.clone(),
                },
            ),
            needed_lamports - current_lamports,
        )?;
    }

    page.resize(needed_len)
        .map_err(|_| error!(BridgeError::InvalidOrderPage))?;
    Ok(())
}
