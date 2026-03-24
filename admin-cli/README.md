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
- `info` — print bridge config state, balances, admin votes, and pending config hash
- `initialize --waln-mint <PUBKEY> --admin1 <PUBKEY> --admin2 <PUBKEY> --admin3 <PUBKEY> --enable-threshold <N> --bridge-authority <PUBKEY> --max-diff-bps <BPS> --balance-staleness-sec <SECONDS>` — initialize the bridge program (deployer signs)
- `disable` — disable the bridge and clear all pending votes (any admin)
- `vote-enable` — cast a vote to enable the bridge; activates when threshold is reached (any admin)
- `update-locked-balance <NEW_BALANCE>` — update the locked ALN balance; may auto-disable the bridge if minted WALN exceeds the new limit (bridge authority signs)
- `vote-update-config [--max-diff-bps <BPS>] [--balance-staleness-sec <SECONDS>] [--enable-threshold <N>] [--bridge-authority <PUBKEY>] [--new-admin1 <PUBKEY> --new-admin2 <PUBKEY> --new-admin3 <PUBKEY>]` — cast a vote to update config params; applies when threshold is reached (any admin; all three `--new-admin` flags must be provided together)
- `mint-waln <RECIPIENT_PUBKEY> <AMOUNT>` — mint WALN tokens to the recipient's associated token account (bridge authority signs)

## Examples
- Show state on devnet:
  - `admin-cli info`
- Initialize the bridge:
  - `admin-cli initialize --waln-mint <WALN_MINT> --admin1 <PUBKEY1> --admin2 <PUBKEY2> --admin3 <PUBKEY3> --enable-threshold 2 --bridge-authority <BRIDGE_AUTH> --max-diff-bps 500 --balance-staleness-sec 3600`
- Vote to enable the bridge:
  - `admin-cli vote-enable`
- Disable the bridge:
  - `admin-cli disable`
- Update locked ALN balance (bridge authority):
  - `admin-cli --keypair ~/.config/solana/bridge-authority.json update-locked-balance 1000000000000`
- Vote to update max diff BPS:
  - `admin-cli vote-update-config --max-diff-bps 300`
- Vote to replace all admins:
  - `admin-cli vote-update-config --new-admin1 <PUBKEY1> --new-admin2 <PUBKEY2> --new-admin3 <PUBKEY3>`
- Mint WALN to a recipient (bridge authority):
  - `admin-cli --keypair ~/.config/solana/bridge-authority.json mint-waln <RECIPIENT_PUBKEY> 1000000000`
- Run on mainnet with custom keypair:
  - `admin-cli --cluster mainnet --keypair ~/.config/solana/admin.json info`
- Use a base58 keypair string from file:
  - `admin-cli --keypair-base58-file ./admin.key info`
- Point to local validator:
  - `admin-cli --cluster http://127.0.0.1:8899 info`
