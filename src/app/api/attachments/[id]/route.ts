import { requireUser } from "@/server/auth";
import { deleteAttachment, readAttachment } from "@/server/services/attachments";
import { handleRouteError } from "@/lib/api";

/** Private file serving — ownership verified per request; never static. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await params;
    const { body, mimeType, fileName } = await readAttachment(user.id, id, {
      signal: req.signal,
      metadataOnly: req.method === "HEAD",
    });
    return new Response(body, {
      headers: {
        "content-type": mimeType,
        "content-disposition": `inline; filename="${encodeURIComponent(fileName)}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (e) {
    return handleRouteError(e);
  }
}

export const HEAD = GET;

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await params;
    await deleteAttachment(user.id, id, req);
    return Response.json({ ok: true, data: null });
  } catch (e) {
    return handleRouteError(e);
  }
}
