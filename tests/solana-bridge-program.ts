import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import { SolanaBridgeProgram } from "../target/types/solana_bridge_program";
import {
  Keypair,
  PublicKey,
  LAMPORTS_PER_SOL,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccount,
  getMint,
  getAccount,
  getAssociatedTokenAddressSync,
  ExtensionType,
  getMintLen,
  createInitializeMintInstruction,
  createInitializeTransferHookInstruction,
} from "@solana/spl-token";
import { assert, expect } from "chai";
import {
  deriveCredentialPda,
  deriveSchemaPda,
  deriveEventAuthorityAddress,
  getCreateCredentialInstruction,
  getCreateSchemaInstruction,
  getChangeAuthorizedSignersInstruction,
} from "sas-lib";
import { address } from "@solana/kit";
import { createKeyPairSignerFromPrivateKeyBytes } from "@solana/signers";
import { ed25519 } from "@noble/curves/ed25519";
import * as fs from "fs";
import * as toml from "toml";
import { createHash } from "crypto";

const BRIDGE_CONFIG_SEED = Buffer.from("bridge_config");
const MINT_AUTHORITY_SEED = Buffer.from("mint_authority");
const ORDER_SEED = Buffer.from("order");
const VOUCHER_SEED = Buffer.from("voucher");

const ALIEN_ID_TRANSFER_HOOK_PROGRAM_ID = new PublicKey(
  "BBuax7pfatrjWLx2KLNrKopdQz9eLmtDcC93wughEP7F"
);
const SAS_PROGRAM_ID = new PublicKey(
  "22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG"
);

const anchorToml = toml.parse(
  fs.readFileSync(`${__dirname}/../Anchor.toml`, "utf-8")
);
const cluster = anchorToml.provider.cluster as string;
const programs = anchorToml.programs[cluster];

const CREDENTIAL_SIGNER_PROGRAM_ID = new PublicKey(
  programs.credential_signer as string
);
const SESSION_REGISTRY_PROGRAM_ID = new PublicKey(
  programs.session_registry as string
);

const LOCAL_SIGNER_PUBLIC_KEY =
  "dab0db5df5166f60592dd3ff672773cd949de1b2ed2a643eebd157fbf35cd176";

const SAS_CREDENTIAL_NAME = "bridge_credential";
const SAS_SCHEMA_NAME = "bridge_schema";
const SAS_SCHEMA_LAYOUT = new Uint8Array([12]);
const SAS_SCHEMA_FIELD_NAMES = ["session_address"];

const MIN_BRIDGE_AMOUNT = new BN(1_000);
const PER_TX_CAP = new BN("100000000000000000");
const CONFIRMED_TX_OPTS: anchor.web3.ConfirmOptions = {
  commitment: "confirmed",
  preflightCommitment: "confirmed",
};

async function airdrop(
  connection: anchor.web3.Connection,
  pubkey: PublicKey,
  sol = 10
) {
  const sig = await connection.requestAirdrop(pubkey, sol * LAMPORTS_PER_SOL);
  await connection.confirmTransaction(sig, "confirmed");
}

async function waitForSlots(connection: anchor.web3.Connection, n: number) {
  const start = await connection.getSlot("confirmed");
  while ((await connection.getSlot("confirmed")) < start + n) {
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

describe("solana-bridge-program", () => {
  const provider = anchor.AnchorProvider.env();
  provider.opts.commitment = CONFIRMED_TX_OPTS.commitment;
  provider.opts.preflightCommitment = CONFIRMED_TX_OPTS.preflightCommitment;
  anchor.setProvider(provider);

  const program = anchor.workspace
    .SolanaBridgeProgram as Program<SolanaBridgeProgram>;
  const connection = provider.connection;
  const admin = (provider.wallet as anchor.Wallet).payer;

  const deployer = Keypair.generate();
  const admin1 = Keypair.generate();
  const admin2 = Keypair.generate();
  const admin3 = Keypair.generate();
  const bridgeAuthority = Keypair.generate();
  const recipient = Keypair.generate();
  const outsider = Keypair.generate();
  let newBridgeAuthority: Keypair;
  let voucherCounter = 0;

  function nextVoucherId(): Buffer {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(voucherCounter++));
    return createHash("sha256").update(buf).digest();
  }

  const walnMintKeypair = Keypair.generate();
  let walnMint: PublicKey;
  let bridgeConfigPda: PublicKey;
  let mintAuthorityPda: PublicKey;

  let credentialPda: PublicKey;
  let schemaPda: PublicKey;
  let programStatePda: PublicKey;
  let credentialSignerPda: PublicKey;
  let sessionRegistryPda: PublicKey;
  let oraclePublicKey: PublicKey;
  let credentialAuthority: any;

  const ENABLE_THRESHOLD = 2;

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

    // ------------------------------------------------------------------
    // Credential signer PDAs
    // ------------------------------------------------------------------
    [programStatePda] = PublicKey.findProgramAddressSync(
      [Buffer.from("program_state")],
      CREDENTIAL_SIGNER_PROGRAM_ID
    );
    [credentialSignerPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("credential_signer")],
      CREDENTIAL_SIGNER_PROGRAM_ID
    );
    [sessionRegistryPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("session_registry")],
      SESSION_REGISTRY_PROGRAM_ID
    );
    oraclePublicKey = new PublicKey(
      Buffer.from(LOCAL_SIGNER_PUBLIC_KEY, "hex")
    );

    // ------------------------------------------------------------------
    // SAS setup: derive PDAs via sas-lib, create credential + schema
    // ------------------------------------------------------------------
    credentialAuthority = await createKeyPairSignerFromPrivateKeyBytes(
      admin.secretKey.slice(0, 32)
    );

    const [credentialPdaAddr] = await deriveCredentialPda({
      authority: credentialAuthority.address,
      name: SAS_CREDENTIAL_NAME,
    });
    credentialPda = new PublicKey(credentialPdaAddr);

    const [schemaPdaAddr] = await deriveSchemaPda({
      credential: credentialPdaAddr,
      name: SAS_SCHEMA_NAME,
      version: 1,
    });
    schemaPda = new PublicKey(schemaPdaAddr);

    const createCredIx = getCreateCredentialInstruction({
      payer: credentialAuthority,
      authority: credentialAuthority,
      credential: credentialPdaAddr,
      signers: [credentialAuthority.address],
      name: SAS_CREDENTIAL_NAME,
    });
    await sendAndConfirmTransaction(
      connection,
      new Transaction().add(
        new anchor.web3.TransactionInstruction({
          keys: [
            { pubkey: admin.publicKey, isSigner: true, isWritable: true },
            { pubkey: credentialPda, isSigner: false, isWritable: true },
            { pubkey: admin.publicKey, isSigner: true, isWritable: false },
            {
              pubkey: SystemProgram.programId,
              isSigner: false,
              isWritable: false,
            },
          ],
          programId: SAS_PROGRAM_ID,
          data: Buffer.from(createCredIx.data),
        })
      ),
      [admin],
      CONFIRMED_TX_OPTS
    );

    const createSchemaIx = getCreateSchemaInstruction({
      payer: credentialAuthority,
      authority: credentialAuthority,
      credential: credentialPdaAddr,
      schema: schemaPdaAddr,
      name: SAS_SCHEMA_NAME,
      description: "Schema for verifying bridge user identity",
      layout: SAS_SCHEMA_LAYOUT,
      fieldNames: SAS_SCHEMA_FIELD_NAMES,
    });
    await sendAndConfirmTransaction(
      connection,
      new Transaction().add(
        new anchor.web3.TransactionInstruction({
          keys: [
            { pubkey: admin.publicKey, isSigner: true, isWritable: true },
            { pubkey: admin.publicKey, isSigner: true, isWritable: false },
            { pubkey: credentialPda, isSigner: false, isWritable: false },
            { pubkey: schemaPda, isSigner: false, isWritable: true },
            {
              pubkey: SystemProgram.programId,
              isSigner: false,
              isWritable: false,
            },
          ],
          programId: new PublicKey(createSchemaIx.programAddress),
          data: Buffer.from(createSchemaIx.data),
        })
      ),
      [admin],
      CONFIRMED_TX_OPTS
    );

    // ------------------------------------------------------------------
    // Initialize session_registry
    // ------------------------------------------------------------------
    const sessionRegistryProgram = new anchor.Program(
      require("../idl/session_registry.json"),
      provider
    );
    await sessionRegistryProgram.methods
      .initialize()
      .accountsStrict({
        registry: sessionRegistryPda,
        authority: admin.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc(CONFIRMED_TX_OPTS);

    // ------------------------------------------------------------------
    // Initialize credential_signer program
    // ------------------------------------------------------------------
    const eventAuthorityPda = await deriveEventAuthorityAddress();
    const credentialSignerProgram = new anchor.Program(
      require("../idl/credential_signer.json"),
      provider
    );
    await credentialSignerProgram.methods
      .initialize(
        oraclePublicKey,
        credentialPda,
        schemaPda,
        new PublicKey(eventAuthorityPda),
        SESSION_REGISTRY_PROGRAM_ID
      )
      .accountsStrict({
        programState: programStatePda,
        credentialSigner: credentialSignerPda,
        admin: admin.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc(CONFIRMED_TX_OPTS);

    // ------------------------------------------------------------------
    // Update SAS credential signers to credentialSignerPda
    // ------------------------------------------------------------------
    const changeSignerIx = getChangeAuthorizedSignersInstruction({
      payer: credentialAuthority,
      authority: credentialAuthority,
      credential: credentialPdaAddr,
      signers: [address(credentialSignerPda.toString())],
    });
    await sendAndConfirmTransaction(
      connection,
      new Transaction().add(
        new anchor.web3.TransactionInstruction({
          keys: [
            { pubkey: admin.publicKey, isSigner: true, isWritable: true },
            { pubkey: admin.publicKey, isSigner: true, isWritable: false },
            { pubkey: credentialPda, isSigner: false, isWritable: true },
            {
              pubkey: SystemProgram.programId,
              isSigner: false,
              isWritable: false,
            },
          ],
          programId: new PublicKey(changeSignerIx.programAddress),
          data: Buffer.from(changeSignerIx.data),
        })
      ),
      [admin],
      CONFIRMED_TX_OPTS
    );

    // ------------------------------------------------------------------
    // Add credentialSignerPda as signer in session_registry
    // ------------------------------------------------------------------
    await sessionRegistryProgram.methods
      .addSigner(credentialSignerPda)
      .accountsStrict({
        registry: sessionRegistryPda,
        authority: admin.publicKey,
      })
      .rpc(CONFIRMED_TX_OPTS);

    // ------------------------------------------------------------------
    // Create Token-2022 walnMint with alien_id transfer hook
    // ------------------------------------------------------------------
    const extensions = [ExtensionType.TransferHook];
    const mintLen = getMintLen(extensions);
    const lamports = await connection.getMinimumBalanceForRentExemption(
      mintLen
    );

    await sendAndConfirmTransaction(
      connection,
      new Transaction().add(
        SystemProgram.createAccount({
          fromPubkey: deployer.publicKey,
          newAccountPubkey: walnMintKeypair.publicKey,
          space: mintLen,
          lamports,
          programId: TOKEN_2022_PROGRAM_ID,
        }),
        createInitializeTransferHookInstruction(
          walnMintKeypair.publicKey,
          deployer.publicKey,
          ALIEN_ID_TRANSFER_HOOK_PROGRAM_ID,
          TOKEN_2022_PROGRAM_ID
        ),
        createInitializeMintInstruction(
          walnMintKeypair.publicKey,
          9,
          deployer.publicKey,
          null,
          TOKEN_2022_PROGRAM_ID
        )
      ),
      [deployer, walnMintKeypair],
      CONFIRMED_TX_OPTS
    );
    walnMint = walnMintKeypair.publicKey;

    // ------------------------------------------------------------------
    // Initialize hook config and extra account meta list
    // ------------------------------------------------------------------
    const hookProgram = new anchor.Program(
      require("../idl/alien_id_transfer_hook.json"),
      provider
    );
    const [hookConfigPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("config"), walnMint.toBuffer()],
      ALIEN_ID_TRANSFER_HOOK_PROGRAM_ID
    );
    await (hookProgram.methods as any)
      .initializeConfig(credentialPda, schemaPda, SAS_PROGRAM_ID)
      .accounts({
        authority: deployer.publicKey,
        config: hookConfigPda,
        mint: walnMint,
        systemProgram: SystemProgram.programId,
      })
      .signers([deployer])
      .rpc(CONFIRMED_TX_OPTS);

    const [extraAccountMetaListPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("extra-account-metas"), walnMint.toBuffer()],
      ALIEN_ID_TRANSFER_HOOK_PROGRAM_ID
    );
    await (hookProgram.methods as any)
      .initializeExtraAccountMetaList()
      .accounts({
        payer: deployer.publicKey,
        extraAccountMetaList: extraAccountMetaListPda,
        mint: walnMint,
        config: hookConfigPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([deployer])
      .rpc(CONFIRMED_TX_OPTS);
  });

  async function enableMint() {
    await program.methods
      .voteEnable({ mint: {} })
      .accountsPartial({ admin: admin1.publicKey })
      .signers([admin1])
      .rpc(CONFIRMED_TX_OPTS);
    await program.methods
      .voteEnable({ mint: {} })
      .accountsPartial({ admin: admin2.publicKey })
      .signers([admin2])
      .rpc(CONFIRMED_TX_OPTS);
  }

  async function disableMint() {
    await program.methods
      .disable({ mint: {} })
      .accountsPartial({ admin: admin1.publicKey })
      .signers([admin1])
      .rpc(CONFIRMED_TX_OPTS);
  }

  async function voteConfig(
    signer: Keypair,
    params: Parameters<typeof program.methods.voteUpdateConfig>[0]
  ) {
    return await program.methods
      .voteUpdateConfig(params)
      .accountsPartial({ admin: signer.publicKey })
      .signers([signer])
      .rpc();
  }

  async function executeConfig(
    signer: Keypair,
    params: Parameters<typeof program.methods.voteUpdateConfig>[0]
  ) {
    return await program.methods
      .executeConfig(params)
      .accountsPartial({ admin: signer.publicKey })
      .signers([signer])
      .rpc();
  }

  async function cancelConfig(signer: Keypair) {
    return await program.methods
      .cancelConfig()
      .accountsPartial({ admin: signer.publicKey })
      .signers([signer])
      .rpc();
  }

  async function executeWhenReady(
    signer: Keypair,
    params: Parameters<typeof program.methods.voteUpdateConfig>[0]
  ) {
    for (let i = 0; i < 60; i++) {
      try {
        return await executeConfig(signer, params);
      } catch (e: any) {
        if ((e.message || JSON.stringify(e)).includes("TimelockNotElapsed")) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        throw e;
      }
    }
    throw new Error("config timelock never elapsed");
  }

  async function governConfig(
    params: Parameters<typeof program.methods.voteUpdateConfig>[0]
  ) {
    await voteConfig(admin1, params);
    await voteConfig(admin2, params);
    const cfg = await program.account.bridgeConfig.fetch(bridgeConfigPda);
    if (cfg.pendingConfigEta.isZero()) return;
    await executeWhenReady(admin1, params);
  }

  function buildVoucherMessage(
    amount: BN,
    recipientPubkey: PublicKey,
    voucherId: Buffer
  ): Buffer {
    const amountBuf = Buffer.alloc(8);
    amountBuf.writeBigUInt64BE(BigInt(amount.toString()));
    const payload = Buffer.concat([
      amountBuf,
      recipientPubkey.toBuffer(),
      voucherId,
    ]);
    return createHash("sha256").update(payload).digest();
  }

  function findVoucherRecordPda(voucherId: Buffer): PublicKey {
    const [pda] = PublicKey.findProgramAddressSync(
      [VOUCHER_SEED, voucherId],
      program.programId
    );
    return pda;
  }

  async function mintViaRedeemVoucher(
    payer: Keypair,
    recipientPubkey: PublicKey,
    recipientAta: PublicKey,
    amount: BN,
    opts?: {
      voucherIdOverride?: Buffer;
      authorityPrivKeyOverride?: Uint8Array;
      authorityPubkeyOverride?: PublicKey;
    }
  ): Promise<string> {
    const voucherId = opts?.voucherIdOverride ?? nextVoucherId();
    let privKey: Uint8Array;
    let pubkey: PublicKey;
    if (opts?.authorityPrivKeyOverride && opts?.authorityPubkeyOverride) {
      privKey = opts.authorityPrivKeyOverride;
      pubkey = opts.authorityPubkeyOverride;
    } else {
      const activeAuthority = await getActiveAuthority();
      privKey = activeAuthority.secretKey.slice(0, 32);
      pubkey = activeAuthority.publicKey;
    }
    const message = buildVoucherMessage(amount, recipientPubkey, voucherId);
    const sig = ed25519.sign(message, privKey);

    const ed25519Ix = anchor.web3.Ed25519Program.createInstructionWithPublicKey(
      {
        publicKey: pubkey.toBuffer(),
        message,
        signature: Buffer.from(sig),
      }
    );

    const voucherRecordPda = findVoucherRecordPda(voucherId);

    const redeemIx = await program.methods
      .redeemVoucher([...voucherId], amount, recipientPubkey)
      .accountsPartial({
        payer: payer.publicKey,
        walnMint,
        recipientWallet: recipientPubkey,
        recipientTokenAccount: recipientAta,
        voucherRecord: voucherRecordPda,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        instructionsSysvar: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .instruction();

    const tx = new Transaction().add(ed25519Ix, redeemIx);
    tx.feePayer = payer.publicKey;
    const { blockhash } = await connection.getLatestBlockhash();
    tx.recentBlockhash = blockhash;

    return sendAndConfirmTransaction(connection, tx, [payer], {
      ...CONFIRMED_TX_OPTS,
      skipPreflight: false,
    });
  }

  describe("initialize", () => {
    it("creates BridgeConfig with both pause flags false and the mint rate limiter set", async () => {
      const txSig = await program.methods
        .initialize({
          admins: [admin1.publicKey, admin2.publicKey, admin3.publicKey],
          enableThreshold: ENABLE_THRESHOLD,
          bridgeAuthority: bridgeAuthority.publicKey,
          minBridgeAmount: MIN_BRIDGE_AMOUNT,
          mintRateLimit: PER_TX_CAP,
          mintRatePeriodSlots: new BN(216_000),
          perTxCapMint: PER_TX_CAP,
          perTxCapBurn: PER_TX_CAP,
          configTimelockSecs: 0,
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
      assert.isTrue(config.bridgeAuthority.equals(bridgeAuthority.publicKey));
      assert.isTrue(config.walnMint.equals(walnMint));
      assert.isTrue(config.totalMintedWaln.eqn(0));
      assert.equal(config.mintRate.limit.toString(), PER_TX_CAP.toString());
      assert.equal(config.mintRate.periodSlots.toString(), "216000");
      assert.equal(config.mintRate.remaining.toString(), PER_TX_CAP.toString());
      assert.equal(config.perTxCapMint.toString(), PER_TX_CAP.toString());
      assert.equal(config.perTxCapBurn.toString(), PER_TX_CAP.toString());
      assert.equal(config.configTimelockSecs, 0);
      assert.equal(config.pendingConfigEta.toString(), "0");
      assert.isTrue(
        config.minBridgeAmount.eq(MIN_BRIDGE_AMOUNT),
        "min_bridge_amount initialized correctly"
      );
      assert.equal(
        config.nextOrderId.toString(),
        "0",
        "next_order_id starts at 0"
      );
      assert.equal(
        config.totalBurned.toString(),
        "0",
        "total_burned starts at 0"
      );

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
            minBridgeAmount: MIN_BRIDGE_AMOUNT,
            mintRateLimit: PER_TX_CAP,
            mintRatePeriodSlots: new BN(216_000),
            perTxCapMint: PER_TX_CAP,
            perTxCapBurn: PER_TX_CAP,
            configTimelockSecs: 0,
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

  describe("disable", () => {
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

    it("NotPaused — vote to enable mint when already enabled", async () => {
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "pre-condition: mint must be unpaused");

      try {
        await program.methods
          .voteEnable({ mint: {} })
          .accountsPartial({ admin: admin1.publicKey })
          .signers([admin1])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotPaused");
      }
    });
  });

  describe("redeem_voucher", () => {
    let recipientAta: PublicKey;

    before(async () => {
      recipientAta = getAssociatedTokenAddressSync(
        walnMint,
        recipient.publicKey,
        false,
        TOKEN_2022_PROGRAM_ID
      );
    });

    it("fails when mint is paused", async () => {
      await disableMint();

      const voucherId = nextVoucherId();
      const amount = new BN(100);
      const message = buildVoucherMessage(
        amount,
        recipient.publicKey,
        voucherId
      );
      const sig = ed25519.sign(message, bridgeAuthority.secretKey.slice(0, 32));
      const ed25519Ix =
        anchor.web3.Ed25519Program.createInstructionWithPublicKey({
          publicKey: bridgeAuthority.publicKey.toBuffer(),
          message,
          signature: Buffer.from(sig),
        });
      const voucherRecordPda = findVoucherRecordPda(voucherId);

      try {
        const redeemIx = await program.methods
          .redeemVoucher([...voucherId], amount, recipient.publicKey)
          .accountsPartial({
            payer: recipient.publicKey,
            walnMint,
            recipientWallet: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            voucherRecord: voucherRecordPda,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            instructionsSysvar: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
          })
          .instruction();

        const tx = new Transaction().add(ed25519Ix, redeemIx);
        tx.feePayer = recipient.publicKey;
        const { blockhash } = await connection.getLatestBlockhash();
        tx.recentBlockhash = blockhash;
        await sendAndConfirmTransaction(connection, tx, [recipient], {
          ...CONFIRMED_TX_OPTS,
          skipPreflight: false,
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        const errText = (e.message || "") + " " + (e.logs || []).join(" ");
        expect(errText).to.match(/MintPaused|0x177b/);
      } finally {
        await enableMint();
      }
    });

    it("InvalidAmount — amount=0 is rejected", async () => {
      const voucherId = nextVoucherId();
      const amount = new BN(0);
      const message = buildVoucherMessage(
        amount,
        recipient.publicKey,
        voucherId
      );
      const sig = ed25519.sign(message, bridgeAuthority.secretKey.slice(0, 32));
      const ed25519Ix =
        anchor.web3.Ed25519Program.createInstructionWithPublicKey({
          publicKey: bridgeAuthority.publicKey.toBuffer(),
          message,
          signature: Buffer.from(sig),
        });
      const voucherRecordPda = findVoucherRecordPda(voucherId);

      try {
        const redeemIx = await program.methods
          .redeemVoucher([...voucherId], amount, recipient.publicKey)
          .accountsPartial({
            payer: recipient.publicKey,
            walnMint,
            recipientWallet: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            voucherRecord: voucherRecordPda,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            instructionsSysvar: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
          })
          .instruction();

        const tx = new Transaction().add(ed25519Ix, redeemIx);
        tx.feePayer = recipient.publicKey;
        const { blockhash } = await connection.getLatestBlockhash();
        tx.recentBlockhash = blockhash;
        await sendAndConfirmTransaction(connection, tx, [recipient], {
          ...CONFIRMED_TX_OPTS,
          skipPreflight: false,
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("InvalidAmount");
      }
    });

    it("wrong authority signature → rejected", async () => {
      const voucherId = nextVoucherId();
      const amount = new BN(100);
      const message = buildVoucherMessage(
        amount,
        recipient.publicKey,
        voucherId
      );
      const wrongKey = Keypair.generate();
      const sig = ed25519.sign(message, wrongKey.secretKey.slice(0, 32));
      const ed25519Ix =
        anchor.web3.Ed25519Program.createInstructionWithPublicKey({
          publicKey: bridgeAuthority.publicKey.toBuffer(),
          message,
          signature: Buffer.from(sig),
        });
      const voucherRecordPda = findVoucherRecordPda(voucherId);

      try {
        const redeemIx = await program.methods
          .redeemVoucher([...voucherId], amount, recipient.publicKey)
          .accountsPartial({
            payer: recipient.publicKey,
            walnMint,
            recipientWallet: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            voucherRecord: voucherRecordPda,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            instructionsSysvar: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
          })
          .instruction();

        const tx = new Transaction().add(ed25519Ix, redeemIx);
        tx.feePayer = recipient.publicKey;
        const { blockhash } = await connection.getLatestBlockhash();
        tx.recentBlockhash = blockhash;
        await sendAndConfirmTransaction(connection, tx, [recipient], {
          ...CONFIRMED_TX_OPTS,
          skipPreflight: false,
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        assert.ok(e, "expected error for wrong signature");
      }
    });

    it("redeems voucher and increments total_minted_waln", async () => {
      const amount = new BN(1_000_000);
      const txSig = await mintViaRedeemVoucher(
        recipient,
        recipient.publicKey,
        recipientAta,
        amount
      );
      await connection.confirmTransaction(txSig, "confirmed");

      const tokenAccount = await getAccount(
        connection,
        recipientAta,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.isTrue(
        BigInt(tokenAccount.amount.toString()) >= BigInt(amount.toString())
      );

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.totalMintedWaln.gte(amount));
    });

    it("accumulates total_minted_waln across multiple redemptions", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      const secondAmount = new BN(500_000);

      const accSig = await mintViaRedeemVoucher(
        recipient,
        recipient.publicKey,
        recipientAta,
        secondAmount
      );
      await connection.confirmTransaction(accSig, "confirmed");

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.totalMintedWaln.gt(configBefore.totalMintedWaln));
    });

    it("reused voucher_id is rejected (double-spend protection)", async () => {
      const amount = new BN(100);
      const voucherId = nextVoucherId();

      await mintViaRedeemVoucher(
        recipient,
        recipient.publicKey,
        recipientAta,
        amount,
        {
          voucherIdOverride: voucherId,
        }
      );

      try {
        await mintViaRedeemVoucher(
          recipient,
          recipient.publicKey,
          recipientAta,
          amount,
          {
            voucherIdOverride: voucherId,
          }
        );
        assert.fail("should have thrown on double-spend");
      } catch (e: any) {
        assert.ok(e, "double-spend correctly rejected");
      }
    });

    it("voucher_record PDA exists after redemption (marker account)", async () => {
      const amount = new BN(777_000);
      const voucherId = nextVoucherId();
      const voucherRecordPda = findVoucherRecordPda(voucherId);

      await mintViaRedeemVoucher(
        recipient,
        recipient.publicKey,
        recipientAta,
        amount,
        {
          voucherIdOverride: voucherId,
        }
      );

      const accountInfo = await connection.getAccountInfo(voucherRecordPda);
      assert.isNotNull(
        accountInfo,
        "voucher_record PDA must exist after redemption"
      );
      assert.equal(
        accountInfo!.data.length,
        8,
        "marker account has only discriminator (8 bytes)"
      );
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
        config.totalMintedWaln.sub(config.totalBurned).toString(),
        "on-chain supply must equal total_minted_waln minus total_burned"
      );
    });
  });

  describe("vote_update_config", () => {
    const baseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      mintRateLimit: null,
      mintRatePeriodSlots: null,
      perTxCapMint: null,
      perTxCapBurn: null,
      minBridgeAmount: null,
      replaceAdmin: null,
      supplyCheckEnabled: null,
      configTimelockSecs: null,
    };

    before(async () => {
      newBridgeAuthority = Keypair.generate();
      await airdrop(connection, newBridgeAuthority.publicKey, 1);
    });

    it("fails for a non-admin signer", async () => {
      try {
        await program.methods
          .voteUpdateConfig({
            ...baseParams,
            bridgeAuthority: newBridgeAuthority.publicKey,
          })
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }
    });

    it("1 vote does not apply the change (threshold=2)", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );

      await voteConfig(admin1, {
        ...baseParams,
        bridgeAuthority: newBridgeAuthority.publicKey,
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.bridgeAuthority.equals(configBefore.bridgeAuthority),
        "bridgeAuthority unchanged after 1 vote"
      );
      assert.deepEqual(config.configVotes, [true, false, false]);
    });

    it("fails when the same admin votes twice for config", async () => {
      try {
        await voteConfig(admin1, {
          ...baseParams,
          bridgeAuthority: newBridgeAuthority.publicKey,
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AlreadyVoted");
      }
    });

    it("2nd vote queues the rotation; execute applies it and emits BridgeAuthorityRotated", async () => {
      const rotateParams = {
        ...baseParams,
        bridgeAuthority: newBridgeAuthority.publicKey,
      };
      await voteConfig(admin2, rotateParams);

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.bridgeAuthority.equals(bridgeAuthority.publicKey),
        "rotation not applied yet (queued behind timelock)"
      );
      assert.isFalse(config.pendingConfigEta.isZero(), "rotation queued with eta");
      assert.deepEqual(config.configVotes, [false, false, false]);

      const execSig = await executeConfig(admin1, rotateParams);

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.bridgeAuthority.equals(newBridgeAuthority.publicKey));
      assert.isTrue(config.pendingConfigEta.isZero());

      let txInfo = null;
      for (let i = 0; i < 5 && !txInfo; i++) {
        txInfo = await connection.getTransaction(execSig, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        });
        if (!txInfo) await new Promise((r) => setTimeout(r, 500));
      }
      const parser = new anchor.EventParser(program.programId, program.coder);
      const events = [...parser.parseLogs(txInfo.meta.logMessages)];
      const rotated = events.find(
        (e) => e.name.toLowerCase() === "bridgeauthorityrotated"
      );
      assert.isOk(rotated, "BridgeAuthorityRotated emitted on execute");
      assert.isTrue(
        rotated.data.newAuthority.equals(newBridgeAuthority.publicKey)
      );
      assert.isTrue(
        rotated.data.oldAuthority.equals(bridgeAuthority.publicKey)
      );
    });

    it("rejects replace_admin with duplicate admin pubkey", async () => {
      await voteConfig(admin1, {
        ...baseParams,
        replaceAdmin: { index: 2, newPubkey: admin1.publicKey },
      });

      try {
        await voteConfig(admin2, {
          ...baseParams,
          replaceAdmin: { index: 2, newPubkey: admin1.publicKey },
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("DuplicateAdmin");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        config.configVotes,
        [false, false, false],
        "votes cleared after cleanup"
      );
    });

    it("ConfigParamsMismatch — admin2 sends different params than admin1", async () => {
      await voteConfig(admin1, { ...baseParams, minBridgeAmount: new BN(150) });

      try {
        await voteConfig(admin2, {
          ...baseParams,
          minBridgeAmount: new BN(200),
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("ConfigParamsMismatch");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        config.configVotes,
        [false, false, false],
        "votes cleared after cleanup"
      );
    });

    it("AdminIsBridgeAuthority — replace_admin with bridge_authority as new pubkey", async () => {
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const currentAuthority = config.bridgeAuthority;

      await voteConfig(admin1, {
        ...baseParams,
        replaceAdmin: { index: 2, newPubkey: currentAuthority },
      });

      try {
        await voteConfig(admin2, {
          ...baseParams,
          replaceAdmin: { index: 2, newPubkey: currentAuthority },
        });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AdminIsBridgeAuthority");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const configAfter = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      assert.deepEqual(
        configAfter.configVotes,
        [false, false, false],
        "votes cleared after cleanup"
      );
    });

    it("InvalidRateLimitConfig — mint_rate_limit > 0 with period_slots = 0", async () => {
      const params = {
        ...baseParams,
        mintRateLimit: new BN(1_000_000),
        mintRatePeriodSlots: new BN(0),
      };

      await voteConfig(admin1, params);

      try {
        await voteConfig(admin2, params);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidRateLimitConfig");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        config.configVotes,
        [false, false, false],
        "votes cleared after cleanup"
      );
    });
  });

  describe("revoke_config_vote", () => {
    const baseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      mintRateLimit: null,
      mintRatePeriodSlots: null,
      perTxCapMint: null,
      perTxCapBurn: null,
      minBridgeAmount: null,
      replaceAdmin: null,
      supplyCheckEnabled: null,
      configTimelockSecs: null,
    };

    it("NotAdmin — non-admin cannot revoke a config vote", async () => {
      try {
        await program.methods
          .revokeConfigVote()
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }
    });

    it("NotVoted — admin revokes without having voted", async () => {
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        config.configVotes,
        [false, false, false],
        "pre-condition: no pending votes"
      );

      try {
        await program.methods
          .revokeConfigVote()
          .accountsPartial({ admin: admin1.publicKey })
          .signers([admin1])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotVoted");
      }
    });

    it("happy path — admin revokes and vote count decreases", async () => {
      await voteConfig(admin1, { ...baseParams, minBridgeAmount: new BN(200) });

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        config.configVotes,
        [true, false, false],
        "vote recorded before revoke"
      );

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        config.configVotes,
        [false, false, false],
        "vote cleared after revoke"
      );
    });

    it("clears pending_config_hash when last vote is revoked", async () => {
      await voteConfig(admin1, { ...baseParams, minBridgeAmount: new BN(300) });

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const zeroHash = new Array(32).fill(0);
      assert.notDeepEqual(
        Array.from(config.pendingConfigHash),
        zeroHash,
        "pending_config_hash must be set after a vote"
      );

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        Array.from(config.pendingConfigHash),
        zeroHash,
        "pending_config_hash cleared when last vote is revoked"
      );
    });
  });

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
  });

  describe("rate_limiter", () => {
    let rateLimitRecipient: Keypair;
    let rateLimitAta: PublicKey;

    const baseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      mintRateLimit: null,
      mintRatePeriodSlots: null,
      perTxCapMint: null,
      perTxCapBurn: null,
      minBridgeAmount: null,
      replaceAdmin: null,
      supplyCheckEnabled: null,
      configTimelockSecs: null,
    };

    before(async () => {
      rateLimitRecipient = Keypair.generate();
      await airdrop(connection, rateLimitRecipient.publicKey, 5);

      rateLimitAta = await createAssociatedTokenAccount(
        connection,
        rateLimitRecipient,
        walnMint,
        rateLimitRecipient.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
    });

    it("enforces the per-tx mint cap and rejects amounts above it", async () => {
      const cap = new BN(1_000_000);
      await voteConfig(admin1, { ...baseParams, perTxCapMint: cap });
      await voteConfig(admin2, { ...baseParams, perTxCapMint: cap });

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.perTxCapMint.toString(), cap.toString());

      await mintViaRedeemVoucher(
        rateLimitRecipient,
        rateLimitRecipient.publicKey,
        rateLimitAta,
        cap
      );

      try {
        await mintViaRedeemVoucher(
          rateLimitRecipient,
          rateLimitRecipient.publicKey,
          rateLimitAta,
          cap.addn(1)
        );
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("PerTxCapExceeded");
      }

      await governConfig({ ...baseParams, perTxCapMint: PER_TX_CAP });
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.perTxCapMint.toString(), PER_TX_CAP.toString());
    });

    it("rejects a governance vote that sets the per-tx mint cap to 0", async () => {
      const params = { ...baseParams, perTxCapMint: new BN(0) };
      await voteConfig(admin1, params);

      try {
        await voteConfig(admin2, params);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidParam");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
    });

    it("token bucket: burst up to the limit succeeds, the next mint is rejected", async () => {
      const LIMIT = new BN(3_000_000);
      const PERIOD = new BN(1_000_000);

      await voteConfig(admin1, {
        ...baseParams,
        mintRateLimit: LIMIT,
        mintRatePeriodSlots: PERIOD,
      });
      await voteConfig(admin2, {
        ...baseParams,
        mintRateLimit: LIMIT,
        mintRatePeriodSlots: PERIOD,
      });

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.mintRate.limit.toString(), LIMIT.toString());
      assert.equal(config.mintRate.remaining.toString(), LIMIT.toString());

      await mintViaRedeemVoucher(
        rateLimitRecipient,
        rateLimitRecipient.publicKey,
        rateLimitAta,
        LIMIT
      );

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        config.mintRate.remaining.toString(),
        "0",
        "bucket drained to zero after a full-limit mint"
      );

      try {
        await mintViaRedeemVoucher(
          rateLimitRecipient,
          rateLimitRecipient.publicKey,
          rateLimitAta,
          LIMIT
        );
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("RateLimitExceeded");
      }
    });

    it("token bucket: refills after the period elapses", async () => {
      const LIMIT = new BN(3_000_000);
      const PERIOD = new BN(20);

      await governConfig({
        ...baseParams,
        mintRateLimit: LIMIT,
        mintRatePeriodSlots: PERIOD,
      });

      await mintViaRedeemVoucher(
        rateLimitRecipient,
        rateLimitRecipient.publicKey,
        rateLimitAta,
        LIMIT
      );

      await waitForSlots(connection, PERIOD.toNumber() + 5);

      await mintViaRedeemVoucher(
        rateLimitRecipient,
        rateLimitRecipient.publicKey,
        rateLimitAta,
        LIMIT
      );
    });

    it("rejects a governance vote that sets the mint rate limit to 0 (InvalidRateLimitConfig)", async () => {
      const zeroParams = {
        ...baseParams,
        mintRateLimit: new BN(0),
        mintRatePeriodSlots: new BN(20),
      };
      await voteConfig(admin1, zeroParams);

      try {
        await voteConfig(admin2, zeroParams);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidRateLimitConfig");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      await governConfig({
        ...baseParams,
        mintRateLimit: PER_TX_CAP,
        mintRatePeriodSlots: new BN(216_000),
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.mintRate.limit.toString(), PER_TX_CAP.toString());
    });

    it("migrate_v2 on an already-current account fails with AlreadyMigrated", async () => {
      try {
        await program.methods
          .migrateV2()
          .accountsPartial({
            deployer: deployer.publicKey,
            bridgeConfig: bridgeConfigPda,
          })
          .signers([deployer])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AlreadyMigrated");
      }
    });
  });

  describe("stop / resume cycle", () => {
    it("stop → resume → stop → resume leaves mint unpaused with clean votes", async () => {
      const assertMintVotesClear = async () => {
        const c = await program.account.bridgeConfig.fetch(bridgeConfigPda);
        assert.deepEqual(c.enableMintVotes, [false, false, false]);
        assert.deepEqual(c.configVotes, [false, false, false]);
      };

      const initial = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(initial.mintPaused, "mint should start unpaused");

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

      try {
        await program.methods
          .disable({ mint: {} })
          .accountsPartial({ admin: admin2.publicKey })
          .signers([admin2])
          .rpc();
        assert.fail("should have thrown AlreadyPaused");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AlreadyPaused");
      }
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.mintPaused,
        "cycle 1: still paused after rejected 2nd disable"
      );
      assert.deepEqual(
        config.enableMintVotes,
        [true, false, false],
        "vote unchanged after rejected disable"
      );

      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "cycle 1: mint re-enabled");
      await assertMintVotesClear();

      await disableMint();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "cycle 2: mint paused");
      await assertMintVotesClear();

      await enableMint();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "cycle 2: mint re-enabled");
      await assertMintVotesClear();
    });

    it("mints correctly after stop → resume cycle", async () => {
      const cycleRecipient = Keypair.generate();
      await airdrop(connection, cycleRecipient.publicKey, 5);

      const cycleAta = await createAssociatedTokenAccount(
        connection,
        cycleRecipient,
        walnMint,
        cycleRecipient.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      const amount = new BN(10_000);
      const cycleSig = await mintViaRedeemVoucher(
        cycleRecipient,
        cycleRecipient.publicKey,
        cycleAta,
        amount
      );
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

  function orderIdToBytes(orderId: BN): Buffer {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(orderId.toString()));
    return buf;
  }

  function findOrderPda(orderId: BN): PublicKey {
    const [pda] = PublicKey.findProgramAddressSync(
      [ORDER_SEED, orderIdToBytes(orderId)],
      program.programId
    );
    return pda;
  }

  async function getActiveAuthority(): Promise<Keypair> {
    const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
    return [bridgeAuthority, newBridgeAuthority].find(
      (kp) => kp && kp.publicKey.equals(config.bridgeAuthority)
    )!;
  }

  describe("bridge", () => {
    let bridgeUser: Keypair;
    let bridgeUserAta: PublicKey;
    let alienAddress: number[];

    const MINT_TO_USER = new BN(10_000_000);
    const BRIDGE_AMOUNT = new BN(500_000);

    before(async () => {
      bridgeUser = Keypair.generate();
      await airdrop(connection, bridgeUser.publicKey, 10);

      bridgeUserAta = await createAssociatedTokenAccount(
        connection,
        bridgeUser,
        walnMint,
        bridgeUser.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      await mintViaRedeemVoucher(
        bridgeUser,
        bridgeUser.publicKey,
        bridgeUserAta,
        MINT_TO_USER
      );

      alienAddress = Array.from(Buffer.alloc(16).fill(0xab));
    });

    it("fails when burn is paused", async () => {
      await program.methods
        .disable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      try {
        await program.methods
          .bridge(BRIDGE_AMOUNT, alienAddress)
          .accountsPartial({
            user: bridgeUser.publicKey,
            walnMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([bridgeUser])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("BurnPaused");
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

    it("fails with amount = 0 (InvalidAmount) when user has zero balance", async () => {
      const zeroBalUser = Keypair.generate();
      await airdrop(connection, zeroBalUser.publicKey, 1);
      const zeroBalAta = await createAssociatedTokenAccount(
        connection,
        zeroBalUser,
        walnMint,
        zeroBalUser.publicKey,
        CONFIRMED_TX_OPTS,
        TOKEN_2022_PROGRAM_ID
      );
      await getAccount(
        connection,
        zeroBalAta,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const orderPda = findOrderPda(config.nextOrderId);

      try {
        await program.methods
          .bridge(new BN(0), alienAddress)
          .accountsStrict({
            user: zeroBalUser.publicKey,
            bridgeConfig: bridgeConfigPda,
            walnMint,
            userTokenAccount: zeroBalAta,
            order: orderPda,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([zeroBalUser])
          .rpc(CONFIRMED_TX_OPTS);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidAmount");
      }
    });

    it("fails when amount is below minBridgeAmount", async () => {
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const tooSmall = config.minBridgeAmount.subn(1);
      if (tooSmall.lten(0)) {
        assert.isTrue(true, "minBridgeAmount is already 1; skip sub-1 test");
        return;
      }
      try {
        await program.methods
          .bridge(tooSmall, alienAddress)
          .accountsPartial({
            user: bridgeUser.publicKey,
            walnMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([bridgeUser])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AmountBelowMinimum");
      }
    });

    it("fails with all-zero alien_address (InvalidPubkey)", async () => {
      try {
        await program.methods
          .bridge(BRIDGE_AMOUNT, Array.from(Buffer.alloc(16, 0)))
          .accountsPartial({
            user: bridgeUser.publicKey,
            walnMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([bridgeUser])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidPubkey");
      }
    });

    it("amount = 0 bridges all available tokens of the account", async () => {
      const userBalBefore = (
        await getAccount(
          connection,
          bridgeUserAta,
          "confirmed",
          TOKEN_2022_PROGRAM_ID
        )
      ).amount;
      assert.isTrue(BigInt(userBalBefore) > 0n, "bridgeUser must have tokens");

      const configBefore = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      const currentOrderId = configBefore.nextOrderId;
      const orderPda = findOrderPda(currentOrderId);
      const mintInfoBefore = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );

      const sig = await program.methods
        .bridge(new BN(0), alienAddress)
        .accountsPartial({
          user: bridgeUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig, "confirmed");

      const userBalAfter = (
        await getAccount(
          connection,
          bridgeUserAta,
          "confirmed",
          TOKEN_2022_PROGRAM_ID
        )
      ).amount;
      assert.equal(userBalAfter.toString(), "0", "entire balance burned");

      const order = await program.account.bridgeOrder.fetch(orderPda);
      assert.equal(
        order.amount.toString(),
        userBalBefore.toString(),
        "order.amount equals full balance"
      );

      const mintInfoAfter = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.equal(
        (mintInfoBefore.supply - mintInfoAfter.supply).toString(),
        userBalBefore.toString(),
        "on-chain supply decreased by full balance"
      );

      const configAfter = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      assert.equal(
        configAfter.totalBurned.toString(),
        configBefore.totalBurned
          .add(new BN(userBalBefore.toString()))
          .toString(),
        "total_burned incremented by full balance"
      );

      await mintViaRedeemVoucher(
        bridgeUser,
        bridgeUser.publicKey,
        bridgeUserAta,
        MINT_TO_USER
      );
    });

    it("atomically burns tokens, creates BridgeOrder PDA, increments total_burned and reduces on-chain supply", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      const currentOrderId = configBefore.nextOrderId;
      const orderPda = findOrderPda(currentOrderId);

      const userBalBefore = (
        await getAccount(
          connection,
          bridgeUserAta,
          "confirmed",
          TOKEN_2022_PROGRAM_ID
        )
      ).amount;
      const mintInfoBefore = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );

      const sig = await program.methods
        .bridge(BRIDGE_AMOUNT, alienAddress)
        .accountsPartial({
          user: bridgeUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig, "confirmed");

      const configAfter = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );

      assert.equal(
        configAfter.nextOrderId.toString(),
        currentOrderId.addn(1).toString(),
        "next_order_id incremented by 1"
      );

      const order = await program.account.bridgeOrder.fetch(orderPda);
      assert.equal(
        order.id.toString(),
        currentOrderId.toString(),
        "order.id correct"
      );
      assert.isTrue(
        order.sender.equals(bridgeUser.publicKey),
        "order.sender correct"
      );
      assert.equal(
        order.amount.toString(),
        BRIDGE_AMOUNT.toString(),
        "order.amount correct"
      );
      assert.deepEqual(
        Array.from(order.alienAddress),
        alienAddress,
        "order.alienAddress correct"
      );

      const userBalAfter = (
        await getAccount(
          connection,
          bridgeUserAta,
          "confirmed",
          TOKEN_2022_PROGRAM_ID
        )
      ).amount;
      assert.equal(
        (userBalBefore - userBalAfter).toString(),
        BRIDGE_AMOUNT.toString(),
        "user wALN balance decreased by BRIDGE_AMOUNT (tokens burned)"
      );

      const mintInfoAfter = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.equal(
        (mintInfoBefore.supply - mintInfoAfter.supply).toString(),
        BRIDGE_AMOUNT.toString(),
        "on-chain mint supply decreased by BRIDGE_AMOUNT"
      );

      assert.equal(
        configAfter.totalBurned.toString(),
        configBefore.totalBurned.add(BRIDGE_AMOUNT).toString(),
        "total_burned incremented by BRIDGE_AMOUNT"
      );

      assert.equal(
        mintInfoAfter.supply.toString(),
        configAfter.totalMintedWaln.sub(configAfter.totalBurned).toString(),
        "on-chain supply equals total_minted - total_burned after bridge"
      );
    });

    it("Order PDA persists after bridge (never closed)", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      const currentOrderId = configBefore.nextOrderId;
      const orderPda = findOrderPda(currentOrderId);

      const sig = await program.methods
        .bridge(BRIDGE_AMOUNT, alienAddress)
        .accountsPartial({
          user: bridgeUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig, "confirmed");

      const accountInfo = await connection.getAccountInfo(orderPda);
      assert.isNotNull(
        accountInfo,
        "Order PDA must persist indefinitely after bridge"
      );
    });

    it("multiple bridge calls each create distinct Order PDAs and increment next_order_id", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      const idBefore = configBefore.nextOrderId;

      const sig1 = await program.methods
        .bridge(BRIDGE_AMOUNT, alienAddress)
        .accountsPartial({
          user: bridgeUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig1, "confirmed");

      const sig2 = await program.methods
        .bridge(BRIDGE_AMOUNT, alienAddress)
        .accountsPartial({
          user: bridgeUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig2, "confirmed");

      const configAfter = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      assert.equal(
        configAfter.nextOrderId.toString(),
        idBefore.addn(2).toString(),
        "next_order_id incremented by 2"
      );

      const order1 = await program.account.bridgeOrder.fetch(
        findOrderPda(idBefore)
      );
      const order2 = await program.account.bridgeOrder.fetch(
        findOrderPda(idBefore.addn(1))
      );
      assert.equal(order1.id.toString(), idBefore.toString());
      assert.equal(order2.id.toString(), idBefore.addn(1).toString());
    });
  });

  describe("burn limits", () => {
    let burnUser: Keypair;
    let burnUserAta: PublicKey;
    let alienAddr: number[];

    const MINT_TO_BURN_USER = new BN(50_000_000);

    const baseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      mintRateLimit: null,
      mintRatePeriodSlots: null,
      perTxCapMint: null,
      perTxCapBurn: null,
      minBridgeAmount: null,
      replaceAdmin: null,
      supplyCheckEnabled: null,
      configTimelockSecs: null,
    };

    function burn(amount: BN): Promise<string> {
      return program.methods
        .bridge(amount, alienAddr)
        .accountsPartial({
          user: burnUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([burnUser])
        .rpc();
    }

    before(async () => {
      burnUser = Keypair.generate();
      await airdrop(connection, burnUser.publicKey, 10);
      burnUserAta = await createAssociatedTokenAccount(
        connection,
        burnUser,
        walnMint,
        burnUser.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      await mintViaRedeemVoucher(
        burnUser,
        burnUser.publicKey,
        burnUserAta,
        MINT_TO_BURN_USER
      );
      alienAddr = Array.from(Buffer.alloc(16).fill(0xcd));
    });

    it("enforces the per-tx burn cap and rejects amounts above it", async () => {
      const cap = new BN(1_000_000);
      await voteConfig(admin1, { ...baseParams, perTxCapBurn: cap });
      await voteConfig(admin2, { ...baseParams, perTxCapBurn: cap });

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.perTxCapBurn.toString(), cap.toString());

      await burn(cap);

      try {
        await burn(cap.addn(1));
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("PerTxCapExceeded");
      }

      await governConfig({ ...baseParams, perTxCapBurn: PER_TX_CAP });
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.perTxCapBurn.toString(), PER_TX_CAP.toString());
    });

    it("rejects a governance vote that sets the per-tx burn cap to 0", async () => {
      const params = { ...baseParams, perTxCapBurn: new BN(0) };
      await voteConfig(admin1, params);

      try {
        await voteConfig(admin2, params);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidParam");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
    });

  });

  describe("config timelock", () => {
    const baseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      mintRateLimit: null,
      mintRatePeriodSlots: null,
      perTxCapMint: null,
      perTxCapBurn: null,
      minBridgeAmount: null,
      replaceAdmin: null,
      supplyCheckEnabled: null,
      configTimelockSecs: null,
    };

    it("bootstraps the timelock from 0 to a positive value (instant while 0)", async () => {
      await governConfig({ ...baseParams, configTimelockSecs: 2 });
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.configTimelockSecs, 2);
    });

    it("raising a cap queues; execute is blocked until the timelock elapses", async () => {
      await governConfig({ ...baseParams, perTxCapMint: new BN(1_000_000) });

      const raiseParams = { ...baseParams, perTxCapMint: PER_TX_CAP };
      await voteConfig(admin1, raiseParams);
      await voteConfig(admin2, raiseParams);

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.pendingConfigEta.isZero(), "raise is queued");
      assert.equal(config.perTxCapMint.toString(), "1000000", "not applied yet");

      try {
        await executeConfig(admin1, raiseParams);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("TimelockNotElapsed");
      }

      await executeWhenReady(admin1, raiseParams);

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.perTxCapMint.toString(), PER_TX_CAP.toString());
      assert.isTrue(config.pendingConfigEta.isZero());
    });

    it("cancel vetoes a queued change (any single admin)", async () => {
      await governConfig({ ...baseParams, perTxCapMint: new BN(1_000_000) });

      const raiseParams = { ...baseParams, perTxCapMint: PER_TX_CAP };
      await voteConfig(admin1, raiseParams);
      await voteConfig(admin2, raiseParams);

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.pendingConfigEta.isZero(), "queued");

      await cancelConfig(admin3);

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.pendingConfigEta.isZero(), "veto cleared the queue");
      assert.equal(config.perTxCapMint.toString(), "1000000", "raise not applied");
    });

    it("cannot start a new config vote while one is queued", async () => {
      const raiseParams = { ...baseParams, perTxCapMint: PER_TX_CAP };
      await voteConfig(admin1, raiseParams);
      await voteConfig(admin2, raiseParams);

      try {
        await voteConfig(admin1, { ...baseParams, minBridgeAmount: new BN(2) });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("ConfigAlreadyPending");
      }

      await cancelConfig(admin1);
    });

    it("changing the timelock is itself gated by the current timelock", async () => {
      const params = { ...baseParams, configTimelockSecs: 5 };
      await voteConfig(admin1, params);
      await voteConfig(admin2, params);

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.pendingConfigEta.isZero());
      assert.equal(config.configTimelockSecs, 2, "timelock change not applied yet");

      try {
        await executeConfig(admin1, params);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("TimelockNotElapsed");
      }

      await executeWhenReady(admin1, params);

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.configTimelockSecs, 5);
    });
  });
});
