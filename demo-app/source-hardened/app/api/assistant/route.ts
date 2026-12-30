// Illustrative source for the Northgate Notes demo, hardened version.
import { streamText } from "ai";
import { openai } from "@ai-sdk/openai";
import { auth } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user) return new Response("Sign in required", { status: 401 });

  const { ok } = await rateLimit(session.user.id);
  if (!ok) return new Response("Too many requests", { status: 429 });

  const { prompt } = await req.json();
  const result = streamText({
    model: openai("gpt-4o-mini"),
    prompt,
    maxOutputTokens: 600,
  });
  return result.toTextStreamResponse();
}
