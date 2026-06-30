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
  bridgePageAccounts,
  findOrderPagePda,
  pageIndexForOrderId,
  offsetForOrderId,
  orderIdFor,
  decodeOrderEntry,
  hasValidPageHeader,
  readPageCount,
  PAGE_DISCRIMINATOR,
  PAGE_LEN,
  PAGE_CAPACITY,
  HEADER_LEN,
  ENTRY_LEN,
  ENTRY_VERSION,
  ENTRY_VERSION_OFF,
  ENTRY_AMOUNT_OFF,
  ENTRY_ALIEN_OFF,
} from "../sdk/orders";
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
const MINT_AUTH_PROPOSAL_SEED = Buffer.from("mint_auth_proposal");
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
  const admin4 = Keypair.generate();
  const admin5 = Keypair.generate();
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

  const ENABLE_THRESHOLD = 3;

  before(async () => {
    await Promise.all([
      airdrop(connection, deployer.publicKey),
      airdrop(connection, admin1.publicKey),
      airdrop(connection, admin2.publicKey),
      airdrop(connection, admin3.publicKey),
      airdrop(connection, admin4.publicKey),
      airdrop(connection, admin5.publicKey),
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
    await program.methods
      .voteEnable({ mint: {} })
      .accountsPartial({ admin: admin3.publicKey })
      .signers([admin3])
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
    await voteConfig(admin3, params);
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
          admins: [
            admin1.publicKey,
            admin2.publicKey,
            admin3.publicKey,
            admin4.publicKey,
            admin5.publicKey,
          ],
          enableThreshold: ENABLE_THRESHOLD,
          bridgeAuthority: bridgeAuthority.publicKey,
          minBridgeAmount: MIN_BRIDGE_AMOUNT,
          mintRateLimit: PER_TX_CAP,
          mintRatePeriodSlots: new BN(216_000),
          burnRateLimit: PER_TX_CAP,
          burnRatePeriodSlots: new BN(216_000),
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
      assert.equal(config.burnRate.limit.toString(), PER_TX_CAP.toString());
      assert.equal(config.burnRate.periodSlots.toString(), "216000");
      assert.equal(config.burnRate.remaining.toString(), PER_TX_CAP.toString());
      assert.equal(config.perTxCapMint.toString(), PER_TX_CAP.toString());
      assert.equal(config.perTxCapBurn.toString(), PER_TX_CAP.toString());
      assert.equal(config.configTimelockSecs, 0);
      assert.equal(config.pendingConfigEta.toString(), "0");
      assert.isTrue(
        config.minBridgeAmount.eq(MIN_BRIDGE_AMOUNT),
        "min_bridge_amount initialized correctly"
      );
      assert.equal(
        config.totalOrders.toString(),
        "0",
        "total_orders starts at 0"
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
            admins: [
              admin1.publicKey,
              admin2.publicKey,
              admin3.publicKey,
              admin4.publicKey,
              admin5.publicKey,
            ],
            enableThreshold: ENABLE_THRESHOLD,
            bridgeAuthority: bridgeAuthority.publicKey,
            minBridgeAmount: MIN_BRIDGE_AMOUNT,
            mintRateLimit: PER_TX_CAP,
            mintRatePeriodSlots: new BN(216_000),
            burnRateLimit: PER_TX_CAP,
            burnRatePeriodSlots: new BN(216_000),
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
      assert.deepEqual(config.enableMintVotes, [
        false,
        false,
        false,
        false,
        false,
      ]);
      assert.deepEqual(config.configVotes, [false, false, false, false, false]);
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
      assert.deepEqual(config.enableBurnVotes, [
        false,
        false,
        false,
        false,
        false,
      ]);
    });
  });

  describe("vote_enable", () => {
    it("1 mint vote is not enough to reach threshold=3", async () => {
      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "still paused after 1 vote");
      assert.deepEqual(config.enableMintVotes, [
        true,
        false,
        false,
        false,
        false,
      ]);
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

    it("2nd mint vote is not enough to reach threshold=3", async () => {
      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.mintPaused, "still paused after 2 votes");
      assert.deepEqual(config.enableMintVotes, [
        true,
        true,
        false,
        false,
        false,
      ]);
    });

    it("3rd mint vote reaches threshold and unpauses mint, resets mint votes", async () => {
      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin3.publicKey })
        .signers([admin3])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.mintPaused, "mint is unpaused");
      assert.deepEqual(config.enableMintVotes, [
        false,
        false,
        false,
        false,
        false,
      ]);
    });

    it("1 burn vote is not enough to reach threshold=3", async () => {
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.burnPaused, "burn still paused after 1 vote");
      assert.deepEqual(config.enableBurnVotes, [
        true,
        false,
        false,
        false,
        false,
      ]);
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

    it("2nd burn vote is not enough to reach threshold=3", async () => {
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.burnPaused, "burn still paused after 2 votes");
      assert.deepEqual(config.enableBurnVotes, [
        true,
        true,
        false,
        false,
        false,
      ]);
    });

    it("3rd burn vote reaches threshold and unpauses burn, mint unaffected", async () => {
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin3.publicKey })
        .signers([admin3])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.burnPaused, "burn is unpaused");
      assert.isFalse(config.mintPaused, "mint remains unpaused");
      assert.deepEqual(config.enableBurnVotes, [
        false,
        false,
        false,
        false,
        false,
      ]);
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
      burnRateLimit: null,
      burnRatePeriodSlots: null,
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

    it("1 vote does not apply the change (threshold=3)", async () => {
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
      assert.deepEqual(config.configVotes, [true, false, false, false, false]);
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

    it("2nd vote does not yet reach threshold=3", async () => {
      const rotateParams = {
        ...baseParams,
        bridgeAuthority: newBridgeAuthority.publicKey,
      };
      await voteConfig(admin2, rotateParams);

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.bridgeAuthority.equals(bridgeAuthority.publicKey),
        "bridgeAuthority unchanged after 2 votes"
      );
      assert.isTrue(config.pendingConfigEta.isZero(), "not queued yet");
      assert.deepEqual(config.configVotes, [true, true, false, false, false]);
    });

    it("3rd vote queues the rotation; execute applies it and emits BridgeAuthorityRotated", async () => {
      const rotateParams = {
        ...baseParams,
        bridgeAuthority: newBridgeAuthority.publicKey,
      };
      await voteConfig(admin3, rotateParams);

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.bridgeAuthority.equals(bridgeAuthority.publicKey),
        "rotation not applied yet (queued behind timelock)"
      );
      assert.isFalse(
        config.pendingConfigEta.isZero(),
        "rotation queued with eta"
      );
      assert.deepEqual(config.configVotes, [false, false, false, false, false]);

      const execSig = await executeConfig(admin1, rotateParams);

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.bridgeAuthority.equals(newBridgeAuthority.publicKey)
      );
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
      await voteConfig(admin2, {
        ...baseParams,
        replaceAdmin: { index: 2, newPubkey: admin1.publicKey },
      });

      try {
        // admin3 is at index 2 (the replaced slot) — use admin4 to avoid ReplacedAdminCannotVote
        await voteConfig(admin4, {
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
      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        config.configVotes,
        [false, false, false, false, false],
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
        [false, false, false, false, false],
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
      await voteConfig(admin2, {
        ...baseParams,
        replaceAdmin: { index: 2, newPubkey: currentAuthority },
      });

      try {
        // admin3 is at index 2 (the replaced slot) — use admin4 to avoid ReplacedAdminCannotVote
        await voteConfig(admin4, {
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
      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const configAfter = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      assert.deepEqual(
        configAfter.configVotes,
        [false, false, false, false, false],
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
      await voteConfig(admin2, params);

      try {
        await voteConfig(admin3, params);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidRateLimitConfig");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(
        config.configVotes,
        [false, false, false, false, false],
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
      burnRateLimit: null,
      burnRatePeriodSlots: null,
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
        [false, false, false, false, false],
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
        [true, false, false, false, false],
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
        [false, false, false, false, false],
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
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin3.publicKey })
        .signers([admin3])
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
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin3.publicKey })
        .signers([admin3])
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
      burnRateLimit: null,
      burnRatePeriodSlots: null,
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
      await voteConfig(admin3, { ...baseParams, perTxCapMint: cap });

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
      await voteConfig(admin2, params);

      try {
        await voteConfig(admin3, params);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidParam");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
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
      await voteConfig(admin3, {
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
      await voteConfig(admin2, zeroParams);

      try {
        await voteConfig(admin3, zeroParams);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidRateLimitConfig");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      await governConfig({
        ...baseParams,
        mintRateLimit: PER_TX_CAP,
        mintRatePeriodSlots: new BN(216_000),
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.mintRate.limit.toString(), PER_TX_CAP.toString());
    });
  });

  describe("stop / resume cycle", () => {
    it("stop → resume → stop → resume leaves mint unpaused with clean votes", async () => {
      const assertMintVotesClear = async () => {
        const c = await program.account.bridgeConfig.fetch(bridgeConfigPda);
        assert.deepEqual(c.enableMintVotes, [
          false,
          false,
          false,
          false,
          false,
        ]);
        assert.deepEqual(c.configVotes, [false, false, false, false, false]);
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
      assert.deepEqual(config.enableMintVotes, [
        true,
        false,
        false,
        false,
        false,
      ]);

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
        [true, false, false, false, false],
        "vote unchanged after rejected disable"
      );

      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();
      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.mintPaused,
        "cycle 1: 2 votes not enough for threshold=3"
      );
      assert.deepEqual(config.enableMintVotes, [
        true,
        true,
        false,
        false,
        false,
      ]);

      await program.methods
        .voteEnable({ mint: {} })
        .accountsPartial({ admin: admin3.publicKey })
        .signers([admin3])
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

  // ---- paged-order helpers (v4 model: current_page cursor; positioning
  // decoupled from total_orders) ----

  async function getBridgePageAccounts() {
    const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
    return bridgePageAccounts(
      program.programId,
      BigInt(config.currentPage.toString())
    );
  }

  // page_hint = bridge_config.current_page: the active page cursor the program validates against.
  async function getPageHint(): Promise<BN> {
    const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
    return new BN(config.currentPage.toString());
  }

  // Accounts for every bridge() call. Pass alongside `await getPageHint()` as the 3rd method arg.
  async function bridgeAccounts(user: PublicKey, caller?: PublicKey) {
    const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
    const pages = bridgePageAccounts(
      program.programId,
      BigInt(config.currentPage.toString())
    );
    return {
      caller: caller ?? user,
      user,
      walnMint,
      orderPageLo: pages.orderPageLo,
      orderPageHi: pages.orderPageHi,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    };
  }

  // Total orders IS the order count — no page-header fetch needed.
  async function getOrderCount(): Promise<bigint> {
    const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
    return BigInt(config.totalOrders.toString());
  }

  async function fetchOrderEntry(orderId: bigint) {
    const page = pageIndexForOrderId(orderId);
    const off = offsetForOrderId(orderId);
    const info = await connection.getAccountInfo(
      findOrderPagePda(program.programId, page)
    );
    if (!info)
      throw new Error(`order page ${page} not found for order ${orderId}`);
    return decodeOrderEntry(info.data, off);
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
          .bridge(BRIDGE_AMOUNT, alienAddress, await getPageHint())
          .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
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
      await program.methods
        .voteEnable({ burn: {} })
        .accountsPartial({ admin: admin3.publicKey })
        .signers([admin3])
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
      const pages = await getBridgePageAccounts();

      try {
        await program.methods
          .bridge(new BN(0), alienAddress, new BN(pages.pageHint.toString()))
          .accountsStrict({
            caller: zeroBalUser.publicKey,
            user: zeroBalUser.publicKey,
            bridgeConfig: bridgeConfigPda,
            walnMint,
            userTokenAccount: zeroBalAta,
            orderPageLo: pages.orderPageLo,
            orderPageHi: pages.orderPageHi,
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
          .bridge(tooSmall, alienAddress, await getPageHint())
          .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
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
          .bridge(
            BRIDGE_AMOUNT,
            Array.from(Buffer.alloc(16, 0)),
            await getPageHint()
          )
          .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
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
      const currentOrderId = await getOrderCount();
      const mintInfoBefore = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );

      const sig = await program.methods
        .bridge(new BN(0), alienAddress, await getPageHint())
        .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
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

      const entry = await fetchOrderEntry(currentOrderId);
      assert.equal(
        entry.amount.toString(),
        userBalBefore.toString(),
        "order entry amount equals full balance"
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

    it("atomically burns tokens, appends an order entry, increments total_burned and reduces on-chain supply", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      const currentOrderId = await getOrderCount();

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
        .bridge(BRIDGE_AMOUNT, alienAddress, await getPageHint())
        .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig, "confirmed");

      const configAfter = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );

      assert.equal(
        (await getOrderCount()).toString(),
        (currentOrderId + 1n).toString(),
        "order count incremented by 1"
      );

      const entry = await fetchOrderEntry(currentOrderId);
      assert.equal(
        entry.amount.toString(),
        BRIDGE_AMOUNT.toString(),
        "order entry amount correct"
      );
      assert.deepEqual(
        Array.from(entry.alienAddress),
        alienAddress,
        "order entry alienAddress correct"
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

    it("Order page persists after bridge (never closed)", async () => {
      const currentOrderId = await getOrderCount();
      const orderPagePda = findOrderPagePda(
        program.programId,
        pageIndexForOrderId(currentOrderId)
      );

      const sig = await program.methods
        .bridge(BRIDGE_AMOUNT, alienAddress, await getPageHint())
        .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig, "confirmed");

      const accountInfo = await connection.getAccountInfo(orderPagePda);
      assert.isNotNull(
        accountInfo,
        "Order page PDA must persist indefinitely after bridge"
      );
    });

    it("multiple bridge calls each append a distinct order entry and increment the order count", async () => {
      const idBefore = await getOrderCount();

      const sig1 = await program.methods
        .bridge(BRIDGE_AMOUNT, alienAddress, await getPageHint())
        .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig1, "confirmed");

      const sig2 = await program.methods
        .bridge(BRIDGE_AMOUNT, alienAddress, await getPageHint())
        .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig2, "confirmed");

      assert.equal(
        (await getOrderCount()).toString(),
        (idBefore + 2n).toString(),
        "order count incremented by 2"
      );

      const entry1 = await fetchOrderEntry(idBefore);
      const entry2 = await fetchOrderEntry(idBefore + 1n);
      assert.equal(
        entry1.amount.toString(),
        BRIDGE_AMOUNT.toString(),
        "first order entry amount correct"
      );
      assert.equal(
        entry2.amount.toString(),
        BRIDGE_AMOUNT.toString(),
        "second order entry amount correct"
      );
    });

    // ---- page model invariants ----

    describe("page structure", () => {
      it("page account has correct owner, size, and discriminator", async () => {
        const config = await program.account.bridgeConfig.fetch(
          bridgeConfigPda
        );
        const pageIndex =
          BigInt(config.totalOrders.toString()) / BigInt(PAGE_CAPACITY);
        const pagePda = findOrderPagePda(program.programId, pageIndex);
        const info = await connection.getAccountInfo(pagePda, "confirmed");

        assert.isNotNull(info, "page account must exist after bridging");
        assert.equal(
          info!.data.length,
          PAGE_LEN,
          "page length must equal PAGE_LEN"
        );
        assert.isTrue(
          info!.owner.equals(program.programId),
          "page must be owned by the bridge program"
        );
        assert.isTrue(
          Buffer.from(info!.data.subarray(0, 8)).equals(
            Buffer.from(PAGE_DISCRIMINATOR)
          ),
          "first 8 bytes must equal 'ORDRPAGE' discriminator"
        );
        assert.isTrue(
          hasValidPageHeader(info!.data),
          "hasValidPageHeader must return true"
        );
      });

      it("header count increments by 1 after each bridge", async () => {
        const config = await program.account.bridgeConfig.fetch(
          bridgeConfigPda
        );
        const pageIndex =
          BigInt(config.totalOrders.toString()) / BigInt(PAGE_CAPACITY);
        const pagePda = findOrderPagePda(program.programId, pageIndex);

        const infoBefore = await connection.getAccountInfo(
          pagePda,
          "confirmed"
        );
        const countBefore = readPageCount(infoBefore!.data);

        await program.methods
          .bridge(BRIDGE_AMOUNT, alienAddress, await getPageHint())
          .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
          .signers([bridgeUser])
          .rpc(CONFIRMED_TX_OPTS);

        const infoAfter = await connection.getAccountInfo(pagePda, "confirmed");
        const countAfter = readPageCount(infoAfter!.data);

        assert.equal(
          countAfter,
          countBefore + 1,
          "page count must increment by 1"
        );
      });
    });

    describe("SDK ↔ program byte parity", () => {
      it("decodes exact bytes at known offsets for a specific amount and alien", async () => {
        const KNOWN_AMOUNT = new BN(777_777);
        const KNOWN_ALIEN = Array.from(
          Buffer.from("deadbeefcafebabe0102030405060708", "hex")
        );

        const orderId = await getOrderCount();

        await program.methods
          .bridge(KNOWN_AMOUNT, KNOWN_ALIEN, await getPageHint())
          .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
          .signers([bridgeUser])
          .rpc(CONFIRMED_TX_OPTS);

        const entry = await fetchOrderEntry(orderId);
        assert.equal(entry.version, ENTRY_VERSION, "version field");
        assert.equal(
          entry.amount.toString(),
          KNOWN_AMOUNT.toString(),
          "amount field"
        );
        assert.deepEqual(
          Array.from(entry.alienAddress),
          KNOWN_ALIEN,
          "alienAddress field"
        );

        // also verify raw byte layout matches the hand-rolled schema
        const pageIndex = pageIndexForOrderId(orderId);
        const offset = Number(offsetForOrderId(orderId));
        const info = await connection.getAccountInfo(
          findOrderPagePda(program.programId, pageIndex),
          "confirmed"
        );
        const start = HEADER_LEN + offset * ENTRY_LEN;
        const buf = Buffer.from(info!.data);

        assert.equal(
          buf.readUInt8(start + ENTRY_VERSION_OFF),
          ENTRY_VERSION,
          "raw version bytes (u8 at offset 0)"
        );
        assert.equal(
          buf.readBigUInt64LE(start + ENTRY_AMOUNT_OFF).toString(),
          KNOWN_AMOUNT.toString(),
          "raw amount bytes (u64 LE at offset 1)"
        );
        assert.deepEqual(
          Array.from(
            buf.subarray(start + ENTRY_ALIEN_OFF, start + ENTRY_ALIEN_OFF + 16)
          ),
          KNOWN_ALIEN,
          "raw alien bytes (16 bytes at offset 9)"
        );
      });

      it("distinct entries at consecutive offsets decode independently (catches off-by-one)", async () => {
        const amounts = [new BN(111_111), new BN(222_222), new BN(333_333)];
        const aliens = [
          Array.from(Buffer.from("aaaabbbbccccdddd1111222233334444", "hex")),
          Array.from(Buffer.from("11112222333344445555666677778888", "hex")),
          Array.from(Buffer.from("ffeeddccbbaa99887766554433221100", "hex")),
        ];

        const baseId = await getOrderCount();

        for (let i = 0; i < 3; i++) {
          await program.methods
            .bridge(amounts[i], aliens[i], await getPageHint())
            .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
            .signers([bridgeUser])
            .rpc(CONFIRMED_TX_OPTS);
        }

        for (let i = 0; i < 3; i++) {
          const entry = await fetchOrderEntry(baseId + BigInt(i));
          assert.equal(
            entry.amount.toString(),
            amounts[i].toString(),
            `entry at offset ${Number(baseId) + i} amount`
          );
          assert.deepEqual(
            Array.from(entry.alienAddress),
            aliens[i],
            `entry at offset ${Number(baseId) + i} alienAddress`
          );
        }
      });
    });

    describe("BridgeOrderCreated event", () => {
      it("event carries correct order_id, page_index, offset, sender, amount, alien_address", async () => {
        const AMOUNT = new BN(444_444);
        const ALIEN = Array.from(
          Buffer.from("cafecafecafecafe0000000000000001", "hex")
        );

        const expectedOrderId = await getOrderCount();
        const expectedPageIndex = pageIndexForOrderId(expectedOrderId);
        const expectedOffset = Number(offsetForOrderId(expectedOrderId));

        const sig = await program.methods
          .bridge(AMOUNT, ALIEN, await getPageHint())
          .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
          .signers([bridgeUser])
          .rpc(CONFIRMED_TX_OPTS);

        // Use Anchor's EventParser (parseLogs) to decode events from confirmed tx logs.
        // Retry getTransaction: local validators often lag 1-2 slots between
        // confirmation and RPC index availability.
        let tx = null;
        for (let attempt = 0; attempt < 10 && !tx; attempt++) {
          tx = await connection.getTransaction(sig, {
            commitment: "confirmed",
            maxSupportedTransactionVersion: 0,
          });
          if (!tx) await new Promise((r) => setTimeout(r, 500));
        }
        const logs = tx?.meta?.logMessages ?? [];
        // Anchor workspace camelizes IDL names, so the decoded event name is "bridgeOrderCreated"
        let capturedEvent: any = null;
        for (const log of logs) {
          if (!log.startsWith("Program data: ")) continue;
          const decoded = program.coder.events.decode(
            log.slice("Program data: ".length)
          );
          if (decoded?.name === "bridgeOrderCreated") {
            capturedEvent = decoded.data;
            break;
          }
        }

        assert.isNotNull(
          capturedEvent,
          "BridgeOrderCreated event must appear in tx logs"
        );
        assert.equal(
          capturedEvent.orderId.toString(),
          expectedOrderId.toString(),
          "event.orderId"
        );
        assert.equal(
          capturedEvent.pageIndex.toString(),
          expectedPageIndex.toString(),
          "event.pageIndex"
        );
        assert.equal(capturedEvent.offset, expectedOffset, "event.offset");
        assert.equal(
          capturedEvent.amount.toString(),
          AMOUNT.toString(),
          "event.amount"
        );
        assert.isTrue(
          capturedEvent.sender.equals(bridgeUser.publicKey),
          "event.sender"
        );
        assert.isTrue(
          Buffer.from(capturedEvent.alienAddress).equals(Buffer.from(ALIEN)),
          "event.alienAddress"
        );
      });
    });

    describe("atomicity", () => {
      it("burn failure reverts order page write — count and page_index unchanged", async () => {
        const countBefore = await getOrderCount();
        const pageIndexBefore = countBefore / BigInt(PAGE_CAPACITY);

        const balance = (
          await getAccount(
            connection,
            bridgeUserAta,
            "confirmed",
            TOKEN_2022_PROGRAM_ID
          )
        ).amount;
        const overBalance = new BN(balance.toString()).addn(1_000_000);

        try {
          await program.methods
            .bridge(overBalance, alienAddress, await getPageHint())
            .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
            .signers([bridgeUser])
            .rpc(CONFIRMED_TX_OPTS);
          assert.fail("should have thrown");
        } catch (e: any) {
          assert.ok(e, "expected failure for over-balance burn");
        }

        const countAfter = await getOrderCount();
        const configAfter = await program.account.bridgeConfig.fetch(
          bridgeConfigPda
        );

        assert.equal(
          countAfter.toString(),
          countBefore.toString(),
          "order count must not change after failed bridge"
        );
        assert.equal(
          (await getOrderCount()).toString(),
          countBefore.toString(),
          "total_orders must not change after failed bridge"
        );
        assert.equal(
          ((await getOrderCount()) / BigInt(PAGE_CAPACITY)).toString(),
          pageIndexBefore.toString(),
          "page index must not change after failed bridge"
        );
      });
    });

    describe("boundary amounts", () => {
      it("amount == min_bridge_amount succeeds and writes correct entry", async () => {
        const config = await program.account.bridgeConfig.fetch(
          bridgeConfigPda
        );
        const exactMin = config.minBridgeAmount;

        const countBefore = await getOrderCount();

        await program.methods
          .bridge(exactMin, alienAddress, await getPageHint())
          .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
          .signers([bridgeUser])
          .rpc(CONFIRMED_TX_OPTS);

        const countAfter = await getOrderCount();
        assert.equal(
          countAfter.toString(),
          (countBefore + 1n).toString(),
          "exact-min bridge must create an entry"
        );

        const entry = await fetchOrderEntry(countBefore);
        assert.equal(
          entry.amount.toString(),
          exactMin.toString(),
          "entry.amount equals min_bridge_amount"
        );
      });
    });

    describe("account validation", () => {
      it("wrong orderPageLo PDA is rejected (ConstraintSeeds)", async () => {
        const pages = await getBridgePageAccounts();
        const wrongLoPda = findOrderPagePda(
          program.programId,
          pages.pageHint + 5n
        );

        try {
          await program.methods
            .bridge(
              BRIDGE_AMOUNT,
              alienAddress,
              new BN(pages.pageHint.toString())
            )
            .accountsStrict({
              caller: bridgeUser.publicKey,
              user: bridgeUser.publicKey,
              bridgeConfig: bridgeConfigPda,
              walnMint,
              userTokenAccount: bridgeUserAta,
              orderPageLo: wrongLoPda,
              orderPageHi: pages.orderPageHi,
              tokenProgram: TOKEN_2022_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            })
            .signers([bridgeUser])
            .rpc(CONFIRMED_TX_OPTS);
          assert.fail("should have rejected wrong orderPageLo");
        } catch (e: any) {
          const msg = JSON.stringify(e);
          expect(msg).to.match(/ConstraintSeeds|2006|seeds constraint/i);
        }
      });

      it("wrong orderPageHi PDA is rejected (ConstraintSeeds)", async () => {
        const pages = await getBridgePageAccounts();
        const wrongHiPda = findOrderPagePda(
          program.programId,
          pages.pageHint + 5n
        );

        try {
          await program.methods
            .bridge(
              BRIDGE_AMOUNT,
              alienAddress,
              new BN(pages.pageHint.toString())
            )
            .accountsStrict({
              caller: bridgeUser.publicKey,
              user: bridgeUser.publicKey,
              bridgeConfig: bridgeConfigPda,
              walnMint,
              userTokenAccount: bridgeUserAta,
              orderPageLo: pages.orderPageLo,
              orderPageHi: wrongHiPda,
              tokenProgram: TOKEN_2022_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            })
            .signers([bridgeUser])
            .rpc(CONFIRMED_TX_OPTS);
          assert.fail("should have rejected wrong orderPageHi");
        } catch (e: any) {
          const msg = JSON.stringify(e);
          expect(msg).to.match(/ConstraintSeeds|2006|seeds constraint/i);
        }
      });

      it("wrong waln_mint address is rejected", async () => {
        const fakeMint = Keypair.generate().publicKey;
        const pages = await getBridgePageAccounts();

        try {
          await program.methods
            .bridge(
              BRIDGE_AMOUNT,
              alienAddress,
              new BN(pages.pageHint.toString())
            )
            .accountsStrict({
              caller: bridgeUser.publicKey,
              user: bridgeUser.publicKey,
              bridgeConfig: bridgeConfigPda,
              walnMint: fakeMint,
              userTokenAccount: bridgeUserAta,
              orderPageLo: pages.orderPageLo,
              orderPageHi: pages.orderPageHi,
              tokenProgram: TOKEN_2022_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            })
            .signers([bridgeUser])
            .rpc(CONFIRMED_TX_OPTS);
          assert.fail("should have rejected wrong mint");
        } catch (e: any) {
          assert.ok(e, "expected error for wrong mint address");
        }
      });
    });

    // ---- page rollover (slow — only runs when RUN_ROLLOVER=1) ----

    describe("page rollover", function () {
      this.timeout(600_000);

      before(function () {
        if (!process.env.RUN_ROLLOVER) this.skip();
      });

      it("fills page 0 to capacity then rolls over to page 1", async () => {
        const countBefore = await getOrderCount();
        const remaining = BigInt(PAGE_CAPACITY) - countBefore;

        assert.isTrue(
          remaining > 0n,
          `page 0 already full at count ${countBefore}`
        );

        // fill page 0 to the last slot, using the minimum amount to conserve tokens
        const FILL_AMOUNT = new BN(1_000);
        await mintViaRedeemVoucher(
          bridgeUser,
          bridgeUser.publicKey,
          bridgeUserAta,
          MINT_TO_USER
        );
        for (let i = 0n; i < remaining; i++) {
          await program.methods
            .bridge(FILL_AMOUNT, alienAddress, await getPageHint())
            .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
            .signers([bridgeUser])
            .rpc(CONFIRMED_TX_OPTS);

          // top up periodically so bridgeUser never runs dry
          if (i % 200n === 199n) {
            await mintViaRedeemVoucher(
              bridgeUser,
              bridgeUser.publicKey,
              bridgeUserAta,
              MINT_TO_USER
            );
          }
        }

        const countAtCap = await getOrderCount();
        assert.equal(
          countAtCap.toString(),
          BigInt(PAGE_CAPACITY).toString(),
          "order count must equal PAGE_CAPACITY before rollover"
        );

        const page0Info = await connection.getAccountInfo(
          findOrderPagePda(program.programId, 0n),
          "confirmed"
        );
        assert.equal(
          readPageCount(page0Info!.data),
          PAGE_CAPACITY,
          "page 0 header count must equal PAGE_CAPACITY"
        );

        const countAtCapPage = countAtCap / BigInt(PAGE_CAPACITY);
        assert.equal(
          countAtCapPage.toString(),
          "1",
          "next order would land on page 1 (rollover pending)"
        );

        // rollover bridge: writes entry 0 of page 1
        await mintViaRedeemVoucher(
          bridgeUser,
          bridgeUser.publicKey,
          bridgeUserAta,
          MINT_TO_USER
        );

        const ROLLOVER_AMOUNT = new BN(999_001);
        const ROLLOVER_ALIEN = Array.from(
          Buffer.from("0102030405060708090a0b0c0d0e0f10", "hex")
        );

        await program.methods
          .bridge(ROLLOVER_AMOUNT, ROLLOVER_ALIEN, await getPageHint())
          .accountsPartial(await bridgeAccounts(bridgeUser.publicKey))
          .signers([bridgeUser])
          .rpc(CONFIRMED_TX_OPTS);

        const countAfter = await getOrderCount();
        const pageAfter = countAfter / BigInt(PAGE_CAPACITY);
        assert.equal(
          pageAfter.toString(),
          "1",
          "orders now land on page 1 after rollover"
        );
        assert.equal(
          countAfter.toString(),
          (BigInt(PAGE_CAPACITY) + 1n).toString(),
          "order count after rollover == PAGE_CAPACITY + 1"
        );

        // page 1 exists with count == 1
        const page1Info = await connection.getAccountInfo(
          findOrderPagePda(program.programId, 1n),
          "confirmed"
        );
        assert.isNotNull(page1Info, "page 1 must be created on rollover");
        assert.equal(page1Info!.data.length, PAGE_LEN, "page 1 length");
        assert.isTrue(
          Buffer.from(page1Info!.data.subarray(0, 8)).equals(
            Buffer.from(PAGE_DISCRIMINATOR)
          ),
          "page 1 discriminator"
        );
        assert.equal(readPageCount(page1Info!.data), 1, "page 1 count == 1");

        // order id at rollover boundary: PAGE_CAPACITY (== page 1, offset 0)
        const rolloverEntry = await fetchOrderEntry(BigInt(PAGE_CAPACITY));
        assert.equal(
          rolloverEntry.amount.toString(),
          ROLLOVER_AMOUNT.toString(),
          "rollover entry amount"
        );
        assert.deepEqual(
          Array.from(rolloverEntry.alienAddress),
          ROLLOVER_ALIEN,
          "rollover entry alienAddress"
        );
      });

      it("3 concurrent transactions crossing the page boundary all succeed (2 in current page, 1 rollover into next)", async () => {
        // Start the page at PAGE_CAPACITY - 2 (391 entries), then submit three
        // bridge transactions concurrently with identical page accounts.
        //
        // Because all three write to bridge_config and order_page_current, the
        // validator serialises them.  In ANY serialisation order the outcome is:
        //   · first two executed  → normal appends at slots 391 and 392
        //   · third executed      → count == PAGE_CAPACITY (393) → rollover
        //
        // This works because current_page_index stays at N until the rollover tx
        // runs, so the PDA seed constraints pass for all three regardless of order.
        //
        // With the total_orders model, all 3 txs can use the SAME page_hint and accounts.
        // Regardless of serialisation order, the atomic counter assigns them unique offsets:
        //   tx[0], tx[1] → page N slots 391 and 392 (normal)
        //   tx[2]        → page N+1 slot 0 (new page created lazily)
        const totalOrdersBefore = await getOrderCount();
        const currentIndex = totalOrdersBefore / BigInt(PAGE_CAPACITY);
        const pagePda = findOrderPagePda(program.programId, currentIndex);
        const pageInfo = await connection.getAccountInfo(pagePda, "confirmed");
        const countNow = pageInfo ? readPageCount(pageInfo.data) : 0;

        const TARGET = PAGE_CAPACITY - 2; // 391 — leaves exactly 2 normal slots + rollover
        assert.isTrue(
          countNow <= TARGET,
          `page count (${countNow}) is already past PAGE_CAPACITY-2 (${TARGET})`
        );

        // Fill to TARGET using the minimum bridge amount to conserve tokens.
        // 10 M minted ÷ 1 000 = 10 000 capacity — far more than the ~390 fills needed.
        await mintViaRedeemVoucher(
          bridgeUser,
          bridgeUser.publicKey,
          bridgeUserAta,
          MINT_TO_USER
        );
        const FILL_AMOUNT = new BN(1_000);
        const fillLoPda = findOrderPagePda(program.programId, currentIndex);
        const fillHiPda = findOrderPagePda(
          program.programId,
          currentIndex + 1n
        );
        for (let i = countNow; i < TARGET; i++) {
          await program.methods
            .bridge(FILL_AMOUNT, alienAddress, new BN(currentIndex.toString()))
            .accountsStrict({
              caller: bridgeUser.publicKey,
              user: bridgeUser.publicKey,
              bridgeConfig: bridgeConfigPda,
              walnMint,
              userTokenAccount: bridgeUserAta,
              orderPageLo: fillLoPda,
              orderPageHi: fillHiPda,
              tokenProgram: TOKEN_2022_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            })
            .signers([bridgeUser])
            .rpc(CONFIRMED_TX_OPTS);
        }

        // Ensure enough balance for 3 × BRIDGE_AMOUNT
        await mintViaRedeemVoucher(
          bridgeUser,
          bridgeUser.publicKey,
          bridgeUserAta,
          MINT_TO_USER
        );

        const orderCountBefore = await getOrderCount();

        // All three transactions are built NOW with the same page_hint and accounts.
        // Use distinct alien addresses so each tx has a unique hash.
        const results = await Promise.allSettled(
          [
            Array.from(Buffer.from("AAAAAAAAAAAAAAAA")),
            Array.from(Buffer.from("BBBBBBBBBBBBBBBB")),
            Array.from(Buffer.from("CCCCCCCCCCCCCCCC")),
          ].map((alien) =>
            program.methods
              .bridge(BRIDGE_AMOUNT, alien, new BN(currentIndex.toString()))
              .accountsStrict({
                caller: bridgeUser.publicKey,
                user: bridgeUser.publicKey,
                bridgeConfig: bridgeConfigPda,
                walnMint,
                userTokenAccount: bridgeUserAta,
                orderPageLo: fillLoPda,
                orderPageHi: fillHiPda,
                tokenProgram: TOKEN_2022_PROGRAM_ID,
                systemProgram: SystemProgram.programId,
              })
              .signers([bridgeUser])
              .rpc(CONFIRMED_TX_OPTS)
          )
        );

        for (const [i, r] of results.entries()) {
          assert.equal(
            r.status,
            "fulfilled",
            `tx ${i} must succeed — ${
              r.status === "rejected"
                ? (r as PromiseRejectedResult).reason?.message
                : ""
            }`
          );
        }

        // Order count increases by exactly 3
        const orderCountAfter = await getOrderCount();
        assert.equal(
          orderCountAfter.toString(),
          (orderCountBefore + 3n).toString(),
          "order count must increase by exactly 3"
        );

        // Rollover happened: next order lands on page N+1
        const pageIndexAfter = orderCountAfter / BigInt(PAGE_CAPACITY);
        assert.equal(
          pageIndexAfter.toString(),
          (currentIndex + 1n).toString(),
          "orders now land on page N+1 after rollover"
        );

        // Page N is full
        const pageNInfo = await connection.getAccountInfo(
          fillLoPda,
          "confirmed"
        );
        assert.equal(
          readPageCount(pageNInfo!.data),
          PAGE_CAPACITY,
          "page N must be at capacity"
        );

        // Page N+1 was created and holds exactly 1 entry (the rollover tx)
        const pageN1Info = await connection.getAccountInfo(
          fillHiPda,
          "confirmed"
        );
        assert.isNotNull(pageN1Info, "page N+1 must exist after rollover");
        assert.equal(
          readPageCount(pageN1Info!.data),
          1,
          "page N+1 must contain exactly 1 entry"
        );
      });

      it("pre-funding next page PDA does NOT brick rollover (create-or-init neutralises the DoS)", async () => {
        const totalOrders = await getOrderCount();
        const currentIndex = totalOrders / BigInt(PAGE_CAPACITY);

        // Attacker grief: pre-fund page (currentIndex + 1) with lamports but no data.
        // A bare create_account would now reject this address; create-or-init must
        // top-up + allocate + assign instead and let the rollover proceed.
        const nextPagePda = findOrderPagePda(
          program.programId,
          currentIndex + 1n
        );
        const griefLamports =
          await connection.getMinimumBalanceForRentExemption(0);
        const fundTx = new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: bridgeUser.publicKey,
            toPubkey: nextPagePda,
            lamports: griefLamports,
          })
        );
        const { blockhash } = await connection.getLatestBlockhash();
        fundTx.recentBlockhash = blockhash;
        fundTx.feePayer = bridgeUser.publicKey;
        await sendAndConfirmTransaction(
          connection,
          fundTx,
          [bridgeUser],
          CONFIRMED_TX_OPTS
        );

        // sanity: the PDA holds lamports but is still empty (system-owned, no data)
        const preInfo = await connection.getAccountInfo(
          nextPagePda,
          "confirmed"
        );
        assert.isNotNull(preInfo, "griefed PDA must hold lamports");
        assert.equal(
          preInfo!.data.length,
          0,
          "griefed PDA must have no allocated data yet"
        );

        // Fill the current page to capacity so the next bridge triggers rollover
        const currentCount = readPageCount(
          (await connection.getAccountInfo(
            findOrderPagePda(program.programId, currentIndex),
            "confirmed"
          ))!.data
        );
        const remaining = PAGE_CAPACITY - currentCount;

        const bugLoPda = findOrderPagePda(program.programId, currentIndex);
        const bugHiPda = findOrderPagePda(program.programId, currentIndex + 1n);

        // small fill amount + generous minting so bridgeUser never runs dry
        const FILL_AMOUNT = new BN(1_000);
        await mintViaRedeemVoucher(
          bridgeUser,
          bridgeUser.publicKey,
          bridgeUserAta,
          MINT_TO_USER
        );
        for (let i = 0; i < remaining; i++) {
          if (i % 200 === 199) {
            await mintViaRedeemVoucher(
              bridgeUser,
              bridgeUser.publicKey,
              bridgeUserAta,
              MINT_TO_USER
            );
          }
          await program.methods
            .bridge(FILL_AMOUNT, alienAddress, new BN(currentIndex.toString()))
            .accountsStrict({
              caller: bridgeUser.publicKey,
              user: bridgeUser.publicKey,
              bridgeConfig: bridgeConfigPda,
              walnMint,
              userTokenAccount: bridgeUserAta,
              orderPageLo: bugLoPda,
              orderPageHi: bugHiPda,
              tokenProgram: TOKEN_2022_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            })
            .signers([bridgeUser])
            .rpc(CONFIRMED_TX_OPTS);
        }

        await mintViaRedeemVoucher(
          bridgeUser,
          bridgeUser.publicKey,
          bridgeUserAta,
          MINT_TO_USER
        );

        // This bridge triggers rollover into the pre-funded PDA — must SUCCEED now.
        await program.methods
          .bridge(BRIDGE_AMOUNT, alienAddress, new BN(currentIndex.toString()))
          .accountsStrict({
            caller: bridgeUser.publicKey,
            user: bridgeUser.publicKey,
            bridgeConfig: bridgeConfigPda,
            walnMint,
            userTokenAccount: bridgeUserAta,
            orderPageLo: bugLoPda,
            orderPageHi: bugHiPda,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([bridgeUser])
          .rpc(CONFIRMED_TX_OPTS);

        // The previously-griefed PDA is now a proper, program-owned order page.
        const postInfo = await connection.getAccountInfo(
          nextPagePda,
          "confirmed"
        );
        assert.isNotNull(postInfo, "page must exist after rollover");
        assert.equal(
          postInfo!.data.length,
          PAGE_LEN,
          "page allocated to PAGE_LEN"
        );
        assert.isTrue(
          postInfo!.owner.equals(program.programId),
          "page reassigned to the bridge program"
        );
        assert.isTrue(
          Buffer.from(postInfo!.data.subarray(0, 8)).equals(
            Buffer.from(PAGE_DISCRIMINATOR)
          ),
          "page header written"
        );
        assert.equal(
          readPageCount(postInfo!.data),
          1,
          "rollover wrote entry 0 of the new page"
        );
      });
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
      burnRateLimit: null,
      burnRatePeriodSlots: null,
      perTxCapMint: null,
      perTxCapBurn: null,
      minBridgeAmount: null,
      replaceAdmin: null,
      supplyCheckEnabled: null,
      configTimelockSecs: null,
    };

    async function burn(amount: BN): Promise<string> {
      return program.methods
        .bridge(amount, alienAddr, await getPageHint())
        .accountsPartial(await bridgeAccounts(burnUser.publicKey))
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
      await voteConfig(admin3, { ...baseParams, perTxCapBurn: cap });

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
      await voteConfig(admin2, params);

      try {
        await voteConfig(admin3, params);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidParam");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();
    });

    it("rejects a governance vote that sets the burn rate limit to 0 (InvalidRateLimitConfig)", async () => {
      const zeroParams = {
        ...baseParams,
        burnRateLimit: new BN(0),
        burnRatePeriodSlots: new BN(20),
      };
      await voteConfig(admin1, zeroParams);
      await voteConfig(admin2, zeroParams);

      try {
        await voteConfig(admin3, zeroParams);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidRateLimitConfig");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();
    });

    it("token bucket: burn burst up to the limit succeeds, the next burn is rejected", async () => {
      const LIMIT = new BN(3_000_000);
      const PERIOD = new BN(1_000_000);

      await governConfig({
        ...baseParams,
        burnRateLimit: LIMIT,
        burnRatePeriodSlots: PERIOD,
      });

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(config.burnRate.limit.toString(), LIMIT.toString());
      assert.equal(config.burnRate.remaining.toString(), LIMIT.toString());

      await burn(LIMIT);

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        config.burnRate.remaining.toString(),
        "0",
        "burn bucket drained to zero after a full-limit burn"
      );

      try {
        await burn(LIMIT);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("RateLimitExceeded");
      }
    });

    it("token bucket: burn bucket refills after the period elapses", async () => {
      const LIMIT = new BN(3_000_000);
      const PERIOD = new BN(20);

      await governConfig({
        ...baseParams,
        burnRateLimit: LIMIT,
        burnRatePeriodSlots: PERIOD,
      });

      await burn(LIMIT);

      await waitForSlots(connection, PERIOD.toNumber() + 5);

      await burn(LIMIT);

      await governConfig({
        ...baseParams,
        burnRateLimit: PER_TX_CAP,
        burnRatePeriodSlots: new BN(216_000),
      });
    });
  });

  describe("config timelock", () => {
    const baseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      mintRateLimit: null,
      mintRatePeriodSlots: null,
      burnRateLimit: null,
      burnRatePeriodSlots: null,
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
      await voteConfig(admin3, raiseParams);

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.pendingConfigEta.isZero(), "raise is queued");
      assert.equal(
        config.perTxCapMint.toString(),
        "1000000",
        "not applied yet"
      );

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
      await voteConfig(admin3, raiseParams);

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.pendingConfigEta.isZero(), "queued");

      await cancelConfig(admin3);

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.pendingConfigEta.isZero(), "veto cleared the queue");
      assert.equal(
        config.perTxCapMint.toString(),
        "1000000",
        "raise not applied"
      );
    });

    it("cannot start a new config vote while one is queued", async () => {
      const raiseParams = { ...baseParams, perTxCapMint: PER_TX_CAP };
      await voteConfig(admin1, raiseParams);
      await voteConfig(admin2, raiseParams);
      await voteConfig(admin3, raiseParams);

      try {
        await voteConfig(admin1, { ...baseParams, minBridgeAmount: new BN(2) });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include(
          "ConfigAlreadyPending"
        );
      }

      await cancelConfig(admin1);
    });

    it("changing the timelock is itself gated by the current timelock", async () => {
      const params = { ...baseParams, configTimelockSecs: 5 };
      await voteConfig(admin1, params);
      await voteConfig(admin2, params);
      await voteConfig(admin3, params);

      let config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isFalse(config.pendingConfigEta.isZero());
      assert.equal(
        config.configTimelockSecs,
        2,
        "timelock change not applied yet"
      );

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

  describe("vote_set_observer", () => {
    const newObserver = Keypair.generate();
    const anotherObserver = Keypair.generate();

    it("fails for a non-admin signer", async () => {
      try {
        await program.methods
          .voteSetObserver(newObserver.publicKey)
          .accountsPartial({ admin: outsider.publicKey })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }
    });

    it("rejects zero pubkey as observer", async () => {
      try {
        await program.methods
          .voteSetObserver(PublicKey.default)
          .accountsPartial({ admin: admin1.publicKey })
          .signers([admin1])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidPubkey");
      }
    });

    it("1 vote does not apply the change (threshold=3)", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(
        bridgeConfigPda
      );
      const observerBefore = configBefore.observer;

      await program.methods
        .voteSetObserver(newObserver.publicKey)
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.observer.equals(observerBefore),
        "observer unchanged after 1 vote"
      );
      assert.isTrue(
        config.pendingObserver.equals(newObserver.publicKey),
        "pending_observer set"
      );
      assert.deepEqual(config.observerVotes, [
        true,
        false,
        false,
        false,
        false,
      ]);
    });

    it("fails when the same admin votes twice", async () => {
      try {
        await program.methods
          .voteSetObserver(newObserver.publicKey)
          .accountsPartial({ admin: admin1.publicKey })
          .signers([admin1])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AlreadyVoted");
      }
    });

    it("ObserverVoteMismatch — admin proposes a different address than the pending vote", async () => {
      try {
        await program.methods
          .voteSetObserver(anotherObserver.publicKey)
          .accountsPartial({ admin: admin2.publicKey })
          .signers([admin2])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("ObserverVoteMismatch");
      }
    });

    it("2nd vote does not yet reach threshold=3", async () => {
      await program.methods
        .voteSetObserver(newObserver.publicKey)
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.pendingObserver.equals(newObserver.publicKey),
        "pending_observer unchanged"
      );
      assert.isTrue(
        config.observer.equals(PublicKey.default),
        "observer not yet applied"
      );
      assert.deepEqual(config.observerVotes, [true, true, false, false, false]);
    });

    it("3rd vote reaches threshold — applies observer, clears votes, emits ObserverSet", async () => {
      const sig = await program.methods
        .voteSetObserver(newObserver.publicKey)
        .accountsPartial({ admin: admin3.publicKey })
        .signers([admin3])
        .rpc(CONFIRMED_TX_OPTS);

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.observer.equals(newObserver.publicKey),
        "observer applied"
      );
      assert.isTrue(
        config.pendingObserver.equals(PublicKey.default),
        "pending_observer cleared"
      );
      assert.deepEqual(
        config.observerVotes,
        [false, false, false, false, false],
        "votes cleared"
      );

      let tx = null;
      for (let i = 0; i < 10 && !tx; i++) {
        tx = await connection.getTransaction(sig, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        });
        if (!tx) await new Promise((r) => setTimeout(r, 500));
      }
      const logs = tx?.meta?.logMessages ?? [];
      let capturedEvent: any = null;
      for (const log of logs) {
        if (!log.startsWith("Program data: ")) continue;
        const decoded = program.coder.events.decode(
          log.slice("Program data: ".length)
        );
        if (decoded?.name === "observerSet") {
          capturedEvent = decoded.data;
          break;
        }
      }
      assert.isNotNull(
        capturedEvent,
        "ObserverSet event must appear in tx logs"
      );
      assert.isTrue(
        capturedEvent.newObserver.equals(newObserver.publicKey),
        "event.newObserver"
      );
      assert.isTrue(
        capturedEvent.actor.equals(admin3.publicKey),
        "event.actor"
      );
    });

    it("observer can be rotated via a new vote round", async () => {
      await program.methods
        .voteSetObserver(anotherObserver.publicKey)
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();
      await program.methods
        .voteSetObserver(anotherObserver.publicKey)
        .accountsPartial({ admin: admin2.publicKey })
        .signers([admin2])
        .rpc();
      await program.methods
        .voteSetObserver(anotherObserver.publicKey)
        .accountsPartial({ admin: admin3.publicKey })
        .signers([admin3])
        .rpc();

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(
        config.observer.equals(anotherObserver.publicKey),
        "observer rotated"
      );
      assert.deepEqual(config.observerVotes, [
        false,
        false,
        false,
        false,
        false,
      ]);
    });
  });

  // NOTE: this block must stay LAST — executing the transfer permanently moves
  // the WALN mint authority away from the program PDA, after which the bridge can
  // no longer mint, so any minting test that ran afterwards would fail.
  describe("transfer_mint_authority", () => {
    const newMintAuthority = Keypair.generate();
    const rejectedAuthority = Keypair.generate();
    let proposalPda: PublicKey;

    const transferBaseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      mintRateLimit: null,
      mintRatePeriodSlots: null,
      burnRateLimit: null,
      burnRatePeriodSlots: null,
      perTxCapMint: null,
      perTxCapBurn: null,
      minBridgeAmount: null,
      replaceAdmin: null,
      supplyCheckEnabled: null,
      configTimelockSecs: null,
    };

    function voteTransfer(signer: Keypair, authority: PublicKey) {
      return program.methods
        .voteTransferMintAuthority(authority)
        .accountsPartial({ admin: signer.publicKey, proposal: proposalPda })
        .signers([signer])
        .rpc(CONFIRMED_TX_OPTS);
    }

    async function executeTransferWhenReady(
      signer: Keypair,
      payer: PublicKey
    ): Promise<string> {
      for (let i = 0; i < 60; i++) {
        try {
          return await program.methods
            .executeTransferMintAuthority()
            .accountsPartial({
              admin: signer.publicKey,
              proposal: proposalPda,
              payer,
              walnMint,
              tokenProgram: TOKEN_2022_PROGRAM_ID,
            })
            .signers([signer])
            .rpc(CONFIRMED_TX_OPTS);
        } catch (e: any) {
          if ((e.message || JSON.stringify(e)).includes("TimelockNotElapsed")) {
            await new Promise((r) => setTimeout(r, 500));
            continue;
          }
          throw e;
        }
      }
      throw new Error("transfer timelock never elapsed");
    }

    before(async () => {
      [proposalPda] = PublicKey.findProgramAddressSync(
        [MINT_AUTH_PROPOSAL_SEED],
        program.programId
      );
      // Pin the timelock to a small, known value so the queued -> execute path
      // is deterministic regardless of what earlier suites left it at.
      await governConfig({ ...transferBaseParams, configTimelockSecs: 2 });
      const cfg = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(cfg.configTimelockSecs, 2);
    });

    it("fails for a non-admin signer", async () => {
      try {
        await voteTransfer(outsider, newMintAuthority.publicKey);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotAdmin");
      }
    });

    it("rejects the zero pubkey as the new authority", async () => {
      try {
        await voteTransfer(admin1, PublicKey.default);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidPubkey");
      }
    });

    it("1 vote creates the proposal but does not queue (threshold=3)", async () => {
      await voteTransfer(admin1, newMintAuthority.publicKey);

      const proposal = await program.account.mintAuthorityProposal.fetch(
        proposalPda
      );
      assert.isTrue(
        proposal.newAuthority.equals(newMintAuthority.publicKey),
        "new_authority recorded"
      );
      assert.deepEqual(proposal.votes, [true, false, false, false, false]);
      assert.isTrue(proposal.eta.isZero(), "not queued after 1 vote");
      assert.isTrue(
        proposal.payer.equals(admin1.publicKey),
        "payer recorded as the first voter"
      );
    });

    it("fails when the same admin votes twice", async () => {
      try {
        await voteTransfer(admin1, newMintAuthority.publicKey);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AlreadyVoted");
      }
    });

    it("MintAuthorityVoteMismatch — admin proposes a different address", async () => {
      try {
        await voteTransfer(admin2, rejectedAuthority.publicKey);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("MintAuthorityVoteMismatch");
      }
    });

    it("cancel closes the proposal and refunds rent to the original payer (any single admin)", async () => {
      // admin1 opened this round (above), so the rent must return to admin1 even
      // though admin3 signs the cancel. admin3 pays the fee, so admin1's balance
      // strictly increases by the reclaimed rent.
      const payerBefore = await connection.getBalance(
        admin1.publicKey,
        "confirmed"
      );

      await program.methods
        .cancelTransferMintAuthority()
        .accountsPartial({
          admin: admin3.publicKey,
          proposal: proposalPda,
          payer: admin1.publicKey,
        })
        .signers([admin3])
        .rpc(CONFIRMED_TX_OPTS);

      const proposal =
        await program.account.mintAuthorityProposal.fetchNullable(proposalPda);
      assert.isNull(proposal, "proposal account closed by cancel");

      const payerAfter = await connection.getBalance(
        admin1.publicKey,
        "confirmed"
      );
      assert.isAbove(
        payerAfter,
        payerBefore,
        "reclaimed rent refunded to the original payer (admin1)"
      );
    });

    it("cancel rejects a payer that is not the recorded payer", async () => {
      // Re-open a round (admin2 first → payer = admin2), then try to cancel while
      // sending the refund to the wrong account.
      await voteTransfer(admin2, newMintAuthority.publicKey);
      try {
        await program.methods
          .cancelTransferMintAuthority()
          .accountsPartial({
            admin: admin3.publicKey,
            proposal: proposalPda,
            payer: admin1.publicKey,
          })
          .signers([admin3])
          .rpc(CONFIRMED_TX_OPTS);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("ConstraintHasOne");
      }
      // Clean up: cancel correctly so the next test starts fresh.
      await program.methods
        .cancelTransferMintAuthority()
        .accountsPartial({
          admin: admin3.publicKey,
          proposal: proposalPda,
          payer: admin2.publicKey,
        })
        .signers([admin3])
        .rpc(CONFIRMED_TX_OPTS);
    });

    it("reaching the threshold queues the transfer and emits MintAuthorityTransferQueued", async () => {
      await voteTransfer(admin1, newMintAuthority.publicKey);
      await voteTransfer(admin2, newMintAuthority.publicKey);
      const sig = await voteTransfer(admin3, newMintAuthority.publicKey);

      const proposal = await program.account.mintAuthorityProposal.fetch(
        proposalPda
      );
      assert.isFalse(proposal.eta.isZero(), "queued after threshold");
      assert.deepEqual(proposal.votes, [true, true, true, false, false]);

      let tx = null;
      for (let i = 0; i < 10 && !tx; i++) {
        tx = await connection.getTransaction(sig, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        });
        if (!tx) await new Promise((r) => setTimeout(r, 500));
      }
      const logs = tx?.meta?.logMessages ?? [];
      let queuedEvent: any = null;
      for (const log of logs) {
        if (!log.startsWith("Program data: ")) continue;
        const decoded = program.coder.events.decode(
          log.slice("Program data: ".length)
        );
        if (decoded?.name === "mintAuthorityTransferQueued") {
          queuedEvent = decoded.data;
          break;
        }
      }
      assert.isNotNull(
        queuedEvent,
        "MintAuthorityTransferQueued event must appear"
      );
      assert.isTrue(
        queuedEvent.newAuthority.equals(newMintAuthority.publicKey)
      );
    });

    it("cannot vote while a transfer is queued", async () => {
      try {
        await voteTransfer(admin4, newMintAuthority.publicKey);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("TransferAlreadyQueued");
      }
    });

    it("execute is blocked until the timelock elapses", async () => {
      try {
        await program.methods
          .executeTransferMintAuthority()
          .accountsPartial({
            admin: admin1.publicKey,
            proposal: proposalPda,
            payer: admin1.publicKey,
            walnMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([admin1])
          .rpc(CONFIRMED_TX_OPTS);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("TimelockNotElapsed");
      }
    });

    it("execute transfers the mint authority, closes the proposal, emits MintAuthorityTransferred", async () => {
      const mintBefore = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.isTrue(
        mintBefore.mintAuthority?.equals(mintAuthorityPda),
        "mint authority is the program PDA before execute"
      );

      // admin1 opened this round, so it is the rent payer. admin2 signs the
      // execute (pays the fee), so admin1's balance strictly increases by the
      // reclaimed rent.
      const payerBefore = await connection.getBalance(
        admin1.publicKey,
        "confirmed"
      );

      const sig = await executeTransferWhenReady(admin2, admin1.publicKey);

      const mintAfter = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.isTrue(
        mintAfter.mintAuthority?.equals(newMintAuthority.publicKey),
        "mint authority handed to the new address"
      );

      const proposal =
        await program.account.mintAuthorityProposal.fetchNullable(proposalPda);
      assert.isNull(proposal, "proposal account closed after execute");

      const payerAfter = await connection.getBalance(
        admin1.publicKey,
        "confirmed"
      );
      assert.isAbove(
        payerAfter,
        payerBefore,
        "reclaimed rent refunded to the original payer (admin1)"
      );

      let tx = null;
      for (let i = 0; i < 10 && !tx; i++) {
        tx = await connection.getTransaction(sig, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        });
        if (!tx) await new Promise((r) => setTimeout(r, 500));
      }
      const logs = tx?.meta?.logMessages ?? [];
      let transferredEvent: any = null;
      for (const log of logs) {
        if (!log.startsWith("Program data: ")) continue;
        const decoded = program.coder.events.decode(
          log.slice("Program data: ".length)
        );
        if (decoded?.name === "mintAuthorityTransferred") {
          transferredEvent = decoded.data;
          break;
        }
      }
      assert.isNotNull(
        transferredEvent,
        "MintAuthorityTransferred event must appear"
      );
      assert.isTrue(
        transferredEvent.newAuthority.equals(newMintAuthority.publicKey)
      );
      // admin2 signed the execute, so it is the event actor; admin1 is the rent payer.
      assert.isTrue(transferredEvent.actor.equals(admin2.publicKey));
    });
  });
});
