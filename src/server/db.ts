import { createPrismaClient } from "../../prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: ReturnType<typeof createPrismaClient> };

export const prisma =
  globalForPrisma.prisma ??
  createPrismaClient(process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"]);

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
