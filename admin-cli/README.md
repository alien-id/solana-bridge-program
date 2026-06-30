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
- `info` — print bridge config state, balances, admin votes, rate limiter config, pending config hash, observer, and any pending mint-authority-transfer proposal
- `initialize --waln-mint <PUBKEY> --admin1 <PUBKEY> --admin2 <PUBKEY> --admin3 <PUBKEY> --enable-threshold <N> --bridge-authority <PUBKEY> --min-bridge-amount <AMOUNT> --per-tx-cap-mint <AMOUNT> --per-tx-cap-burn <AMOUNT> [--mint-rate-limit <AMOUNT>] [--mint-rate-period-slots <SLOTS>] [--burn-rate-limit <AMOUNT>] [--burn-rate-period-slots <SLOTS>] [--config-timelock-secs <SECONDS>]` — initialize the bridge program (deployer signs); `--mint-rate-limit` and `--burn-rate-limit` default to `0` (disabled); `--mint-rate-period-slots` and `--burn-rate-period-slots` default to one day in slots; `--config-timelock-secs` defaults to `0`
- `disable --target <mint|burn>` — pause mint or burn independently; clears all pending enable votes for that target (any admin **or the observer**)
- `vote-enable --target <mint|burn>` — cast a vote to unpause mint or burn; activates when threshold is reached (any admin)
- `vote-update-config [--enable-threshold <N>] [--bridge-authority <PUBKEY>] [--replace-admin-index <INDEX> --replace-admin-pubkey <PUBKEY>] [--mint-rate-limit <AMOUNT>] [--mint-rate-period-slots <SLOTS>] [--burn-rate-limit <AMOUNT>] [--burn-rate-period-slots <SLOTS>] [--per-tx-cap-mint <AMOUNT>] [--per-tx-cap-burn <AMOUNT>] [--min-bridge-amount <AMOUNT>] [--supply-check-enabled <true|false>] [--config-timelock-secs <SECONDS>]` — cast a vote to update config params; applies when threshold is reached (any admin; `--replace-admin-index` and `--replace-admin-pubkey` must be provided together)
- `execute-config <same flags as vote-update-config>` — execute a queued config change after the timelock has elapsed (any admin)
- `cancel-config` — cancel a queued config change (any admin)
- `revoke-config-vote` — revoke the caller's own pending `vote-update-config` vote; resets the pending config hash if no votes remain (any admin)
- `vote-set-observer --observer <PUBKEY>` — cast a vote to set the observer address; applies automatically when `enable_threshold` admins vote for the same address (any admin)
- `replace-bridge-authority --bridge-authority <PUBKEY>` — cast a vote to replace the bridge authority; applies when threshold is reached (any admin)
- `vote-transfer-mint-authority --new-authority <PUBKEY>` — cast a vote to transfer the wALN SPL mint authority away from the program PDA to `<PUBKEY>`; on the `enable_threshold`-th matching vote it is queued behind the config timelock (any admin). The first voter funds the proposal account's rent
- `execute-transfer-mint-authority` — execute the queued mint-authority transfer once the timelock has elapsed, then close the proposal and refund its rent to the original payer (any admin). **Irreversible** — the program can no longer mint afterwards
- `cancel-transfer-mint-authority` — cancel the pending mint-authority-transfer proposal and refund its rent to the original payer (any single admin)
- `redeem-voucher --voucher-id <ID> --amount <AMOUNT> --recipient <PUBKEY>` — redeem a bridge voucher and mint wALN to the recipient (bridge authority signs)
- `bridge --amount <AMOUNT> --alien-address <HEX> [--caller <PUBKEY>]` — burn wALN and create a bridge order to the alien chain; `--alien-address` is a 16-byte alien chain address encoded as 32 hex characters (keypair is the user signing the burn); `--caller` optionally specifies a separate fee-payer pubkey for transaction fees and page rent (defaults to the signing keypair)
- `order-info --order-id <ID>` — fetch and display the on-chain state of a bridge order by its numeric ID

### Rate Limiter Parameters (via `vote-update-config`)
| Flag | Description |
|---|---|
| `--mint-rate-limit <AMOUNT>` | Max wALN (base units) mintable within `--mint-rate-period-slots` slots. `0` = disabled. |
| `--mint-rate-period-slots <SLOTS>` | Slot window for the mint rate limit. |
| `--burn-rate-limit <AMOUNT>` | Max wALN (base units) burnable within `--burn-rate-period-slots` slots. `0` = disabled. |
| `--burn-rate-period-slots <SLOTS>` | Slot window for the burn rate limit. |
| `--per-tx-cap-mint <AMOUNT>` | Maximum wALN per single mint transaction. |
| `--per-tx-cap-burn <AMOUNT>` | Maximum wALN per single burn transaction. |
| `--min-bridge-amount <AMOUNT>` | Minimum wALN required per bridge (burn) order. |
| `--supply-check-enabled <true\|false>` | Enable or disable the on-chain supply integrity check. |

## Examples

### Info
```sh
admin-cli info
admin-cli --cluster mainnet --keypair ~/.config/solana/admin.json info
admin-cli --cluster http://127.0.0.1:8899 info
```

### Pause / unpause
```sh
# Pause minting (any admin or observer)
admin-cli disable --target mint

# Pause burning (any admin or observer)
admin-cli disable --target burn

# Vote to unpause minting (repeat for threshold admins)
admin-cli vote-enable --target mint

# Vote to unpause burning (repeat for threshold admins)
admin-cli vote-enable --target burn
```

### Set observer (requires threshold votes)
```sh
# Each admin runs this with the same address; applies on the threshold vote
admin-cli vote-set-observer --observer <OBSERVER_PUBKEY>

# Example
admin-cli vote-set-observer --observer 49SUxfgytPSoDLHHe694YUW7bZ7s8tFnQdUS78u5QvZ6
```

The observer address gains the ability to call `disable` (pause mint or burn) and nothing else.

### Transfer the mint authority (requires threshold votes + timelock)
This hands the wALN SPL `MintTokens` authority from the program's mint-authority PDA to a new address. It is the irreversible "decommission / hand off mint control" operation: once executed, the program can no longer mint (`redeem-voucher` and bridge-side mints will fail).

```sh
# Each admin runs this with the SAME new authority; the threshold-th vote queues
# the transfer behind the config timelock. The first voter pays the proposal rent.
admin-cli vote-transfer-mint-authority --new-authority <NEW_AUTHORITY_PUBKEY>

# After the timelock elapses, any admin executes it (IRREVERSIBLE).
# Rent is refunded to the original (first-voter) payer automatically.
admin-cli execute-transfer-mint-authority

# Any single admin can abort a pending proposal before it is executed.
admin-cli cancel-transfer-mint-authority

# Inspect the pending proposal (votes, target, queued/eta) at any time.
admin-cli info
```

### Update config
```sh
# Vote to replace admin at index 0
admin-cli vote-update-config --replace-admin-index 0 --replace-admin-pubkey <NEW_PUBKEY>

# Set mint rate limit to 1000 WALN per 500 slots
admin-cli vote-update-config --mint-rate-limit 1000000000000 --mint-rate-period-slots 500

# Set per-tx mint cap
admin-cli vote-update-config --per-tx-cap-mint 10000000000000

# Update minimum bridge amount
admin-cli vote-update-config --min-bridge-amount 5000000000

# Disable supply check
admin-cli vote-update-config --supply-check-enabled false

# Revoke your own config vote
admin-cli revoke-config-vote

# Vote to replace the bridge authority
admin-cli replace-bridge-authority --bridge-authority <NEW_PUBKEY>

# Execute a queued config change after timelock elapses
admin-cli execute-config --per-tx-cap-mint 10000000000000

# Cancel a queued config change
admin-cli cancel-config
```

### Redeem voucher / bridge
```sh
# Redeem a bridge voucher (bridge authority keypair)
admin-cli --keypair ~/.config/solana/bridge-authority.json redeem-voucher \
  --voucher-id <64-char-hex> --amount 1000000000 --recipient <USER_PUBKEY>

# Bridge wALN to the alien chain (user signs, user pays fees)
admin-cli --keypair ~/.config/solana/user.json bridge \
  --amount 2000000000000 --alien-address 000000010100000000000550ddb1afe5

# Bridge with a separate fee payer
admin-cli --keypair ~/.config/solana/user.json bridge \
  --amount 2000000000000 --alien-address 000000010100000000000550ddb1afe5 \
  --caller <FEE_PAYER_PUBKEY>

# Fetch a specific bridge order
admin-cli order-info --order-id 42
```

### Key flags
```sh
# Use a base58 keypair string from file
admin-cli --keypair-base58-file ./admin.key info

# Point to local validator
admin-cli --cluster http://127.0.0.1:8899 info
```
