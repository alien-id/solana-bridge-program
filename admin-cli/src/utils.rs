use anchor_client::solana_sdk::{instruction::AccountMeta, pubkey::Pubkey};
use anchor_spl::token_2022::spl_token_2022::{
    extension::{BaseStateWithExtensions, StateWithExtensions, transfer_hook::TransferHook},
    state::Mint as SplMint2022,
};
use spl_transfer_hook_interface::offchain::add_extra_account_metas_for_execute;
use solana_bridge_program::constants::{BRIDGE_CONFIG_SEED, MINT_AUTHORITY_SEED, ORDER_SEED, VOUCHER_SEED};
use std::sync::Arc;

pub(crate) fn get_bridge_config_address(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[BRIDGE_CONFIG_SEED], program_id)
}

pub(crate) fn get_mint_authority_address(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[MINT_AUTHORITY_SEED], program_id)
}

pub(crate) fn get_order_address(program_id: &Pubkey, order_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[ORDER_SEED, &order_id.to_le_bytes()], program_id)
}

pub(crate) fn get_voucher_address(program_id: &Pubkey, voucher_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[VOUCHER_SEED, &voucher_id.to_le_bytes()], program_id)
}

pub(crate) fn get_transfer_hook_remaining_accounts(
    rpc_client: &solana_rpc_client::rpc_client::RpcClient,
    source: &Pubkey,
    mint: &Pubkey,
    destination: &Pubkey,
    authority: &Pubkey,
    amount: u64,
) -> anyhow::Result<Vec<AccountMeta>> {
    let mint_account = match rpc_client.get_account(mint) {
        Ok(acc) => acc,
        Err(_) => return Ok(vec![]),
    };

    let mint_data = StateWithExtensions::<SplMint2022>::unpack(&mint_account.data)?;

    let hook_extension = match mint_data.get_extension::<TransferHook>() {
        Ok(ext) => ext,
        Err(_) => return Ok(vec![]),
    };

    let hook_program_id = match Option::<Pubkey>::from(hook_extension.program_id) {
        Some(id) => id,
        None => return Ok(vec![]),
    };

    let mut ix = anchor_client::solana_sdk::instruction::Instruction {
        program_id: anchor_spl::token_2022::ID,
        accounts: vec![
            AccountMeta::new(*source, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new(*destination, false),
            AccountMeta::new_readonly(*authority, false),
        ],
        data: vec![],
    };

    let url = rpc_client.url();
    let async_client = Arc::new(solana_rpc_client::nonblocking::rpc_client::RpcClient::new(url));

    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            add_extra_account_metas_for_execute(
                &mut ix,
                &hook_program_id,
                source,
                mint,
                destination,
                authority,
                amount,
                |address| {
                    let client = async_client.clone();
                    async move {
                        client
                            .get_multiple_accounts(&[address])
                            .await
                            .map(|accs| accs.into_iter().next().flatten().map(|a| a.data))
                            .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)
                    }
                },
            )
            .await
            .map_err(|e| anyhow::anyhow!("Failed to resolve transfer hook accounts: {:?}", e))
        })?;

    Ok(ix.accounts[4..].to_vec())
}
