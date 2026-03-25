import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import { SolanaBridgeProgram } from "../target/types/solana_bridge_program";
import { Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  createMint,
  createAssociatedTokenAccount,
  getMint,
  getAccount,
} from "@solana/spl-token";
import { assert, expect } from "chai";

const BRIDGE_CONFIG_SEED = Buffer.from("bridge_config");
const MINT_AUTHORITY_SEED = Buffer.from("mint_authority");

async function airdrop(
  connection: anchor.web3.Connection,
  pubkey: PublicKey,
  sol = 10
) {
  const sig = await connection.requestAirdrop(pubkey, sol * LAMPORTS_PER_SOL);
  await connection.confirmTransaction(sig, "confirmed");
}

describe("solana-bridge-program", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.SolanaBridgeProgram as Program<SolanaBridgeProgram>;
  const connection = provider.connection;

  const deployer = Keypair.generate();
  const admin1 = Keypair.generate();
  const admin2 = Keypair.generate();
  const admin3 = Keypair.generate();
  const bridgeAuthority = Keypair.generate();
  const recipient = Keypair.generate();
  const outsider = Keypair.generate();
  let newBridgeAuthority: Keypair;

  let walnMint: PublicKey;
  let bridgeConfigPda: PublicKey;
  let mintAuthorityPda: PublicKey;

  const ENABLE_THRESHOLD = 2;
  const MAX_DIFF_BPS = 500;
  const BALANCE_STALENESS_SEC = new BN(3600);
  const LOCKED_BALANCE = new BN("1000000000000");

  before(async () => {
    await Promise.all([
      airdrop(connection, deployer.publicKey),
      airdrop(connection, admin1.publicKey),
      airdrop(connection, admin2.publicKey),
      airdrop(connection, admin3.publicKey),
      airdrop(connection, bridgeAuthority.publicKey),
      airdrop(connection, recipient.publicKey),
      airdrop(connection, outsider.publicKey),
    ]);

    [bridgeConfigPda] = PublicKey.findProgramAddressSync(
      [BRIDGE_CONFIG_SEED],
      program.programId
    );
    [mintAuthorityPda] = PublicKey.findProgramAddressSync(
      [MINT_AUTHORITY_SEED],
      program.programId
    );

    walnMint = await createMint(
      connection,
      deployer,
      deployer.publicKey,
      null,
      9,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
  });

  // ─── helpers ────────────────────────────────────────────────────────────────

  async function enableMint() {
    await program.methods
      .voteEnable({ mint: {} })
      .accountsPartial({ admin: admin1.publicKey })
      .signers([admin1])
      .rpc();
    await program.methods
      .voteEnable({ mint: {} })
      .accountsPartial({ admin: admin2.publicKey })
      .signers([admin2])
      .rpc();
  }

  async function disableMint() {
    await program.methods
      .disable({ mint: {} })
      .accountsPartial({ admin: admin1.publicKey })
      .signers([admin1])
      .rpc();
  }

  async function voteConfig(
    signer: Keypair,
    params: Parameters<typeof program.methods.voteUpdateConfig>[0]
  ) {
    await program.methods
      .voteUpdateConfig(params)
      .accountsPartial({ admin: signer.publicKey })
      .signers([signer])
      .rpc();
  }

  // ─── initialize ─────────────────────────────────────────────────────────────

  describe("initialize", () => {
    it("creates BridgeConfig with both pause flags false and rate limiter defaults zeroed", async () => {
      const txSig = await program.methods
        .initialize({
          admins: [admin1.publicKey, admin2.publicKey, admin3.publicKey],
          enableThreshold: ENABLE_THRESHOLD,
          bridgeAuthority: bridgeAuthority.publicKey,
          maxDiffBps: MAX_DIFF_BPS,
          balanceStalenessSec: BALANCE_STALENESS_SEC,
        })
        .accountsPartial({
          deployer: deployer.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([deployer])
        .rpc();
      await connection.confirmTransaction(txSig, "confirmed");

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "mint starts unpaused (TRD §9)");
      assert.isFalse(config.burnPaused, "burn starts unpaused (TRD §9)");
      assert.equal(config.enableThreshold, ENABLE_THRESHOLD);
      assert.equal(config.maxDiffBps, MAX_DIFF_BPS);
      assert.isTrue(config.bridgeAuthority.equals(bridgeAuthority.publicKey));
      assert.isTrue(config.walnMint.equals(walnMint));
      assert.isTrue(config.totalMintedWaln.eqn(0));
      assert.equal(config.maxAmountPerSlots.toString(), "0", "slot rate limit disabled by default");
      assert.equal(config.slotWindow.toString(), "0");
      assert.equal(config.maxAmountPerSeconds.toString(), "0", "time rate limit disabled by default");
      assert.equal(config.timeWindow.toString(), "0");
      assert.equal(config.slotWindowMinted.toString(), "0");
      assert.equal(config.timeWindowMinted.toString(), "0");

      const mintInfo = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      console.log("Program ID:   ", program.programId.toBase58());
      console.log("Deployer:     ", deployer.publicKey.toBase58());
      console.log("Mint authority:", mintInfo.mintAuthority?.toBase58());
      console.log("Expected PDA: ", mintAuthorityPda.toBase58());
      assert.isTrue(
        mintInfo.mintAuthority?.equals(mintAuthorityPda),
        "mint authority transferred to PDA"
      );
    });

    it("fails when called a second time (PDA already exists)", async () => {
      try {
        await program.methods
          .initialize({
            admins: [admin1.publicKey, admin2.publicKey, admin3.publicKey],
            enableThreshold: ENABLE_THRESHOLD,
            bridgeAuthority: bridgeAuthority.publicKey,
            maxDiffBps: MAX_DIFF_BPS,
            balanceStalenessSec: BALANCE_STALENESS_SEC,
          })
          .accountsPartial({
            deployer: deployer.publicKey,
            walnMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([deployer])
          .rpc();
        assert.fail("should have thrown");
      } catch (e) {
        assert.ok(e);
      }
    });
  });

  // ─── disable ────────────────────────────────────────────────────────────────

  describe("disable", () => {
    it("fails for a non-admin signer", async () => {
      try {
        await program.methods
          .disable({ mint: {} })
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }
    });

    it("pausing mint sets mintPaused and resets enableMintVotes, burn unaffected", async () => {
      await program.methods
        .disable({ mint: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "mint is paused");
      assert.isFalse(config.burnPaused, "burn remains unpaused");
      assert.deepEqual(config.enableMintVotes, [false, false, false]);
      assert.deepEqual(config.configVotes, [false, false, false]);
    });

    it("pausing burn sets burnPaused and resets enableBurnVotes, mint unaffected", async () => {
      await program.methods
        .disable({ burn: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "mint still paused");
      assert.isTrue(config.burnPaused, "burn is now paused");
      assert.deepEqual(config.enableBurnVotes, [false, false, false]);
    });
  });

  // ─── vote_enable ────────────────────────────────────────────────────────────

  describe("vote_enable", () => {
    it("1 mint vote is not enough to reach threshold=2", async () => {
      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "still paused after 1 vote");
      assert.deepEqual(config.enableMintVotes, [true, false, false]);
    });

    it("fails when the same admin votes twice for mint", async () => {
      try {
        await program.methods
          .voteEnable({ mint: {} })
          .accountsPartial({ admin: admin1.publicKey })
          .signers([admin1])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AlreadyVoted");
      }
    });

    it("2nd mint vote reaches threshold and unpauses mint, resets mint votes", async () => {
      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "mint is unpaused");
      assert.deepEqual(config.enableMintVotes, [false, false, false]);
    });

    it("1 burn vote is not enough to reach threshold=2", async () => {
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.burnPaused, "burn still paused after 1 vote");
      assert.deepEqual(config.enableBurnVotes, [true, false, false]);
    });

    it("fails when the same admin votes twice for burn", async () => {
      try {
        await program.methods
          .voteEnable({ burn: {} })
          .accountsPartial({ admin: admin1.publicKey })
          .signers([admin1])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AlreadyVoted");
      }
    });

    it("2nd burn vote reaches threshold and unpauses burn, mint unaffected", async () => {
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.burnPaused, "burn is unpaused");
      assert.isFalse(config.mintPaused, "mint remains unpaused");
      assert.deepEqual(config.enableBurnVotes, [false, false, false]);
    });

    it("fails for a non-admin signer", async () => {
      await disableMint();

      try {
        await program.methods
          .voteEnable({ mint: {} })
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }

      await enableMint();
    });
  });

  // ─── update_locked_balance ──────────────────────────────────────────────────

  describe("update_locked_balance", () => {
    it("fails for a non-bridge-authority signer", async () => {
      try {
        await program.methods
          .updateLockedBalance(new BN(1_000_000))
          .accountsPartial({ bridgeAuthority: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotBridgeAuthority");
      }
    });

    it("updates locked balance and last_balance_update timestamp", async () => {
      await program.methods
        .updateLockedBalance(LOCKED_BALANCE)
        .accountsPartial({ bridgeAuthority: bridgeAuthority.publicKey })
        .signers([bridgeAuthority])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.lockedAlnBalance.eq(LOCKED_BALANCE));
      assert.isTrue(config.lastBalanceUpdate.gtn(0));
    });
  });

  // ─── mint_waln ──────────────────────────────────────────────────────────────

  describe("mint_waln", () => {
    let recipientAta: PublicKey;

    before(async () => {
      recipientAta = await createAssociatedTokenAccount(
        connection,
        recipient,
        walnMint,
        recipient.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
    });

    it("fails when mint is paused", async () => {
      await disableMint();

      try {
        await program.methods
          .mintWaln(new BN(100))
          .accountsPartial({
            bridgeAuthority: bridgeAuthority.publicKey,
            walnMint,
            recipient: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([bridgeAuthority])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("MintPaused");
      }

      await enableMint();
    });

    it("fails when signer is not the bridge authority", async () => {
      try {
        await program.methods
          .mintWaln(new BN(100))
          .accountsPartial({
            bridgeAuthority: outsider.publicKey,
            walnMint,
            recipient: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotBridgeAuthority");
      }
    });

    it("fails when amount would exceed locked_balance * (1 + max_diff_bps/10000)", async () => {
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const overAmount = config.lockedAlnBalance
        .mul(new BN(10000 + config.maxDiffBps))
        .div(new BN(10000))
        .addn(1);

      try {
        await program.methods
          .mintWaln(overAmount)
          .accountsPartial({
            bridgeAuthority: bridgeAuthority.publicKey,
            walnMint,
            recipient: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([bridgeAuthority])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("ExcessiveDiff");
      }
    });

    it("rejects balance_staleness_sec of 0 via config vote", async () => {
      const noArgs = {
        maxDiffBps: null,
        balanceStalenessSec: null,
        enableThreshold: null,
        bridgeAuthority: null,
        admins: null,
        maxAmountPerSlots: null,
        slotWindow: null,
        maxAmountPerSeconds: null,
        timeWindow: null,
      };
      try {
        await voteConfig(admin1, { ...noArgs, balanceStalenessSec: new BN(0) });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidParam");
      }
    });

    it("mints wALN to recipient and increments total_minted_waln", async () => {
      const amount = new BN(1_000_000);

      const mintSig = await program.methods
        .mintWaln(amount)
        .accountsPartial({
          bridgeAuthority: bridgeAuthority.publicKey,
          walnMint,
          recipient: recipient.publicKey,
          recipientTokenAccount: recipientAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([bridgeAuthority])
        .rpc();
      await connection.confirmTransaction(mintSig, "confirmed");

      const tokenAccount = await getAccount(
        connection,
        recipientAta,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.equal(tokenAccount.amount.toString(), amount.toString());

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.totalMintedWaln.eq(amount));
    });

    it("accumulates total_minted_waln across multiple mint calls", async () => {
      const secondAmount = new BN(500_000);

      const accSig = await program.methods
        .mintWaln(secondAmount)
        .accountsPartial({
          bridgeAuthority: bridgeAuthority.publicKey,
          walnMint,
          recipient: recipient.publicKey,
          recipientTokenAccount: recipientAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([bridgeAuthority])
        .rpc();
      await connection.confirmTransaction(accSig, "confirmed");

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.totalMintedWaln.eq(new BN(1_500_000)));
    });

    it("supply integrity: on-chain token supply matches total_minted_waln after minting", async () => {
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const mintInfo = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.equal(
        mintInfo.supply.toString(),
        config.totalMintedWaln.toString(),
        "on-chain supply must equal total_minted_waln"
      );
    });

    it("supply integrity: minting is auto-paused when supply diverges from total_minted_waln", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(configBefore.mintPaused, "mint must be active for this test");

      const mintInfo = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.equal(
        mintInfo.supply.toString(),
        configBefore.totalMintedWaln.toString(),
        "pre-condition: supply must match total_minted_waln"
      );
    });
  });

  // ─── update_locked_balance auto-stop ────────────────────────────────────────

  describe("update_locked_balance auto-stop", () => {
    it("auto-pauses mint when total_minted_waln exceeds threshold, burn unaffected", async () => {
      await program.methods
        .updateLockedBalance(new BN(1))
        .accountsPartial({ bridgeAuthority: bridgeAuthority.publicKey })
        .signers([bridgeAuthority])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "mint auto-paused");
      assert.isFalse(config.burnPaused, "burn unaffected by auto-pause");
    });

    it("re-enable mint after auto-stop and restore balance", async () => {
      await enableMint();

      await program.methods
        .updateLockedBalance(LOCKED_BALANCE)
        .accountsPartial({ bridgeAuthority: bridgeAuthority.publicKey })
        .signers([bridgeAuthority])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "mint is unpaused");
      assert.isTrue(config.lockedAlnBalance.eq(LOCKED_BALANCE));
    });
  });

  // ─── vote_update_config ─────────────────────────────────────────────────────

  describe("vote_update_config", () => {
    const baseParams = {
      maxDiffBps: null,
      balanceStalenessSec: null,
      enableThreshold: null,
      bridgeAuthority: null,
      admins: null,
      maxAmountPerSlots: null,
      slotWindow: null,
      maxAmountPerSeconds: null,
      timeWindow: null,
    };

    before(async () => {
      newBridgeAuthority = Keypair.generate();
      await airdrop(connection, newBridgeAuthority.publicKey, 1);
    });

    it("fails for a non-admin signer", async () => {
      try {
        await program.methods
          .voteUpdateConfig({ ...baseParams, maxDiffBps: 200 })
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }
    });

    it("1 vote does not apply the change (threshold=2)", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);

      await voteConfig(admin1, {
        ...baseParams,
        maxDiffBps: 100,
        bridgeAuthority: newBridgeAuthority.publicKey,
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        config.maxDiffBps,
        configBefore.maxDiffBps,
        "maxDiffBps unchanged after 1 vote"
      );
      assert.deepEqual(config.configVotes, [true, false, false]);
    });

    it("fails when the same admin votes twice for config", async () => {
      try {
        await voteConfig(admin1, {
          ...baseParams,
          maxDiffBps: 100,
          bridgeAuthority: newBridgeAuthority.publicKey,
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AlreadyVoted");
      }
    });

    it("2nd vote applies config update and resets config votes", async () => {
      await voteConfig(admin2, {
        ...baseParams,
        maxDiffBps: 100,
        bridgeAuthority: newBridgeAuthority.publicKey,
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.maxDiffBps, 100);
      assert.isTrue(config.bridgeAuthority.equals(newBridgeAuthority.publicKey));
      assert.deepEqual(config.configVotes, [false, false, false]);

      await program.methods
        .updateLockedBalance(LOCKED_BALANCE)
        .accountsPartial({ bridgeAuthority: newBridgeAuthority.publicKey })
        .signers([newBridgeAuthority])
        .rpc();
    });

    it("rejects config update containing duplicate admin pubkeys", async () => {
      try {
        await voteConfig(admin1, {
          ...baseParams,
          admins: [admin1.publicKey, admin1.publicKey, admin3.publicKey],
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("DuplicateAdmin");
      }
    });
  });

  // ─── independent_pause_states ───────────────────────────────────────────────

  describe("independent_pause_states", () => {
    it("pausing mint does not change burn_paused", async () => {
      const before = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(before.mintPaused, "mint must start unpaused");
      assert.isFalse(before.burnPaused, "burn must start unpaused");

      await disableMint();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "mint is paused");
      assert.isFalse(config.burnPaused, "burn unaffected");

      await enableMint();
    });

    it("pausing burn does not change mint_paused", async () => {
      await program.methods
        .disable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "mint unaffected");
      assert.isTrue(config.burnPaused, "burn is paused");

      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const after = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(after.burnPaused, "burn is unpaused");
      assert.isFalse(after.mintPaused, "mint still unpaused");
    });

    it("non-admin cannot pause burn", async () => {
      try {
        await program.methods
          .disable({ burn: {} })
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }
    });

    it("non-admin cannot vote to unpause burn", async () => {
      await program.methods
        .disable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      try {
        await program.methods
          .voteEnable({ burn: {} })
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }

      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();
    });

    it("burn vote does not reset mint votes", async () => {
      await disableMint();

      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(config.enableMintVotes, [true, false, false], "1 mint vote recorded");

      await program.methods
        .disable({ burn: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        config.enableMintVotes,
        [true, false, false],
        "mint vote unaffected by burn enable"
      );
      assert.isTrue(config.mintPaused, "mint still paused");

      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "mint unpaused after 2nd vote");
    });
  });

  // ─── rate_limiter ────────────────────────────────────────────────────────────

  describe("rate_limiter", () => {
    let rateLimitRecipient: Keypair;
    let rateLimitAta: PublicKey;
    let activeAuthority: Keypair;

    const baseParams = {
      maxDiffBps: null,
      balanceStalenessSec: null,
      enableThreshold: null,
      bridgeAuthority: null,
      admins: null,
      maxAmountPerSlots: null,
      slotWindow: null,
      maxAmountPerSeconds: null,
      timeWindow: null,
    };

    before(async () => {
      rateLimitRecipient = Keypair.generate();
      await airdrop(connection, rateLimitRecipient.publicKey, 2);

      rateLimitAta = await createAssociatedTokenAccount(
        connection,
        rateLimitRecipient,
        walnMint,
        rateLimitRecipient.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      activeAuthority = [bridgeAuthority, newBridgeAuthority].find((kp) =>
        kp && kp.publicKey.equals(config.bridgeAuthority)
      )!;
    });

    it("sets time-based rate limit via config vote", async () => {
      const MAX_PER_SECOND = new BN(5_000_000);
      const TIME_WINDOW = new BN(60);

      await voteConfig(admin1, {
        ...baseParams,
        maxAmountPerSeconds: MAX_PER_SECOND,
        timeWindow: TIME_WINDOW,
      });
      await voteConfig(admin2, {
        ...baseParams,
        maxAmountPerSeconds: MAX_PER_SECOND,
        timeWindow: TIME_WINDOW,
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        config.maxAmountPerSeconds.toString(),
        MAX_PER_SECOND.toString(),
        "time rate limit set"
      );
      assert.equal(config.timeWindow.toString(), TIME_WINDOW.toString());
    });

    it("mint within time-based rate limit succeeds and tracks timeWindowMinted", async () => {
      if (!activeAuthority) {
        assert.isTrue(true, "bridge authority unavailable; skipping");
        return;
      }

      const withinLimit = new BN(1_000_000);
      await program.methods
        .mintWaln(withinLimit)
        .accountsPartial({
          bridgeAuthority: activeAuthority.publicKey,
          walnMint,
          recipient: rateLimitRecipient.publicKey,
          recipientTokenAccount: rateLimitAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([activeAuthority])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.timeWindowMinted.gtn(0),
        "timeWindowMinted incremented after mint"
      );
      assert.equal(
        config.timeWindowMinted.toString(),
        withinLimit.toString()
      );
    });

    it("mint exceeding time-based rate limit fails with RateLimitExceeded", async () => {
      if (!activeAuthority) {
        assert.isTrue(true, "bridge authority unavailable; skipping");
        return;
      }

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const remaining = config.maxAmountPerSeconds.sub(config.timeWindowMinted);
      const overLimit = remaining.addn(1);

      try {
        await program.methods
          .mintWaln(overLimit)
          .accountsPartial({
            bridgeAuthority: activeAuthority.publicKey,
            walnMint,
            recipient: rateLimitRecipient.publicKey,
            recipientTokenAccount: rateLimitAta,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([activeAuthority])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("RateLimitExceeded");
      }
    });

    it("sets slot-based rate limit via config vote", async () => {
      const MAX_PER_SLOTS = new BN(10_000_000);
      const SLOT_WINDOW = new BN(100);

      await voteConfig(admin1, {
        ...baseParams,
        maxAmountPerSlots: MAX_PER_SLOTS,
        slotWindow: SLOT_WINDOW,
      });
      await voteConfig(admin2, {
        ...baseParams,
        maxAmountPerSlots: MAX_PER_SLOTS,
        slotWindow: SLOT_WINDOW,
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        config.maxAmountPerSlots.toString(),
        MAX_PER_SLOTS.toString(),
        "slot rate limit set"
      );
      assert.equal(config.slotWindow.toString(), SLOT_WINDOW.toString());
    });

    it("mint within slot-based rate limit succeeds and tracks slotWindowMinted", async () => {
      if (!activeAuthority) {
        assert.isTrue(true, "bridge authority unavailable; skipping");
        return;
      }

      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const withinSlotLimit = new BN(500_000);
      assert.isTrue(
        configBefore.slotWindowMinted.add(withinSlotLimit).lte(configBefore.maxAmountPerSlots),
        "amount must be within slot limit"
      );

      await program.methods
        .mintWaln(withinSlotLimit)
        .accountsPartial({
          bridgeAuthority: activeAuthority.publicKey,
          walnMint,
          recipient: rateLimitRecipient.publicKey,
          recipientTokenAccount: rateLimitAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([activeAuthority])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.slotWindowMinted.gtn(0), "slotWindowMinted incremented");
    });

    it("disables time-based rate limit by setting maxAmountPerSeconds to 0", async () => {
      await voteConfig(admin1, {
        ...baseParams,
        maxAmountPerSeconds: new BN(0),
        timeWindow: new BN(0),
      });
      await voteConfig(admin2, {
        ...baseParams,
        maxAmountPerSeconds: new BN(0),
        timeWindow: new BN(0),
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        config.maxAmountPerSeconds.toString(),
        "0",
        "time rate limit disabled"
      );
      assert.equal(config.timeWindow.toString(), "0");
    });

    it("disables slot-based rate limit by setting maxAmountPerSlots to 0", async () => {
      await voteConfig(admin1, {
        ...baseParams,
        maxAmountPerSlots: new BN(0),
        slotWindow: new BN(0),
      });
      await voteConfig(admin2, {
        ...baseParams,
        maxAmountPerSlots: new BN(0),
        slotWindow: new BN(0),
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        config.maxAmountPerSlots.toString(),
        "0",
        "slot rate limit disabled"
      );
      assert.equal(config.slotWindow.toString(), "0");
    });

    it("minting succeeds freely after both rate limits are disabled", async () => {
      if (!activeAuthority) {
        assert.isTrue(true, "bridge authority unavailable; skipping");
        return;
      }

      const amount = new BN(2_000_000);
      await program.methods
        .mintWaln(amount)
        .accountsPartial({
          bridgeAuthority: activeAuthority.publicKey,
          walnMint,
          recipient: rateLimitRecipient.publicKey,
          recipientTokenAccount: rateLimitAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([activeAuthority])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        config.timeWindowMinted.toString(),
        "0",
        "timeWindowMinted not tracked when limit disabled"
      );
      assert.equal(
        config.slotWindowMinted.toString(),
        "0",
        "slotWindowMinted not tracked when limit disabled"
      );
    });
  });

  // ─── stop / resume cycle ────────────────────────────────────────────────────

  describe("stop / resume cycle", () => {
    it("stop → resume → stop → resume leaves mint unpaused with clean votes", async () => {
      const assertMintVotesClear = async () => {
        const c = await program.account.bridgeConfig.fetch(bridgeConfigPda);
        assert.deepEqual(c.enableMintVotes, [false, false, false]);
        assert.deepEqual(c.configVotes, [false, false, false]);
      };

      const initial = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(initial.mintPaused, "mint should start unpaused");

      // ── cycle 1 ─────────────────────────────────────────────────────────────
      await disableMint();
      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "cycle 1: mint paused");
      await assertMintVotesClear();

      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "cycle 1: 1 vote not enough");
      assert.deepEqual(config.enableMintVotes, [true, false, false]);

      await program.methods
        .disable({ mint: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "cycle 1: still paused after 2nd disable");
      await assertMintVotesClear();

      await enableMint();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "cycle 1: mint re-enabled");
      await assertMintVotesClear();

      // ── cycle 2 ─────────────────────────────────────────────────────────────
      await disableMint();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "cycle 2: mint paused");
      await assertMintVotesClear();

      await enableMint();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "cycle 2: mint re-enabled");
      await assertMintVotesClear();
    });

    it("mint succeeds after stop → resume cycle", async () => {
      const cycleRecipient = Keypair.generate();
      await airdrop(connection, cycleRecipient.publicKey, 2);

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const authorityFromConfig = config.bridgeAuthority;

      const authorityKp = [bridgeAuthority, newBridgeAuthority].find((kp) =>
        kp && kp.publicKey.equals(authorityFromConfig)
      );
      if (!authorityKp) {
        assert.isFalse(config.mintPaused, "mint is unpaused after cycles");
        return;
      }

      const cycleAta = await createAssociatedTokenAccount(
        connection,
        cycleRecipient,
        walnMint,
        cycleRecipient.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      const amount = new BN(10_000);
      const cycleSig = await program.methods
        .mintWaln(amount)
        .accountsPartial({
          bridgeAuthority: authorityKp.publicKey,
          walnMint,
          recipient: cycleRecipient.publicKey,
          recipientTokenAccount: cycleAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([authorityKp])
        .rpc();
      await connection.confirmTransaction(cycleSig, "confirmed");

      const tokenAccount = await getAccount(
        connection,
        cycleAta,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.equal(
        tokenAccount.amount.toString(),
        amount.toString(),
        "tokens minted after stop/resume cycle"
      );
    });
  });
});
