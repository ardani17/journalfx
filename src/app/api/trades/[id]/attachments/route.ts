import { requireUser } from "@/server/auth";
import { requireAttachmentTrade, uploadAttachment } from "@/server/services/attachments";
import { handleRouteError, ok, ApiError, parseUploadForm } from "@/lib/api";

const KINDS = new Set(["BEFORE", "ENTRY", "DURING", "EXIT"]);
const uploadingUsers = new Set<string>();
const UPLOAD_READ_TIMEOUT_MS = 90_000;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await params;
    if (uploadingUsers.size >= 4 || uploadingUsers.has(user.id)) {
      throw new ApiError(429, "Unggahan sedang sibuk. Coba lagi sebentar.");
    }
    uploadingUsers.add(user.id);
    try {
      await requireAttachmentTrade(user.id, id);
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(UPLOAD_READ_TIMEOUT_MS)]);
      const form = await parseUploadForm(req, signal);
      const file = form.get("file");
      const kind = String(form.get("kind") ?? "ENTRY");
      if (!(file instanceof File)) throw new ApiError(400, "Field 'file' wajib berupa file");
      if (!KINDS.has(kind)) throw new ApiError(400, "Kind tidak valid");
      return ok(await uploadAttachment(user.id, id, file, kind as "BEFORE" | "ENTRY" | "DURING" | "EXIT", req), 201);
    } finally {
      uploadingUsers.delete(user.id);
    }
  } catch (e) {
    return handleRouteError(e);
  }
}
