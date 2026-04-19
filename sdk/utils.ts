import {
  AccountMeta,
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Ed25519Program,
} from "@solana/web3.js";
import {
  addExtraAccountMetasForExecute,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getTransferHook,
  TOKEN_2022_PROGRAM_ID,
  unpackMint,
} from "@solana/spl-token";

export async function buildHookAccounts(
  connection: Connection,
  owner: PublicKey,
  mintAddress: PublicKey
): Promise<AccountMeta[]> {
  const mintAccountInfo = await connection.getAccountInfo(mintAddress);
  if (!mintAccountInfo) throw new Error("mint not found");

  if (!mintAccountInfo.owner.equals(TOKEN_2022_PROGRAM_ID)) return [];

  const mintState = unpackMint(mintAddress, mintAccountInfo, mintAccountInfo.owner);
  const transferHook = getTransferHook(mintState);
  if (!transferHook || transferHook.programId.equals(PublicKey.default)) return [];

  const instruction = createTransferCheckedInstruction(
    PublicKey.default,
    mintAddress,
    PublicKey.default,
    owner,
    BigInt(0),
    mintState.decimals,
    [],
    mintAccountInfo.owner
  );
  await addExtraAccountMetasForExecute(
    connection,
    instruction,
    transferHook.programId,
    PublicKey.default,
    mintAddress,
    PublicKey.default,
    owner,
    BigInt(0)
  );

  const hookAccounts = instruction.keys.slice(4);
  if (hookAccounts.length === 0) {
    hookAccounts.push({
      pubkey: transferHook.programId,
      isSigner: false,
      isWritable: false,
    });
  }
  return hookAccounts;
}

const VOUCHER_SEED = Buffer.from("voucher");
const VOUCHER_MESSAGE_PREFIX = Buffer.from("WALN_VOUCHER_V1");

export function buildVoucherMessage(
  amount: bigint,
  recipient: PublicKey,
  voucherId: bigint,
  ttl: bigint
): Buffer {
  const amountBuf = Buffer.alloc(8);
  amountBuf.writeBigUInt64LE(amount);
  const voucherIdBuf = Buffer.alloc(8);
  voucherIdBuf.writeBigUInt64LE(voucherId);
  const ttlBuf = Buffer.alloc(8);
  ttlBuf.writeBigInt64LE(ttl);
  return Buffer.concat([VOUCHER_MESSAGE_PREFIX, amountBuf, recipient.toBuffer(), voucherIdBuf, ttlBuf]);
}

export function findVoucherPda(programId: PublicKey, voucherId: bigint): PublicKey {
  const voucherIdBuf = Buffer.alloc(8);
  voucherIdBuf.writeBigUInt64LE(voucherId);
  const [pda] = PublicKey.findProgramAddressSync([VOUCHER_SEED, voucherIdBuf], programId);
  return pda;
}

export interface RedeemVoucherParams {
  programId: PublicKey;
  payer: PublicKey;
  walnMint: PublicKey;
  recipient: PublicKey;
  amount: bigint;
  voucherId: bigint;
  ttl: bigint;
  framePublicKey: PublicKey;
  frameSignature: Uint8Array;
  redeemInstruction: TransactionInstruction;
}

export function buildRedeemVoucherTx(params: RedeemVoucherParams): Transaction {
  const {
    payer,
    recipient,
    walnMint,
    amount,
    voucherId,
    ttl,
    framePublicKey,
    frameSignature,
    redeemInstruction,
  } = params;

  const message = buildVoucherMessage(amount, recipient, voucherId, ttl);

  const ed25519Ix = Ed25519Program.createInstructionWithPublicKey({
    publicKey: framePublicKey.toBuffer(),
    message,
    signature: Buffer.from(frameSignature),
  });

  const tx = new Transaction().add(ed25519Ix, redeemInstruction);
  tx.feePayer = payer;
  return tx;
}
