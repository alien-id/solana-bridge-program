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
  closeAccount,
  ExtensionType,
  getMintLen,
  createInitializeMintInstruction,
  createInitializeTransferHookInstruction,
} from "@solana/spl-token";
import { assert, expect } from "chai";
import { buildHookAccounts } from "../sdk/utils";
import {
  deriveCredentialPda,
  deriveSchemaPda,
  deriveAttestationPda,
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

const BRIDGE_CONFIG_SEED = Buffer.from("bridge_config");
const MINT_AUTHORITY_SEED = Buffer.from("mint_authority");
const ORDER_SEED = Buffer.from("order");
const VOUCHER_SEED = Buffer.from("voucher");
const VOUCHER_MESSAGE_PREFIX = Buffer.from("WALN_VOUCHER_V2");
const DEFAULT_ALIEN_ID = Buffer.from("0101010101010101010101010101010101010101", "hex");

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

const LOCAL_SIGNER_PRIVATE_KEY =
  "d05ed43098bc04ee9ad88ef05c94c739346f2c75d20a2b6d031f2c9f4485ed3f";
const LOCAL_SIGNER_PUBLIC_KEY =
  "dab0db5df5166f60592dd3ff672773cd949de1b2ed2a643eebd157fbf35cd176";

const SAS_CREDENTIAL_NAME = "bridge_credential";
const SAS_SCHEMA_NAME = "bridge_schema";
const SAS_SCHEMA_LAYOUT = new Uint8Array([12]);
const SAS_SCHEMA_FIELD_NAMES = ["session_address"];

const TEST_SESSION_1 = {
  address: "000000010100000000000550ddb1afe5",
  privateKey: "30887543650595e4bbdb728e6e5ea013b6e164023d1678a7be42ec5b74077269",
};
const TEST_SESSION_2 = {
  address: "0000000101000000000005567ca6f18c",
  privateKey: "3b7777047f9a4bb1318530c1a5b4e695766232139b4565fe9b31d3e5b76c2c77",
};
const TEST_SESSION_3 = {
  address: "00000001010000000000056c3f4f5078",
  privateKey: "3143d13c996bd71e88927934f3105329ea22ff2635fcdf71654f0c94a631ec62",
};
const TEST_SESSION_4 = {
  address: "00000001010000000000060d81cb6c06",
  privateKey: "6aff1e98e59ef37b3d9ebeb8fe9669b72cbb9f9936ccfdaafb28138d288f41f6",
};
const TEST_SESSION_5 = {
  address: "000000010100000000000700aaaa0001",
  privateKey: "0000000000000000000000000000000000000000000000000000000000000001",
};

const MIN_BRIDGE_AMOUNT = new BN(1_000);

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
    oraclePublicKey = new PublicKey(Buffer.from(LOCAL_SIGNER_PUBLIC_KEY, "hex"));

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
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          programId: SAS_PROGRAM_ID,
          data: Buffer.from(createCredIx.data),
        })
      ),
      [admin],
      { commitment: "confirmed" }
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
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          programId: new PublicKey(createSchemaIx.programAddress),
          data: Buffer.from(createSchemaIx.data),
        })
      ),
      [admin],
      { commitment: "confirmed" }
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
      .rpc({ commitment: "confirmed" });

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
      .rpc({ commitment: "confirmed" });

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
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          programId: new PublicKey(changeSignerIx.programAddress),
          data: Buffer.from(changeSignerIx.data),
        })
      ),
      [admin],
      { commitment: "confirmed" }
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
      .rpc({ commitment: "confirmed" });

    // ------------------------------------------------------------------
    // Create Token-2022 walnMint with alien_id transfer hook
    // ------------------------------------------------------------------
    const extensions = [ExtensionType.TransferHook];
    const mintLen = getMintLen(extensions);
    const lamports = await connection.getMinimumBalanceForRentExemption(mintLen);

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
      { commitment: "confirmed" }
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
      .rpc({ commitment: "confirmed" });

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
      .rpc({ commitment: "confirmed" });

    // ------------------------------------------------------------------
    // Whitelist mintAuthorityPda so vault transfers bypass attestation check
    // ------------------------------------------------------------------
    const [whitelistEntryPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("whitelist"), walnMint.toBuffer(), mintAuthorityPda.toBuffer()],
      ALIEN_ID_TRANSFER_HOOK_PROGRAM_ID
    );
    await (hookProgram.methods as any)
      .addToWhitelist(mintAuthorityPda)
      .accounts({
        authority: deployer.publicKey,
        config: hookConfigPda,
        whitelistEntry: whitelistEntryPda,
        mint: walnMint,
        systemProgram: SystemProgram.programId,
      })
      .signers([deployer])
      .rpc({ commitment: "confirmed" });
  });

  async function enableMint() {
    await program.methods
      .voteEnable({ mint: {} })
      .accountsPartial({ admin: admin1.publicKey })
      .signers([admin1])
      .rpc({ commitment: "confirmed" });
    await program.methods
      .voteEnable({ mint: {} })
      .accountsPartial({ admin: admin2.publicKey })
      .signers([admin2])
      .rpc({ commitment: "confirmed" });
  }

  async function disableMint() {
    await program.methods
      .disable({ mint: {} })
      .accountsPartial({ admin: admin1.publicKey })
      .signers([admin1])
      .rpc({ commitment: "confirmed" });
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

  function buildVoucherMessage(
    amount: BN,
    recipientPubkey: PublicKey,
    nonce: BN,
    ttl: BN,
    alienId: Buffer
  ): Buffer {
    const amountBuf = Buffer.alloc(8);
    amountBuf.writeBigUInt64LE(BigInt(amount.toString()));
    const nonceBuf = Buffer.alloc(8);
    nonceBuf.writeBigUInt64LE(BigInt(nonce.toString()));
    const ttlBuf = Buffer.alloc(8);
    ttlBuf.writeBigInt64LE(BigInt(ttl.toString()));
    return Buffer.concat([VOUCHER_MESSAGE_PREFIX, amountBuf, recipientPubkey.toBuffer(), nonceBuf, ttlBuf, alienId]);
  }

  function findVoucherRecordsPda(alienId: Buffer): PublicKey {
    const [pda] = PublicKey.findProgramAddressSync(
      [VOUCHER_SEED, alienId],
      program.programId
    );
    return pda;
  }

  async function mintViaRedeemVoucher(
    payer: Keypair,
    recipientPubkey: PublicKey,
    recipientAta: PublicKey,
    amount: BN,
    alienId: Buffer = DEFAULT_ALIEN_ID,
    opts?: {
      ttlOverride?: BN;
      nonceOverride?: BN;
      authorityPrivKeyOverride?: Uint8Array;
      authorityPubkeyOverride?: PublicKey;
    }
  ): Promise<string> {
    const nonce = opts?.nonceOverride ?? new BN(voucherCounter++);
    const ttl = opts?.ttlOverride ?? new BN(Math.floor(Date.now() / 1000) + 600);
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
    const message = buildVoucherMessage(amount, recipientPubkey, nonce, ttl, alienId);
    const sig = ed25519.sign(message, privKey);

    const ed25519Ix = anchor.web3.Ed25519Program.createInstructionWithPublicKey({
      publicKey: pubkey.toBuffer(),
      message,
      signature: Buffer.from(sig),
    });

    const voucherRecordsPda = findVoucherRecordsPda(alienId);

    const redeemIx = await program.methods
      .redeemVoucher(amount, recipientPubkey, ttl, Array.from(alienId))
      .accountsPartial({
        payer: payer.publicKey,
        walnMint,
        recipientWallet: recipientPubkey,
        recipientTokenAccount: recipientAta,
        voucherRecords: voucherRecordsPda,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        instructionsSysvar: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .instruction();

    const tx = new Transaction().add(ed25519Ix, redeemIx);
    tx.feePayer = payer.publicKey;
    const { blockhash } = await connection.getLatestBlockhash();
    tx.recentBlockhash = blockhash;

    return sendAndConfirmTransaction(connection, tx, [payer], {
      commitment: "confirmed",
      skipPreflight: false,
    });
  }

  async function getOracleSignature(
    session: { address: string; privateKey: string },
    solanaAddress: string
  ): Promise<{ signature: Buffer; message: Uint8Array; timestamp: number }> {
    const timestamp = Math.floor(Date.now() / 1000);
    const timestampBuffer = Buffer.allocUnsafe(8);
    timestampBuffer.writeBigInt64LE(BigInt(timestamp), 0);
    const message = Buffer.concat([
      Buffer.from(session.address),
      Buffer.from(solanaAddress),
      timestampBuffer,
    ]);
    const privKeyBytes = Buffer.from(LOCAL_SIGNER_PRIVATE_KEY, "hex");
    const signature = Buffer.from(ed25519.sign(message, privKeyBytes));
    return { signature, message, timestamp };
  }

  async function createAttestationViaCredentialSigner(
    payerKeypair: Keypair,
    session: { address: string; privateKey: string },
    expirySeconds: number = 365 * 24 * 60 * 60
  ): Promise<PublicKey> {
    const payerAddressBase58 = payerKeypair.publicKey.toBase58();
    const credentialPdaAddress = credentialPda.toString() as any;
    const schemaPdaAddress = schemaPda.toString() as any;

    const [attestationPdaAddress] = await deriveAttestationPda({
      credential: credentialPdaAddress,
      schema: schemaPdaAddress,
      nonce: address(payerAddressBase58),
    });
    const attestationPdaKey = new PublicKey(attestationPdaAddress);

    const [sessionPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("session"), Buffer.from(session.address)],
      SESSION_REGISTRY_PROGRAM_ID
    );
    const [solanaPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("solana"), payerKeypair.publicKey.toBuffer()],
      SESSION_REGISTRY_PROGRAM_ID
    );

    const {
      signature: oracleSignature,
      message: oracleSignatureMessage,
      timestamp,
    } = await getOracleSignature(session, payerAddressBase58);

    const expiry = new BN(Math.floor(Date.now() / 1000) + expirySeconds);

    const oracleEd25519Instruction =
      anchor.web3.Ed25519Program.createInstructionWithPublicKey({
        publicKey: oraclePublicKey.toBuffer(),
        message: oracleSignatureMessage,
        signature: oracleSignature,
      });

    const credentialSignerProgram = new anchor.Program(
      require("../idl/credential_signer.json"),
      provider
    );

    const createAttestationInstruction = await credentialSignerProgram.methods
      .createAttestation(
        session.address,
        Array.from(oracleSignature),
        expiry,
        new BN(timestamp)
      )
      .accountsStrict({
        programState: programStatePda,
        credentialSigner: credentialSignerPda,
        payer: payerKeypair.publicKey,
        credential: credentialPda,
        schema: schemaPda,
        attestation: attestationPdaKey,
        systemProgram: SystemProgram.programId,
        attestationProgram: SAS_PROGRAM_ID,
        instructions: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
        sessionRegistryProgram: SESSION_REGISTRY_PROGRAM_ID,
        sessionRegistry: sessionRegistryPda,
        sessionEntry: sessionPda,
        solanaEntry: solanaPda,
      })
      .instruction();

    const tx = new Transaction().add(
      oracleEd25519Instruction,
      createAttestationInstruction
    );
    tx.feePayer = admin.publicKey;
    const { blockhash } = await connection.getLatestBlockhash();
    tx.recentBlockhash = blockhash;

    await sendAndConfirmTransaction(connection, tx, [admin, payerKeypair], {
      commitment: "confirmed",
      skipPreflight: false,
      maxRetries: 5,
    });

    return attestationPdaKey;
  }

  describe("initialize", () => {
    it("creates BridgeConfig with both pause flags false and rate limiter defaults zeroed", async () => {
      const txSig = await program.methods
        .initialize({
          admins: [admin1.publicKey, admin2.publicKey, admin3.publicKey],
          enableThreshold: ENABLE_THRESHOLD,
          bridgeAuthority: bridgeAuthority.publicKey,
          minBridgeAmount: MIN_BRIDGE_AMOUNT,
          maxAmountPerSlots: new BN(0),
          slotWindow: new BN(0),
          maxAmountPerSeconds: new BN(0),
          timeWindow: new BN(0),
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
      assert.equal(config.maxAmountPerSlots.toString(), "0", "slot rate limit disabled by default");
      assert.equal(config.slotWindow.toString(), "0");
      assert.equal(config.maxAmountPerSeconds.toString(), "0", "time rate limit disabled by default");
      assert.equal(config.timeWindow.toString(), "0");
      assert.equal(config.slotWindowMinted.toString(), "0");
      assert.equal(config.timeWindowMinted.toString(), "0");
      assert.isTrue(config.minBridgeAmount.eq(MIN_BRIDGE_AMOUNT), "min_bridge_amount initialized correctly");
      assert.equal(config.nextOrderId.toString(), "0", "next_order_id starts at 0");
      assert.equal(config.totalBurned.toString(), "0", "total_burned starts at 0");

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
            maxAmountPerSlots: new BN(0),
            slotWindow: new BN(0),
            maxAmountPerSeconds: new BN(0),
            timeWindow: new BN(0),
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

      const nonce = new BN(voucherCounter++);
      const ttl = new BN(Math.floor(Date.now() / 1000) + 600);
      const amount = new BN(100);
      const message = buildVoucherMessage(amount, recipient.publicKey, nonce, ttl, DEFAULT_ALIEN_ID);
      const sig = ed25519.sign(message, bridgeAuthority.secretKey.slice(0, 32));
      const ed25519Ix = anchor.web3.Ed25519Program.createInstructionWithPublicKey({
        publicKey: bridgeAuthority.publicKey.toBuffer(),
        message,
        signature: Buffer.from(sig),
      });
      const voucherRecordsPda = findVoucherRecordsPda(DEFAULT_ALIEN_ID);

      try {
        const redeemIx = await program.methods
          .redeemVoucher(amount, recipient.publicKey, ttl, Array.from(DEFAULT_ALIEN_ID))
          .accountsPartial({
            payer: recipient.publicKey,
            walnMint,
            recipientWallet: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            voucherRecords: voucherRecordsPda,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            instructionsSysvar: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
          })
          .instruction();

        const tx = new Transaction().add(ed25519Ix, redeemIx);
        tx.feePayer = recipient.publicKey;
        const { blockhash } = await connection.getLatestBlockhash();
        tx.recentBlockhash = blockhash;
        await sendAndConfirmTransaction(connection, tx, [recipient], { commitment: "confirmed", skipPreflight: false });
        assert.fail("should have thrown");
      } catch (e: any) {
        const errText = (e.message || "") + " " + (e.logs || []).join(" ");
        expect(errText).to.match(/MintPaused|0x177b/);
      } finally {
        await enableMint();
      }
    });

    it("InvalidAmount — amount=0 is rejected", async () => {
      const nonce = new BN(voucherCounter++);
      const ttl = new BN(Math.floor(Date.now() / 1000) + 600);
      const amount = new BN(0);
      const message = buildVoucherMessage(amount, recipient.publicKey, nonce, ttl, DEFAULT_ALIEN_ID);
      const sig = ed25519.sign(message, bridgeAuthority.secretKey.slice(0, 32));
      const ed25519Ix = anchor.web3.Ed25519Program.createInstructionWithPublicKey({
        publicKey: bridgeAuthority.publicKey.toBuffer(),
        message,
        signature: Buffer.from(sig),
      });
      const voucherRecordsPda = findVoucherRecordsPda(DEFAULT_ALIEN_ID);

      try {
        const redeemIx = await program.methods
          .redeemVoucher(amount, recipient.publicKey, ttl, Array.from(DEFAULT_ALIEN_ID))
          .accountsPartial({
            payer: recipient.publicKey,
            walnMint,
            recipientWallet: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            voucherRecords: voucherRecordsPda,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            instructionsSysvar: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
          })
          .instruction();

        const tx = new Transaction().add(ed25519Ix, redeemIx);
        tx.feePayer = recipient.publicKey;
        const { blockhash } = await connection.getLatestBlockhash();
        tx.recentBlockhash = blockhash;
        await sendAndConfirmTransaction(connection, tx, [recipient], { commitment: "confirmed", skipPreflight: false });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("InvalidAmount");
      }
    });

    it("expired TTL → VoucherExpired", async () => {
      const amount = new BN(100);
      const expiredTtl = new BN(Math.floor(Date.now() / 1000) - 3600);
      const nonce = new BN(voucherCounter++);
      const message = buildVoucherMessage(amount, recipient.publicKey, nonce, expiredTtl, DEFAULT_ALIEN_ID);
      const sig = ed25519.sign(message, bridgeAuthority.secretKey.slice(0, 32));
      const ed25519Ix = anchor.web3.Ed25519Program.createInstructionWithPublicKey({
        publicKey: bridgeAuthority.publicKey.toBuffer(),
        message,
        signature: Buffer.from(sig),
      });
      const voucherRecordsPda = findVoucherRecordsPda(DEFAULT_ALIEN_ID);

      try {
        const redeemIx = await program.methods
          .redeemVoucher(amount, recipient.publicKey, expiredTtl, Array.from(DEFAULT_ALIEN_ID))
          .accountsPartial({
            payer: recipient.publicKey,
            walnMint,
            recipientWallet: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            voucherRecords: voucherRecordsPda,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            instructionsSysvar: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
          })
          .instruction();

        const tx = new Transaction().add(ed25519Ix, redeemIx);
        tx.feePayer = recipient.publicKey;
        const { blockhash } = await connection.getLatestBlockhash();
        tx.recentBlockhash = blockhash;
        await sendAndConfirmTransaction(connection, tx, [recipient], { commitment: "confirmed", skipPreflight: false });
        assert.fail("should have thrown");
      } catch (e: any) {
        const errText = (e.message || "") + " " + (e.logs || []).join(" ");
        expect(errText).to.match(/VoucherExpired|0x178a/);
      }
    });

    it("wrong authority signature → rejected", async () => {
      const amount = new BN(100);
      const ttl = new BN(Math.floor(Date.now() / 1000) + 600);
      const nonce = new BN(voucherCounter++);
      const message = buildVoucherMessage(amount, recipient.publicKey, nonce, ttl, DEFAULT_ALIEN_ID);
      const wrongKey = Keypair.generate();
      const sig = ed25519.sign(message, wrongKey.secretKey.slice(0, 32));
      const ed25519Ix = anchor.web3.Ed25519Program.createInstructionWithPublicKey({
        publicKey: bridgeAuthority.publicKey.toBuffer(),
        message,
        signature: Buffer.from(sig),
      });
      const voucherRecordsPda = findVoucherRecordsPda(DEFAULT_ALIEN_ID);

      try {
        const redeemIx = await program.methods
          .redeemVoucher(amount, recipient.publicKey, ttl, Array.from(DEFAULT_ALIEN_ID))
          .accountsPartial({
            payer: recipient.publicKey,
            walnMint,
            recipientWallet: recipient.publicKey,
            recipientTokenAccount: recipientAta,
            voucherRecords: voucherRecordsPda,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            instructionsSysvar: anchor.web3.SYSVAR_INSTRUCTIONS_PUBKEY,
          })
          .instruction();

        const tx = new Transaction().add(ed25519Ix, redeemIx);
        tx.feePayer = recipient.publicKey;
        const { blockhash } = await connection.getLatestBlockhash();
        tx.recentBlockhash = blockhash;
        await sendAndConfirmTransaction(connection, tx, [recipient], { commitment: "confirmed", skipPreflight: false });
        assert.fail("should have thrown");
      } catch (e: any) {
        assert.ok(e, "expected error for wrong signature");
      }
    });

    it("redeems voucher and increments total_minted_waln", async () => {
      const amount = new BN(1_000_000);
      const txSig = await mintViaRedeemVoucher(recipient, recipient.publicKey, recipientAta, amount);
      await connection.confirmTransaction(txSig, "confirmed");

      const tokenAccount = await getAccount(
        connection,
        recipientAta,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.isTrue(BigInt(tokenAccount.amount.toString()) >= BigInt(amount.toString()));

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.totalMintedWaln.gte(amount));
    });

    it("accumulates total_minted_waln across multiple redemptions", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const secondAmount = new BN(500_000);

      const accSig = await mintViaRedeemVoucher(recipient, recipient.publicKey, recipientAta, secondAmount);
      await connection.confirmTransaction(accSig, "confirmed");

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.totalMintedWaln.gt(configBefore.totalMintedWaln));
    });

    it("reused nonce is rejected (double-spend protection)", async () => {
      const amount = new BN(100);
      const nonce = new BN(voucherCounter++);
      const ttl = new BN(Math.floor(Date.now() / 1000) + 600);

      await mintViaRedeemVoucher(recipient, recipient.publicKey, recipientAta, amount, DEFAULT_ALIEN_ID, {
        nonceOverride: nonce,
        ttlOverride: ttl,
      });

      try {
        await mintViaRedeemVoucher(recipient, recipient.publicKey, recipientAta, amount, DEFAULT_ALIEN_ID, {
          nonceOverride: nonce,
          ttlOverride: ttl,
        });
        assert.fail("should have thrown on double-spend");
      } catch (e: any) {
        assert.ok(e, "double-spend correctly rejected");
      }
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

    it("expired slots are reused for new vouchers", async () => {
      const cleanupAlienId = Buffer.from("0202020202020202020202020202020202020202", "hex");
      const voucherRecordsPda = findVoucherRecordsPda(cleanupAlienId);
      const amount = new BN(1_000);
      const shortTtl = new BN(Math.floor(Date.now() / 1000) + 2);

      const nonce1 = new BN(voucherCounter++);
      const nonce2 = new BN(voucherCounter++);

      await mintViaRedeemVoucher(recipient, recipient.publicKey, recipientAta, amount, cleanupAlienId, {
        nonceOverride: nonce1,
        ttlOverride: shortTtl,
      });
      await mintViaRedeemVoucher(recipient, recipient.publicKey, recipientAta, amount, cleanupAlienId, {
        nonceOverride: nonce2,
        ttlOverride: shortTtl,
      });

      await new Promise((resolve) => setTimeout(resolve, 3000));

      const nonce3 = new BN(voucherCounter++);
      await mintViaRedeemVoucher(recipient, recipient.publicKey, recipientAta, amount, cleanupAlienId, {
        nonceOverride: nonce3,
      });

      const records = await program.account.alienVoucherRecords.fetch(voucherRecordsPda);
      const now = Math.floor(Date.now() / 1000);
      const activeSlots = records.slots.filter((s: any) => s.ttl.toNumber() > now);
      assert.equal(activeSlots.length, 1, "only the new voucher is active");
      assert.equal(activeSlots[0].nonce.toString(), nonce3.toString(), "active slot contains nonce3");
    });
  });


  describe("vote_update_config", () => {
    const baseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      maxAmountPerSlots: null,
      slotWindow: null,
      maxAmountPerSeconds: null,
      timeWindow: null,
      minBridgeAmount: null,

      replaceAdmin: null,
    };

    before(async () => {
      newBridgeAuthority = Keypair.generate();
      await airdrop(connection, newBridgeAuthority.publicKey, 1);
    });

    it("fails for a non-admin signer", async () => {
      try {
        await program.methods
          .voteUpdateConfig({ ...baseParams, bridgeAuthority: newBridgeAuthority.publicKey })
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

    it("2nd vote applies config update and resets config votes", async () => {
      await voteConfig(admin2, {
        ...baseParams,
        bridgeAuthority: newBridgeAuthority.publicKey,
      });

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.isTrue(config.bridgeAuthority.equals(newBridgeAuthority.publicKey));
      assert.deepEqual(config.configVotes, [false, false, false]);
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
      assert.deepEqual(config.configVotes, [false, false, false], "votes cleared after cleanup");
    });

    it("ConfigParamsMismatch — admin2 sends different params than admin1", async () => {
      await voteConfig(admin1, { ...baseParams, minBridgeAmount: new BN(150) });

      try {
        await voteConfig(admin2, { ...baseParams, minBridgeAmount: new BN(200) });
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
      assert.deepEqual(config.configVotes, [false, false, false], "votes cleared after cleanup");
    });

    it("AdminIsBridgeAuthority — replace_admin with bridge_authority as new pubkey", async () => {
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const currentAuthority = config.bridgeAuthority;

      await voteConfig(admin1, { ...baseParams, replaceAdmin: { index: 2, newPubkey: currentAuthority } });

      try {
        await voteConfig(admin2, { ...baseParams, replaceAdmin: { index: 2, newPubkey: currentAuthority } });
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AdminIsBridgeAuthority");
      }

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const configAfter = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(configAfter.configVotes, [false, false, false], "votes cleared after cleanup");
    });

    it("InvalidRateLimitConfig — max_amount_per_slots > 0 with slot_window = 0", async () => {
      const params = { ...baseParams, maxAmountPerSlots: new BN(1_000_000) };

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
      assert.deepEqual(config.configVotes, [false, false, false], "votes cleared after cleanup");
    });
  });

  describe("revoke_config_vote", () => {
    const baseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      maxAmountPerSlots: null,
      slotWindow: null,
      maxAmountPerSeconds: null,
      timeWindow: null,
      minBridgeAmount: null,

      replaceAdmin: null,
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
      assert.deepEqual(config.configVotes, [false, false, false], "pre-condition: no pending votes");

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
      assert.deepEqual(config.configVotes, [true, false, false], "vote recorded before revoke");

      await program.methods
        .revokeConfigVote()
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.deepEqual(config.configVotes, [false, false, false], "vote cleared after revoke");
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

  describe("rate_limiter", () => {
    let rateLimitRecipient: Keypair;
    let rateLimitAta: PublicKey;

    const baseParams = {
      enableThreshold: null,
      bridgeAuthority: null,
      maxAmountPerSlots: null,
      slotWindow: null,
      maxAmountPerSeconds: null,
      timeWindow: null,
      minBridgeAmount: null,

      replaceAdmin: null,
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
      const withinLimit = new BN(1_000_000);
      await mintViaRedeemVoucher(rateLimitRecipient, rateLimitRecipient.publicKey, rateLimitAta, withinLimit);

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
      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const remaining = config.maxAmountPerSeconds.sub(config.timeWindowMinted);
      const overLimit = remaining.addn(1);

      try {
        await mintViaRedeemVoucher(rateLimitRecipient, rateLimitRecipient.publicKey, rateLimitAta, overLimit);
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.message || JSON.stringify(e)).to.include("RateLimitExceeded");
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
      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const withinSlotLimit = new BN(500_000);
      assert.isTrue(
        configBefore.slotWindowMinted.add(withinSlotLimit).lte(configBefore.maxAmountPerSlots),
        "amount must be within slot limit"
      );

      await mintViaRedeemVoucher(rateLimitRecipient, rateLimitRecipient.publicKey, rateLimitAta, withinSlotLimit);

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
      const amount = new BN(2_000_000);
      await mintViaRedeemVoucher(rateLimitRecipient, rateLimitRecipient.publicKey, rateLimitAta, amount);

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
      assert.isTrue(config.mintPaused, "cycle 1: still paused after rejected 2nd disable");
      assert.deepEqual(config.enableMintVotes, [true, false, false], "vote unchanged after rejected disable");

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
      const cycleSig = await mintViaRedeemVoucher(cycleRecipient, cycleRecipient.publicKey, cycleAta, amount);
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
    return [bridgeAuthority, newBridgeAuthority].find((kp) =>
      kp && kp.publicKey.equals(config.bridgeAuthority)
    )!;
  }

  describe("bridge", () => {
    let bridgeUser: Keypair;
    let bridgeUserAta: PublicKey;
    let vaultAta: PublicKey;
    let alienAddress: number[];
    let firstOrderId: BN;

    const MINT_TO_USER = new BN(10_000_000);
    const BRIDGE_AMOUNT = new BN(500_000);

    before(async () => {
      bridgeUser = Keypair.generate();
      await airdrop(connection, bridgeUser.publicKey, 10);

      vaultAta = getAssociatedTokenAddressSync(
        walnMint,
        mintAuthorityPda,
        true,
        TOKEN_2022_PROGRAM_ID
      );

      bridgeUserAta = await createAssociatedTokenAccount(
        connection,
        bridgeUser,
        walnMint,
        bridgeUser.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      await mintViaRedeemVoucher(bridgeUser, bridgeUser.publicKey, bridgeUserAta, MINT_TO_USER);

      await createAttestationViaCredentialSigner(bridgeUser, TEST_SESSION_1);

      alienAddress = Array.from(Buffer.alloc(16).fill(0xab));

      const config = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      firstOrderId = config.nextOrderId;
    });

    it("fails when burn is paused", async () => {
      await program.methods
        .disable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      const hookAccountsBurnPaused = await buildHookAccounts(connection, bridgeUser.publicKey, walnMint);
      try {
        await program.methods
          .bridge(BRIDGE_AMOUNT, alienAddress)
          .accountsPartial({
            user: bridgeUser.publicKey,
            walnMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .remainingAccounts(hookAccountsBurnPaused)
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

    it("fails with amount = 0 (InvalidAmount)", async () => {
      const hookAccounts = await buildHookAccounts(connection, bridgeUser.publicKey, walnMint);
      try {
        await program.methods
          .bridge(new BN(0), alienAddress)
          .accountsPartial({
            user: bridgeUser.publicKey,
            walnMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .remainingAccounts(hookAccounts)
          .signers([bridgeUser])
          .rpc();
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
      const hookAccountsTooSmall = await buildHookAccounts(connection, bridgeUser.publicKey, walnMint);
      try {
        await program.methods
          .bridge(tooSmall, alienAddress)
          .accountsPartial({
            user: bridgeUser.publicKey,
            walnMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .remainingAccounts(hookAccountsTooSmall)
          .signers([bridgeUser])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("AmountBelowMinimum");
      }
    });

    it("fails with all-zero alien_address (InvalidPubkey)", async () => {
      const hookAccounts = await buildHookAccounts(connection, bridgeUser.publicKey, walnMint);
      try {
        await program.methods
          .bridge(BRIDGE_AMOUNT, Array.from(Buffer.alloc(16, 0)))
          .accountsPartial({
            user: bridgeUser.publicKey,
            walnMint,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .remainingAccounts(hookAccounts)
          .signers([bridgeUser])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("InvalidPubkey");
      }
    });

    it("creates BridgeOrder PDA and transfers tokens to vault", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const currentOrderId = configBefore.nextOrderId;
      const orderPda = findOrderPda(currentOrderId);

      const userBalBefore = (
        await getAccount(connection, bridgeUserAta, "confirmed", TOKEN_2022_PROGRAM_ID)
      ).amount;

      let vaultBalBefore = BigInt(0);
      try {
        vaultBalBefore = (
          await getAccount(connection, vaultAta, "confirmed", TOKEN_2022_PROGRAM_ID)
        ).amount;
      } catch {}

      const hookAccounts = await buildHookAccounts(connection, bridgeUser.publicKey, walnMint);
      const sig = await program.methods
        .bridge(BRIDGE_AMOUNT, alienAddress)
        .accountsPartial({
          user: bridgeUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .remainingAccounts(hookAccounts)
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig, "confirmed");

      const configAfter = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        configAfter.nextOrderId.toString(),
        currentOrderId.addn(1).toString(),
        "next_order_id incremented by 1"
      );

      const order = await program.account.bridgeOrder.fetch(orderPda);
      assert.equal(order.id.toString(), currentOrderId.toString(), "order.id correct");
      assert.isTrue(order.sender.equals(bridgeUser.publicKey), "order.sender correct");
      assert.equal(order.amount.toString(), BRIDGE_AMOUNT.toString(), "order.amount correct");
      assert.deepEqual(Array.from(order.alienAddress), alienAddress, "order.alienAddress correct");

      const userBalAfter = (
        await getAccount(connection, bridgeUserAta, "confirmed", TOKEN_2022_PROGRAM_ID)
      ).amount;
      assert.equal(
        (userBalBefore - userBalAfter).toString(),
        BRIDGE_AMOUNT.toString(),
        "user balance decreased by BRIDGE_AMOUNT"
      );

      const vaultBalAfter = (
        await getAccount(connection, vaultAta, "confirmed", TOKEN_2022_PROGRAM_ID)
      ).amount;
      assert.equal(
        (vaultBalAfter - vaultBalBefore).toString(),
        BRIDGE_AMOUNT.toString(),
        "vault balance increased by BRIDGE_AMOUNT"
      );
    });

    it("multiple bridge calls each create distinct Order PDAs and increment next_order_id", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const idBefore = configBefore.nextOrderId;

      const hookAccounts = await buildHookAccounts(connection, bridgeUser.publicKey, walnMint);
      const sig1 = await program.methods
        .bridge(BRIDGE_AMOUNT, alienAddress)
        .accountsPartial({
          user: bridgeUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .remainingAccounts(hookAccounts)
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
        .remainingAccounts(hookAccounts)
        .signers([bridgeUser])
        .rpc();
      await connection.confirmTransaction(sig2, "confirmed");

      const configAfter = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        configAfter.nextOrderId.toString(),
        idBefore.addn(2).toString(),
        "next_order_id incremented by 2"
      );

      const order1 = await program.account.bridgeOrder.fetch(findOrderPda(idBefore));
      const order2 = await program.account.bridgeOrder.fetch(findOrderPda(idBefore.addn(1)));
      assert.equal(order1.id.toString(), idBefore.toString());
      assert.equal(order2.id.toString(), idBefore.addn(1).toString());
    });
  });

  describe("execute_order", () => {
    let executeUser: Keypair;
    let executeUserAta: PublicKey;
    let vaultAta: PublicKey;
    let activeAuthority: Keypair;
    let orderId: BN;

    const MINT_TO_EXECUTE_USER = new BN(5_000_000);
    const BRIDGE_AMOUNT = new BN(1_000_000);

    before(async () => {
      executeUser = Keypair.generate();
      await airdrop(connection, executeUser.publicKey, 10);

      activeAuthority = await getActiveAuthority();

      vaultAta = getAssociatedTokenAddressSync(
        walnMint,
        mintAuthorityPda,
        true,
        TOKEN_2022_PROGRAM_ID
      );

      executeUserAta = await createAssociatedTokenAccount(
        connection,
        executeUser,
        walnMint,
        executeUser.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      await mintViaRedeemVoucher(executeUser, executeUser.publicKey, executeUserAta, MINT_TO_EXECUTE_USER);

      await createAttestationViaCredentialSigner(executeUser, TEST_SESSION_2);

      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      orderId = configBefore.nextOrderId;

      const hookAccountsExecute = await buildHookAccounts(connection, executeUser.publicKey, walnMint);
      await program.methods
        .bridge(BRIDGE_AMOUNT, Array.from(Buffer.alloc(16).fill(0xcd)))
        .accountsPartial({
          user: executeUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .remainingAccounts(hookAccountsExecute)
        .signers([executeUser])
        .rpc();
    });

    it("fails when called by a non-bridge-authority signer", async () => {
      try {
        await program.methods
          .executeOrder(orderId)
          .accountsPartial({
            bridgeAuthority: outsider.publicKey,
            walnMint,
            sender: executeUser.publicKey,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotBridgeAuthority");
      }
    });

    it("fails when burn is paused", async () => {
      await program.methods
        .disable({ burn: {} })
        .accountsPartial({ admin: admin1.publicKey })
        .signers([admin1])
        .rpc();

      try {
        await program.methods
          .executeOrder(orderId)
          .accountsPartial({
            bridgeAuthority: activeAuthority.publicKey,
            walnMint,
            sender: executeUser.publicKey,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([activeAuthority])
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

    it("burns vault tokens, increments total_burned, closes order PDA, refunds rent to sender", async () => {
      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const vaultBalBefore = (
        await getAccount(connection, vaultAta, "confirmed", TOKEN_2022_PROGRAM_ID)
      ).amount;
      const senderLamportsBefore = await connection.getBalance(executeUser.publicKey, "confirmed");

      const sig = await program.methods
        .executeOrder(orderId)
        .accountsPartial({
          bridgeAuthority: activeAuthority.publicKey,
          walnMint,
          sender: executeUser.publicKey,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([activeAuthority])
        .rpc();
      await connection.confirmTransaction(sig, "confirmed");

      const configAfter = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        configAfter.totalBurned.toString(),
        configBefore.totalBurned.add(BRIDGE_AMOUNT).toString(),
        "total_burned incremented by order amount"
      );

      const vaultBalAfter = (
        await getAccount(connection, vaultAta, "confirmed", TOKEN_2022_PROGRAM_ID)
      ).amount;
      assert.equal(
        (vaultBalBefore - vaultBalAfter).toString(),
        BRIDGE_AMOUNT.toString(),
        "vault balance decreased by BRIDGE_AMOUNT (tokens burned)"
      );

      const mintInfo = await getMint(
        connection,
        walnMint,
        "confirmed",
        TOKEN_2022_PROGRAM_ID
      );
      assert.equal(
        mintInfo.supply.toString(),
        configAfter.totalMintedWaln.sub(configAfter.totalBurned).toString(),
        "on-chain supply equals total_minted - total_burned after execute"
      );

      try {
        await program.account.bridgeOrder.fetch(findOrderPda(orderId));
        assert.fail("order PDA should be closed");
      } catch (e: any) {
        assert.ok(e, "order PDA no longer exists");
      }

      const senderLamportsAfter = await connection.getBalance(executeUser.publicKey, "confirmed");
      assert.isTrue(
        senderLamportsAfter > senderLamportsBefore,
        "sender received rent refund when order was closed"
      );
    });
  });

  describe("cancel_order", () => {
    let cancelUser: Keypair;
    let cancelUserAta: PublicKey;
    let ataLivenessUser: Keypair;
    let ataLivenessUserAta: PublicKey;
    let activeAuthority: Keypair;
    let orderId: BN;
    let ataLivenessOrderId: BN;

    const BRIDGE_AMOUNT = new BN(1_000_000);

    before(async () => {
      cancelUser = Keypair.generate();
      ataLivenessUser = Keypair.generate();
      await Promise.all([
        airdrop(connection, cancelUser.publicKey, 10),
        airdrop(connection, ataLivenessUser.publicKey, 10),
      ]);

      activeAuthority = await getActiveAuthority();

      cancelUserAta = await createAssociatedTokenAccount(
        connection,
        cancelUser,
        walnMint,
        cancelUser.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      ataLivenessUserAta = await createAssociatedTokenAccount(
        connection,
        ataLivenessUser,
        walnMint,
        ataLivenessUser.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      await mintViaRedeemVoucher(cancelUser, cancelUser.publicKey, cancelUserAta, BRIDGE_AMOUNT);
      await mintViaRedeemVoucher(ataLivenessUser, ataLivenessUser.publicKey, ataLivenessUserAta, BRIDGE_AMOUNT);

      await createAttestationViaCredentialSigner(cancelUser, TEST_SESSION_3);
      await createAttestationViaCredentialSigner(ataLivenessUser, TEST_SESSION_4);

      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      orderId = configBefore.nextOrderId;

      const hookAccountsCancel = await buildHookAccounts(connection, cancelUser.publicKey, walnMint);
      await program.methods
        .bridge(BRIDGE_AMOUNT, Array.from(Buffer.alloc(16).fill(0xef)))
        .accountsPartial({
          user: cancelUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .remainingAccounts(hookAccountsCancel)
        .signers([cancelUser])
        .rpc();

      ataLivenessOrderId = orderId.addn(1);

      const hookAccountsAta = await buildHookAccounts(connection, ataLivenessUser.publicKey, walnMint);
      await program.methods
        .bridge(BRIDGE_AMOUNT, Array.from(Buffer.alloc(16).fill(0xef)))
        .accountsPartial({
          user: ataLivenessUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .remainingAccounts(hookAccountsAta)
        .signers([ataLivenessUser])
        .rpc();
    });

    it("fails when called by a non-bridge-authority signer", async () => {
      try {
        await program.methods
          .cancelOrder(orderId)
          .accountsPartial({
            bridgeAuthority: outsider.publicKey,
            walnMint,
            sender: cancelUser.publicKey,
            senderTokenAccount: cancelUserAta,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          })
          .signers([outsider])
          .rpc();
        assert.fail("should have thrown");
      } catch (e: any) {
        expect(e.error?.errorCode?.code).to.equal("NotBridgeAuthority");
      }
    });

    it("returns wALN to sender, closes order PDA, refunds rent to sender", async () => {
      const userBalBefore = (
        await getAccount(connection, cancelUserAta, "confirmed", TOKEN_2022_PROGRAM_ID)
      ).amount;
      const senderLamportsBefore = await connection.getBalance(cancelUser.publicKey, "confirmed");

      const hookAccountsCancel = await buildHookAccounts(connection, mintAuthorityPda, walnMint);
      const sig = await program.methods
        .cancelOrder(orderId)
        .accountsPartial({
          bridgeAuthority: activeAuthority.publicKey,
          walnMint,
          sender: cancelUser.publicKey,
          senderTokenAccount: cancelUserAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .remainingAccounts(hookAccountsCancel)
        .signers([activeAuthority])
        .rpc();
      await connection.confirmTransaction(sig, "confirmed");

      const userBalAfter = (
        await getAccount(connection, cancelUserAta, "confirmed", TOKEN_2022_PROGRAM_ID)
      ).amount;
      assert.equal(
        (userBalAfter - userBalBefore).toString(),
        BRIDGE_AMOUNT.toString(),
        "user received BRIDGE_AMOUNT back"
      );

      try {
        await program.account.bridgeOrder.fetch(findOrderPda(orderId));
        assert.fail("order PDA should be closed");
      } catch (e: any) {
        assert.ok(e, "order PDA no longer exists");
      }

      const senderLamportsAfter = await connection.getBalance(cancelUser.publicKey, "confirmed");
      assert.isTrue(
        senderLamportsAfter > senderLamportsBefore,
        "sender received rent refund when order was closed"
      );
    });

    it("ATA liveness: recreates closed sender ATA via init_if_needed and still returns tokens", async () => {
      const ataBalBefore = (
        await getAccount(connection, ataLivenessUserAta, "confirmed", TOKEN_2022_PROGRAM_ID)
      ).amount;
      assert.equal(ataBalBefore.toString(), "0", "ataLivenessUser bridged all tokens; ATA must be empty");

      const closeSig = await closeAccount(
        connection,
        ataLivenessUser,
        ataLivenessUserAta,
        ataLivenessUser.publicKey,
        ataLivenessUser,
        undefined,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );
      await connection.confirmTransaction(closeSig, "confirmed");

      let ataExists = true;
      try {
        await getAccount(connection, ataLivenessUserAta, "confirmed", TOKEN_2022_PROGRAM_ID);
      } catch {
        ataExists = false;
      }
      assert.isFalse(ataExists, "ATA must be closed before cancel");

      const hookAccountsAtaCancel = await buildHookAccounts(connection, mintAuthorityPda, walnMint);
      const sig = await program.methods
        .cancelOrder(ataLivenessOrderId)
        .accountsPartial({
          bridgeAuthority: activeAuthority.publicKey,
          walnMint,
          sender: ataLivenessUser.publicKey,
          senderTokenAccount: ataLivenessUserAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .remainingAccounts(hookAccountsAtaCancel)
        .signers([activeAuthority])
        .rpc();
      await connection.confirmTransaction(sig, "confirmed");

      const userBalAfter = (
        await getAccount(connection, ataLivenessUserAta, "confirmed", TOKEN_2022_PROGRAM_ID)
      ).amount;
      assert.equal(
        userBalAfter.toString(),
        BRIDGE_AMOUNT.toString(),
        "ATA recreated and tokens returned despite prior closure"
      );

      try {
        await program.account.bridgeOrder.fetch(findOrderPda(ataLivenessOrderId));
        assert.fail("order PDA should be closed");
      } catch (e: any) {
        assert.ok(e, "order PDA closed after cancel");
      }
    });

    it("total_burned is unchanged after cancel_order", async () => {
      const tbUser = Keypair.generate();
      await airdrop(connection, tbUser.publicKey, 10);

      const tbAta = await createAssociatedTokenAccount(
        connection,
        tbUser,
        walnMint,
        tbUser.publicKey,
        undefined,
        TOKEN_2022_PROGRAM_ID
      );

      const tbAmount = new BN(2_000_000);

      await mintViaRedeemVoucher(tbUser, tbUser.publicKey, tbAta, tbAmount);

      await createAttestationViaCredentialSigner(tbUser, TEST_SESSION_5);

      const configBeforeBridge = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const tbOrderId = configBeforeBridge.nextOrderId;

      const hookAccountsTb = await buildHookAccounts(connection, tbUser.publicKey, walnMint);
      await program.methods
        .bridge(tbAmount, Array.from(Buffer.alloc(16).fill(0xaa)))
        .accountsPartial({
          user: tbUser.publicKey,
          walnMint,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .remainingAccounts(hookAccountsTb)
        .signers([tbUser])
        .rpc();

      const configBefore = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      const totalBurnedBefore = configBefore.totalBurned;

      const hookAccountsTbCancel = await buildHookAccounts(connection, mintAuthorityPda, walnMint);
      await program.methods
        .cancelOrder(tbOrderId)
        .accountsPartial({
          bridgeAuthority: activeAuthority.publicKey,
          walnMint,
          sender: tbUser.publicKey,
          senderTokenAccount: tbAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .remainingAccounts(hookAccountsTbCancel)
        .signers([activeAuthority])
        .rpc();

      const configAfter = await program.account.bridgeConfig.fetch(bridgeConfigPda);
      assert.equal(
        configAfter.totalBurned.toString(),
        totalBurnedBefore.toString(),
        "total_burned must not change after cancel_order"
      );
    });
  });
});
