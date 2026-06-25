# admin-cli

Command-line admin tool for the solana-bridge-program contract.

## Prerequisites
- Rust toolchain
- Solana CLI keypair with admin or bridge-authority role

## Build
- Release: `cargo build --release --locked --bin admin-cli`
- Run from repo root or `admin-cli` directory

## Usage
```
admin-cli [--keypair <PATH> | --keypair-base58-file <PATH>] [--cluster <CLUSTER_OR_RPC_URL>] [--override-program-id <PROGRAM_ID>] <COMMAND>
```
- `--keypair, -k` (default: `~/.config/solana/id.json`)
- `--keypair-base58-file` (file containing base58-encoded keypair string)
- `--cluster, -c` (default: `devnet`; accepts `mainnet`, `devnet`, `localnet`/`localhost`, or full RPC URL)
- `--override-program-id, -o` (override deployed program ID for requests)

### Commands
- `info` — print bridge config state, balances, admin votes, rate limiter config, and pending config hash
- `initialize --waln-mint <PUBKEY> --admin1 <PUBKEY> --admin2 <PUBKEY> --admin3 <PUBKEY> --enable-threshold <N> --bridge-authority <PUBKEY> --min-bridge-amount <AMOUNT> --per-tx-cap-mint <AMOUNT> --per-tx-cap-burn <AMOUNT> [--mint-rate-limit <AMOUNT>] [--mint-rate-period-slots <SLOTS>] [--burn-rate-limit <AMOUNT>] [--burn-rate-period-slots <SLOTS>] [--config-timelock-secs <SECONDS>]` — initialize the bridge program (deployer signs); `--mint-rate-limit` and `--burn-rate-limit` default to `0` (disabled); `--mint-rate-period-slots` and `--burn-rate-period-slots` default to one day in slots; `--config-timelock-secs` defaults to `0`
- `disable --target <mint|burn>` — pause mint or burn independently; clears all pending enable votes for that target (any admin)
- `vote-enable --target <mint|burn>` — cast a vote to unpause mint or burn; activates when threshold is reached (any admin)
- `vote-update-config [--enable-threshold <N>] [--bridge-authority <PUBKEY>] [--replace-admin-index <INDEX> --replace-admin-pubkey <PUBKEY>] [--max-amount-per-slots <AMOUNT>] [--slot-window <SLOTS>] [--max-amount-per-seconds <AMOUNT>] [--time-window <SECONDS>] [--min-bridge-amount <AMOUNT>] [--supply-check-enabled <true|false>]` — cast a vote to update config params; applies when threshold is reached (any admin; `--replace-admin-index` and `--replace-admin-pubkey` must be provided together)
- `redeem-voucher --voucher-id <ID> --amount <AMOUNT> --recipient <PUBKEY>` — redeem a bridge voucher and mint wALN to the recipient (bridge authority signs)
- `revoke-config-vote` — revoke the caller's own pending `vote-update-config` vote; resets the pending config hash if no votes remain (any admin)
- `migrate-v1` — one-time post-upgrade migration: reallocates the bridge config account to the new size and sets `supply_check_enabled = true` (deployer signs; run once after upgrading to a version that adds this field)
- `replace-bridge-authority --bridge-authority <PUBKEY>` — cast a vote to replace the bridge authority; applies when threshold is reached (any admin)
- `bridge --amount <AMOUNT> --alien-address <HEX> [--caller <PUBKEY>]` — burn wALN and create a bridge order to the alien chain; `--alien-address` is a 16-byte alien chain address encoded as 32 hex characters (keypair is the user signing the burn); `--caller` optionally specifies a separate fee-payer pubkey for transaction fees and page rent (defaults to the signing keypair)
- `order-info --order-id <ID>` — fetch and display the on-chain state of a bridge order by its numeric ID

### Rate Limiter Parameters (via `vote-update-config`)
| Flag | Description |
|---|---|
| `--max-amount-per-slots <AMOUNT>` | Max lamports of wALN mintable within `--slot-window` slots. `0` = disabled. |
| `--slot-window <SLOTS>` | Number of Solana slots for the slot-based rate limit window. Required when `--max-amount-per-slots` > 0. |
| `--max-amount-per-seconds <AMOUNT>` | Max lamports of wALN mintable within `--time-window` seconds. `0` = disabled. |
| `--time-window <SECONDS>` | Duration in seconds for the time-based rate limit window. Required when `--max-amount-per-seconds` > 0. |
| `--min-bridge-amount <AMOUNT>` | Minimum lamports of wALN required per bridge (burn) order. |
| `--supply-check-enabled <true\|false>` | Enable or disable the on-chain supply integrity check during bridge (burn). Enabled by default; requires admin quorum to change. |

Both rate limits can be active simultaneously. Either can be disabled independently by setting its max to `0`.

## Examples
- Show state on devnet:
  - `admin-cli info`
- Initialize the bridge:
  - `admin-cli initialize --waln-mint <WALN_MINT> --admin1 <PUBKEY1> --admin2 <PUBKEY2> --admin3 <PUBKEY3> --enable-threshold 2 --bridge-authority <BRIDGE_AUTH> --min-bridge-amount 1000000000 --per-tx-cap-mint 10000000000000 --per-tx-cap-burn 10000000000000`
- Pause minting (any admin):
  - `admin-cli disable --target mint`
- Pause burning (any admin):
  - `admin-cli disable --target burn`
- Vote to unpause minting:
  - `admin-cli vote-enable --target mint`
- Vote to unpause burning:
  - `admin-cli vote-enable --target burn`
- Vote to replace admin at index 0:
  - `admin-cli vote-update-config --replace-admin-index 0 --replace-admin-pubkey <NEW_PUBKEY>`
- Set a slot-based rate limit of 1000 WALN per 500 slots:
  - `admin-cli vote-update-config --max-amount-per-slots 1000000000000 --slot-window 500`
- Set a time-based rate limit of 5000 WALN per hour:
  - `admin-cli vote-update-config --max-amount-per-seconds 5000000000000 --time-window 3600`
- Disable the slot-based rate limit:
  - `admin-cli vote-update-config --max-amount-per-slots 0 --slot-window 0`
- Redeem a bridge voucher (bridge authority):
  - `admin-cli --keypair ~/.config/solana/bridge-authority.json redeem-voucher --voucher-id 42 --amount 1000000000 --recipient <USER_PUBKEY>`
- Bridge wALN to the alien chain (user signs, user also pays fees):
  - `admin-cli --keypair ~/.config/solana/user.json bridge --amount 2000000000000 --alien-address 000000010100000000000550ddb1afe5`
- Bridge wALN to the alien chain with a separate fee payer:
  - `admin-cli --keypair ~/.config/solana/user.json bridge --amount 2000000000000 --alien-address 000000010100000000000550ddb1afe5 --caller <FEE_PAYER_PUBKEY>`
- Revoke your own config vote (any admin):
  - `admin-cli revoke-config-vote`
- Vote to replace the bridge authority:
  - `admin-cli replace-bridge-authority --bridge-authority <NEW_PUBKEY>`
- Update minimum bridge amount via vote:
  - `admin-cli vote-update-config --min-bridge-amount 5000000000`
- Disable the supply check (requires quorum):
  - `admin-cli vote-update-config --supply-check-enabled false`
- Re-enable the supply check:
  - `admin-cli vote-update-config --supply-check-enabled true`
- Fetch info for bridge order #42:
  - `admin-cli order-info --order-id 42`
- Run post-upgrade v1 migration (deployer only, run once):
  - `admin-cli migrate-v1`
- Run on mainnet with custom keypair:
  - `admin-cli --cluster mainnet --keypair ~/.config/solana/admin.json info`
- Use a base58 keypair string from file:
  - `admin-cli --keypair-base58-file ./admin.key info`
- Point to local validator:
  - `admin-cli --cluster http://127.0.0.1:8899 info`
