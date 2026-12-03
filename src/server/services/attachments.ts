import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/server/db";
import { ApiError } from "@/lib/api";
import { audit } from "@/server/audit";

/**
 * Private screenshot storage (filesystem under UPLOAD_DIR, gitignored).
 * Files are NEVER served statically — only through /api/attachments/[id]
 * after session + ownership verification. (S3/MinIO adapter can be added
 * behind the same interface for production.)
 */

const ALLOWED = new Map<string, string>([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
]);
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILENAME_BYTES = 255;
const ACCOUNT_STORAGE_BYTES = 256 * 1024 * 1024;
const TOTAL_STORAGE_BYTES = 2 * 1024 * 1024 * 1024;
const ACCOUNT_ATTACHMENT_LIMIT = 2000;
const TOTAL_ATTACHMENT_LIMIT = 20_000;

async function lockAttachmentStorage(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('attachment-storage', 0))`;
}

function uploadRoot(): string {
  const dir = process.env.UPLOAD_DIR ?? "./uploads";
  // Attachments are runtime data stored outside the build output.
  return path.isAbsolute(dir) ? dir : path.join(/* turbopackIgnore: true */ process.cwd(), dir);
}

async function removeAttachmentFile(filePath: string) {
  try {
    await unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function removeEmptyAttachmentDir(dirPath: string) {
  try {
    await rmdir(dirPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") {
      console.error("[attachments] empty directory cleanup failed:", error);
    }
  }
}

export async function requireAttachmentTrade(userId: string, tradeId: string, db: Prisma.TransactionClient = prisma) {
  const trade = await db.trade.findFirst({ where: { id: tradeId, userId }, select: { id: true } });
  if (!trade) throw new ApiError(404, "Transaksi tidak ditemukan");
}

export async function uploadAttachment(
  userId: string,
  tradeId: string,
  file: File,
  kind: "BEFORE" | "ENTRY" | "DURING" | "EXIT",
  req?: Request,
) {
  const ext = ALLOWED.get(file.type);
  if (!ext) throw new ApiError(400, "Hanya PNG, JPEG, atau WebP yang diizinkan");
  if (file.size === 0) throw new ApiError(400, "File lampiran kosong");
  if (file.size > MAX_BYTES) throw new ApiError(400, "Ukuran file maksimal 5 MB");
  if (Buffer.byteLength(file.name) > MAX_FILENAME_BYTES) throw new ApiError(400, "Nama file maksimal 255 byte");

  const buf = Buffer.from(await file.arrayBuffer());
  const id = randomUUID();
  const relDir = path.join("trade-attachments", tradeId);
  const absDir = path.join(uploadRoot(), relDir);
  const fileName = `${id}.${ext}`;
  const absPath = path.join(absDir, fileName);
  const storagePath = path.posix.join(relDir.split(path.sep).join("/"), fileName);

  let fileWriteStarted = false;
  const row = await prisma.$transaction(async (tx) => {
    await lockAttachmentStorage(tx);
    await requireAttachmentTrade(userId, tradeId, tx);
    const totals = { _sum: { sizeBytes: true }, _count: true } as const;
    const account = await tx.tradeAttachment.aggregate({ ...totals, where: { trade: { userId } } });
    if (account._count >= ACCOUNT_ATTACHMENT_LIMIT || (account._sum.sizeBytes ?? 0) + buf.byteLength > ACCOUNT_STORAGE_BYTES) {
      throw new ApiError(409, "Penyimpanan lampiran akun penuh. Hapus lampiran lama untuk melanjutkan.");
    }
    const all = await tx.tradeAttachment.aggregate(totals);
    if (all._count >= TOTAL_ATTACHMENT_LIMIT || (all._sum.sizeBytes ?? 0) + buf.byteLength > TOTAL_STORAGE_BYTES) {
      throw new ApiError(503, "Penyimpanan lampiran penuh.");
    }
    const attachment = await tx.tradeAttachment.create({
      data: { id, tradeId, kind, fileName: file.name || fileName, mimeType: file.type, sizeBytes: buf.byteLength, storagePath },
    });
    await mkdir(absDir, { recursive: true });
    fileWriteStarted = true;
    await writeFile(absPath, buf, { flag: "wx" });
    return attachment;
  }).catch(async (error) => {
    if (fileWriteStarted && (error as NodeJS.ErrnoException).code !== "EEXIST") {
      try {
        await prisma.$transaction(async (tx) => {
          await lockAttachmentStorage(tx);
          const saved = await tx.tradeAttachment.findUnique({ where: { id }, select: { id: true } });
          if (!saved) {
            await removeAttachmentFile(absPath);
            await removeEmptyAttachmentDir(absDir);
          }
        });
      } catch (cleanupError) {
        console.error("[attachments] upload cleanup failed:", cleanupError);
      }
    }
    throw error;
  });
  await audit({ userId, action: "create", entity: "TradeAttachment", entityId: row.id, after: { tradeId, kind, size: buf.byteLength, sha256: createHash("sha256").update(buf).digest("hex").slice(0, 16) }, req });
  return row;
}

export function displayAttachmentName(fileName: string, storagePath: string) {
  return Buffer.byteLength(fileName) <= MAX_FILENAME_BYTES ? fileName : path.basename(storagePath);
}

export async function readAttachment(
  userId: string,
  attachmentId: string,
  { signal, metadataOnly = false }: { signal?: AbortSignal; metadataOnly?: boolean } = {},
) {
  const row = await prisma.tradeAttachment.findFirst({
    where: { id: attachmentId, deleteRequestedAt: null, trade: { userId } },
  });
  if (!row) throw new ApiError(404, "Lampiran tidak ditemukan");
  const absPath = path.join(uploadRoot(), row.storagePath);
  const highWaterMark = 64 * 1024;
  const { mimeType } = row;
  const fileName = displayAttachmentName(row.fileName, row.storagePath);
  try {
    if (metadataOnly) {
      if (!(await stat(absPath)).isFile()) throw new ApiError(404, "Lampiran tidak ditemukan");
      return { body: null, mimeType, fileName };
    }
    const file = await open(absPath, "r");
    const stream = file.createReadStream({ highWaterMark });
    if (signal) addAbortSignal(signal, stream);
    const body = Readable.toWeb(stream, {
      strategy: { highWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
    }) as ReadableStream<Uint8Array>;
    return { body, mimeType, fileName };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ApiError(404, "Lampiran tidak ditemukan");
    throw error;
  }
}

export async function deleteAttachment(userId: string, attachmentId: string, req?: Request) {
  const owner = { id: attachmentId, trade: { userId } };
  const { count: marked } = await prisma.tradeAttachment.updateMany({
    where: { ...owner, deleteRequestedAt: null },
    data: { deleteRequestedAt: new Date() },
  });
  if (!marked && !await prisma.tradeAttachment.findFirst({ where: owner, select: { id: true } })) {
    throw new ApiError(404, "Lampiran tidak ditemukan");
  }

  // Keep pending rows in the quota until the file has actually been removed.
  const removed = await prisma.$transaction(async (tx) => {
    await lockAttachmentStorage(tx);
    const pending = { ...owner, deleteRequestedAt: { not: null } };
    const attachment = await tx.tradeAttachment.findFirst({
      where: pending,
      select: { storagePath: true },
    });
    if (!attachment) return false;
    const filePath = path.join(uploadRoot(), attachment.storagePath);
    try {
      await removeAttachmentFile(filePath);
      await removeEmptyAttachmentDir(path.dirname(filePath));
    } catch (error) {
      console.error("[attachments] file removal failed:", error);
      throw new ApiError(503, "Lampiran belum bisa dihapus. Coba lagi sebentar.");
    }
    const { count } = await tx.tradeAttachment.deleteMany({ where: pending });
    return count > 0;
  });
  if (removed) await audit({ userId, action: "delete", entity: "TradeAttachment", entityId: attachmentId, req });
}
