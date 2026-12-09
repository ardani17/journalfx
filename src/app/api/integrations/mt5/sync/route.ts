import { requireUser } from "@/server/auth";
import { mt5Sync, mt5SyncStatus } from "@/server/services/mt5-sync";
import { handleRouteError, ok, privateNoStore } from "@/lib/api";
import { mt5RequestSignal, readMt5Upload, withMt5Upload } from "@/server/mt5-report";

export async function GET() {
  try {
    const user = await requireUser();
    return privateNoStore(ok(await mt5SyncStatus(user.id)));
  } catch (e) {
    return handleRouteError(e);
  }
}

export async function POST(req: Request) {
  try {
    const user = await requireUser();
    return await withMt5Upload(user.id, async () => {
      const signal = mt5RequestSignal(req);
      const { accountId, bytes, decisions } = await readMt5Upload(req, signal);
      return privateNoStore(ok(await mt5Sync(user.id, accountId, bytes, req, decisions, signal)));
    });
  } catch (e) {
    return handleRouteError(e);
  }
}
