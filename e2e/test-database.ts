import { requireLocalTestDatabase } from "../prisma/postgres-config";

requireLocalTestDatabase(process.env.DATABASE_URL);
