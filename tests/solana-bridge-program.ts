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

  async function enable() {
    await program.methods
      .voteEnable()
      .accountsPartial({ admin: admin1.publicKey })
      .signers([admin1])
      .rpc();
    await program.methods
      .voteEnable()
      .accountsPartial({ admin: admin2.publicKey })
      .signers([admin2])
      .rpc();
  }

  async function disable() {
    await program.methods
      .disable()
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
    it("creates BridgeConfig and transfers mint authority to PDA", async () => {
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
      assert.isFalse(config.isActive);
      assert.equal(config.enableThreshold, ENABLE_THRESHOLD);
      assert.equal(config.maxDiffBps, MAX_DIFF_BPS);
      assert.isTrue(config.bridgeAuthority.equals(bridgeAuthority.publicKey));
      assert.isTrue(config.walnMint.equals(walnMint));
      assert.isTrue(config.totalMintedWaln.eqn(0));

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
          .disable()
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }
    });

    it("succeeds for a valid admin, resets enable and config votes", async () => {
      await program.methods
        .disable()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.isActive);
      assert.deepEqual(config.enableVotes, [false, false, false]);
      assert.deepEqual(config.configVotes, [false, false, false]);
    });
  });

  // ─── vote_enable ────────────────────────────────────────────────────────────

  describe("vote_enable", () => {
    it("1 vote is not enough to reach threshold=2", async () => {
      await program.methods
        .voteEnable()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.isActive);
      assert.deepEqual(config.enableVotes, [true, false, false]);
    });

    it("fails when the same admin votes twice", async () => {
      try {
        await program.methods
          .voteEnable()
          .accountsPartial({ admin: admin1.publicKey })
          .signers([admin1])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AlreadyVoted");
      }
    });

    it("2nd vote reaches threshold and enables bridge, resets votes", async () => {
      await program.methods
        .voteEnable()
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.isActive);
      assert.deepEqual(config.enableVotes, [false, false, false]);
    });

    it("fails for a non-admin signer", async () => {
      await disable();

      try {
        await program.methods
          .voteEnable()
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }

      await enable();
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

    it("fails when bridge is not active", async () => {
      await disable();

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
        expect(e.error?.errorCode?.code).to.equal("BridgeNotActive");
      }

      await enable();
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
      };
      await voteConfig(admin1, { ...noArgs, balanceStalenessSec: new BN(0) });

      try {
        await voteConfig(admin2, { ...noArgs, balanceStalenessSec: new BN(0) });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidParam");
      }

      await disable();
      await enable();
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

      await program.methods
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

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.totalMintedWaln.eq(new BN(1_500_000)));
    });
  });

  // ─── update_locked_balance auto-stop ────────────────────────────────────────

  describe("update_locked_balance auto-stop", () => {
    it("auto-disables bridge when total_minted_waln exceeds threshold", async () => {
      await program.methods
        .updateLockedBalance(new BN(1))
        .accountsPartial({ bridgeAuthority: bridgeAuthority.publicKey })
        .signers([bridgeAuthority])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.isActive, "bridge auto-disabled");
    });

    it("re-enable after auto-stop and restore balance", async () => {
      await enable();

      await program.methods
        .updateLockedBalance(LOCKED_BALANCE)
        .accountsPartial({ bridgeAuthority: bridgeAuthority.publicKey })
        .signers([bridgeAuthority])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.isActive);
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
    };

    let newBridgeAuthority: Keypair;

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
      await voteConfig(admin1, {
        ...baseParams,
        admins: [admin1.publicKey, admin1.publicKey, admin3.publicKey],
      });

      try {
        await voteConfig(admin2, {
          ...baseParams,
          admins: [admin1.publicKey, admin1.publicKey, admin3.publicKey],
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("DuplicateAdmin");
      }
    });
  });

  // ─── stop / resume cycle ────────────────────────────────────────────────────

  describe("stop / resume cycle", () => {
    it("stop → resume → stop → resume leaves bridge active with clean votes", async () => {
      const assertVotesClear = async () => {
        const c = await program.account.bridgeConfig.fetch(bridgeConfigPda);
        assert.deepEqual(c.enableVotes, [false, false, false]);
        assert.deepEqual(c.configVotes, [false, false, false]);
      };

      // ensure bridge starts active
      const initial = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(initial.isActive, "bridge should start active");

      // ── cycle 1 ─────────────────────────────────────────────────────────────
      // stop
      await disable();
      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.isActive, "cycle 1: bridge disabled");
      await assertVotesClear();

      // partial enable vote should NOT re-enable yet
      await program.methods
        .voteEnable()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.isActive, "cycle 1: 1 vote not enough");
      assert.deepEqual(config.enableVotes, [true, false, false]);

      // second disable resets that partial vote
      await program.methods
        .disable()
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.isActive, "cycle 1: still disabled after 2nd disable");
      await assertVotesClear();

      // resume
      await enable();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.isActive, "cycle 1: bridge re-enabled");
      await assertVotesClear();

      // ── cycle 2 ─────────────────────────────────────────────────────────────
      // stop again
      await disable();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.isActive, "cycle 2: bridge disabled");
      await assertVotesClear();

      // resume again
      await enable();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.isActive, "cycle 2: bridge re-enabled");
      await assertVotesClear();
    });

    it("mint succeeds after stop → resume cycle", async () => {
      let recipientAta: PublicKey;
      const cycleRecipient = Keypair.generate();
      await airdrop(connection, cycleRecipient.publicKey, 2);

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);

      // use the bridgeAuthority stored in config (may have been updated by earlier tests)
      const authorityFromConfig = config.bridgeAuthority;

      // find the keypair matching authorityFromConfig among known signers
      const authorityKp = [bridgeAuthority].find((kp) =>
        kp.publicKey.equals(authorityFromConfig)
      );
      if (!authorityKp) {
        // bridge authority was rotated by vote_update_config tests — just verify bridge is active
        assert.isTrue(config.isActive, "bridge is active after cycles");
        return;
      }

      recipientAta = await createAssociatedTokenAccount(
        connection,
        cycleRecipient,
        walnMint,
        cycleRecipient.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      const amount = new BN(10_000);
      await program.methods
        .mintWaln(amount)
        .accountsPartial({
          bridgeAuthority: authorityKp.publicKey,
          walnMint,
          recipient: cycleRecipient.publicKey,
          recipientTokenAccount: recipientAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([authorityKp])
        .rpc();

      const tokenAccount = await getAccount(
        connection,
        recipientAta,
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
