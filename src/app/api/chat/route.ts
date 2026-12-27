import { AuthError, requireUserFromRequest } from "@/lib/auth";
import {
  runGenieAgent,
  type ChatTurnMessage,
  type PendingConfirmationState,
} from "@/lib/agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let user;
  try {
    user = await requireUserFromRequest(req);
  } catch (err) {
    const status = err instanceof AuthError ? err.status : 401;
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : "Unauthorized" }),
      { status, headers: { "Content-Type": "application/json" } }
    );
  }

  let body: {
    messages?: ChatTurnMessage[];
    pendingConfirmation?: PendingConfirmationState | null;
    stream?: boolean;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) {
    return new Response(JSON.stringify({ error: "messages array is required." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (body.stream === false) {
    const result = await runGenieAgent(user, messages, body.pendingConfirmation ?? null);
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };

      try {
        const result = await runGenieAgent(user, messages, body.pendingConfirmation ?? null, {
          onToolStart: (tool, args) => emit("tool_start", { tool, args }),
          onToolEnd: (entry) => emit("tool_end", entry),
          onTextDelta: (delta) => emit("text", { delta }),
        });
        emit("done", result);
      } catch (err) {
        emit("error", {
          message: err instanceof Error ? err.message : "Genie encountered an error.",
        });
      } finally {
        controller.close();
      }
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
