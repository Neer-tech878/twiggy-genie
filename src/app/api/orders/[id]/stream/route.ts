import { AuthError, requireUserFromRequest } from "@/lib/auth";
import { CommerceError, trackOrder } from "@/lib/commerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * G3: Live order status pushed over Server-Sent Events (SSE).
 * Safely closes after DELIVERED/CANCELLED or 90 seconds (serverless-friendly).
 */
export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  let user;
  try {
    user = await requireUserFromRequest(req);
  } catch (err) {
    const status = err instanceof AuthError ? err.status : 401;
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const { id } = await context.params;
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };

      const pollOnce = async () => {
        try {
          const order = await trackOrder(user, id);
          send("order", order);
          if (order.status === "DELIVERED" || order.status === "CANCELLED") {
            if (timer) clearInterval(timer);
            closed = true;
            controller.close();
          }
        } catch (err) {
          const code = err instanceof CommerceError ? err.code : "ERROR";
          const msg = err instanceof Error ? err.message : "Failed to track order";
          send("error", { code, message: msg });
          if (timer) clearInterval(timer);
          closed = true;
          controller.close();
        }
      };

      await pollOnce();

      const started = Date.now();
      timer = setInterval(() => {
        if (closed || Date.now() - started > 90_000) {
          if (timer) clearInterval(timer);
          if (!closed) {
            closed = true;
            controller.close();
          }
          return;
        }
        void pollOnce();
      }, 3000);
    },
    cancel() {
      closed = true;
      if (timer) clearInterval(timer);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
