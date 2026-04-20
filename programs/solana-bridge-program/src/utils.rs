use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::program_error::ProgramError;
use anchor_spl::token_interface::spl_token_2022;
use spl_token_2022::extension::{BaseStateWithExtensions, StateWithExtensions, transfer_hook::TransferHook};
use crate::errors::BridgeError;

pub fn get_hook_program_id(mint_info: &AccountInfo) -> Result<Option<Pubkey>> {
    let data = mint_info.try_borrow_data()?;
    let mint = StateWithExtensions::<spl_token_2022::state::Mint>::unpack(&data)?;
    match mint.get_extension::<TransferHook>() {
        Ok(hook) => Ok(Option::<Pubkey>::from(hook.program_id)),
        Err(ProgramError::InvalidAccountData) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub fn validate_hook_accounts(
    remaining: &[AccountInfo],
    mint: &Pubkey,
    owner: &Pubkey,
    hook_program_id: &Pubkey,
) -> Result<()> {
    require!(remaining.len() == 8, BridgeError::InvalidHookAccountsCount);

    let (expected_config, _) = Pubkey::find_program_address(
        &[b"config", mint.as_ref()],
        hook_program_id,
    );
    require!(remaining[0].key() == expected_config, BridgeError::InvalidHookAccounts);
    require!(remaining[0].owner == hook_program_id, BridgeError::InvalidHookAccounts);

    let config_data = remaining[0].try_borrow_data()?;
    require!(config_data.len() >= 136, BridgeError::InvalidHookAccounts);
    let credential = Pubkey::from(<[u8; 32]>::try_from(&config_data[40..72]).unwrap());
    let schema = Pubkey::from(<[u8; 32]>::try_from(&config_data[72..104]).unwrap());
    let sas_program = Pubkey::from(<[u8; 32]>::try_from(&config_data[104..136]).unwrap());
    drop(config_data);

    require!(remaining[1].key() == credential, BridgeError::InvalidHookAccounts);
    require!(remaining[2].key() == schema, BridgeError::InvalidHookAccounts);
    require!(remaining[3].key() == sas_program, BridgeError::InvalidHookAccounts);

    let (expected_attestation, _) = Pubkey::find_program_address(
        &[b"attestation", credential.as_ref(), schema.as_ref(), owner.as_ref()],
        &sas_program,
    );
    require!(remaining[4].key() == expected_attestation, BridgeError::InvalidHookAccounts);

    let (expected_whitelist, _) = Pubkey::find_program_address(
        &[b"whitelist", mint.as_ref(), owner.as_ref()],
        hook_program_id,
    );
    require!(remaining[5].key() == expected_whitelist, BridgeError::InvalidHookAccounts);

    require!(remaining[6].key() == *hook_program_id, BridgeError::InvalidHookAccounts);

    let (expected_extra_meta, _) = Pubkey::find_program_address(
        &[b"extra-account-metas", mint.as_ref()],
        hook_program_id,
    );
    require!(remaining[7].key() == expected_extra_meta, BridgeError::InvalidHookAccounts);

    Ok(())
}

pub fn build_transfer_checked_ix(
    token_program: &Pubkey,
    source: &Pubkey,
    mint: &Pubkey,
    destination: &Pubkey,
    authority: &Pubkey,
    amount: u64,
    decimals: u8,
) -> Result<Instruction> {
    spl_token_2022::instruction::transfer_checked(
        token_program,
        source,
        mint,
        destination,
        authority,
        &[],
        amount,
        decimals,
    ).map_err(|_| error!(BridgeError::CpiError))
}
