/**
 * Minimal client for a local Ollama server (https://ollama.com). PeaK only ever talks to
 * the address the user configured — by default the machine it runs on — so the monthly
 * review keeps the app's "nothing leaves your Mac" promise.
 */
export const DEFAULT_OLLAMA_URL = "http://localhost:11434";
export const SUGGESTED_MODEL = "qwen2.5:7b";

export type OllamaStatus = { ok: true; models: string[] } | { ok: false; reason: string };

/** Is Ollama reachable, and which models has it pulled? Never throws. */
export async function ollamaStatus(baseUrl: string, timeoutMs = 2500): Promise<OllamaStatus> {
  try {
    const res = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
    if (!res.ok) return { ok: false, reason: `Ollama answered HTTP ${res.status} at ${baseUrl}` };
    const j = (await res.json()) as { models?: { name: string }[] };
    return { ok: true, models: (j.models ?? []).map((m) => m.name) };
  } catch {
    return { ok: false, reason: `Ollama isn't running at ${baseUrl}` };
  }
}

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

/** One non-streaming chat completion. Errors are rewritten into something the user can act on. */
export async function ollamaChat(
  baseUrl: string,
  model: string,
  messages: ChatMessage[],
  // A 7B model on Apple Silicon takes 2–4 minutes for a review of a real portfolio, and
  // longer from cold while the weights load, so the ceiling is generous.
  { temperature = 0.2, timeoutMs = 420_000 }: { temperature?: number; timeoutMs?: number } = {},
): Promise<{ content: string; durationMs: number }> {
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, stream: false, keep_alive: "10m", options: { temperature, num_ctx: 8192 } }),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    throw new Error(
      timedOut
        ? `The model didn't answer within ${Math.round(timeoutMs / 60_000)} minutes.` +
          (model === SUGGESTED_MODEL
            ? " It may have been loading from cold — try again, and if it keeps timing out pick a smaller model in Settings."
            : ` A smaller model such as ${SUGGESTED_MODEL} usually answers faster.`)
        : `Ollama isn't running at ${baseUrl}. Open the Ollama app (or run "ollama serve") and try again.`,
    );
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = ((await res.json()) as { error?: string }).error ?? "";
    } catch {
      /* no body */
    }
    if (res.status === 404 || /not found/i.test(detail)) throw new Error(`The model "${model}" isn't available in Ollama. Pull it first: ollama pull ${model}`);
    throw new Error(`Ollama returned HTTP ${res.status}${detail ? `: ${detail}` : ""}.`);
  }
  const j = (await res.json()) as { message?: { content?: string } };
  const content = j.message?.content?.trim() ?? "";
  if (!content) throw new Error("The model returned an empty answer. Try again, or pick a different model in Settings.");
  return { content, durationMs: Date.now() - started };
}
