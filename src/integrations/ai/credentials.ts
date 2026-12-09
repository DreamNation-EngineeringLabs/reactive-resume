import type z from "zod";
import type { aiProviderSchema } from "@/integrations/orpc/services/ai";

type AIProvider = z.infer<typeof aiProviderSchema>;

export type AICredentials = {
	provider: AIProvider;
	model: string;
	apiKey: string;
	baseURL: string;
};

/** The server's own AI settings, read from the environment. */
export type ServerAISettings = {
	apiKey?: string;
	model: string;
	baseURL: string;
};

/**
 * Picks the credentials for one AI call.
 *
 * - A caller who sends their own key may choose the provider, model and endpoint: the call runs on their account.
 * - Without one, the call uses the server key, and then only with the server's own OpenAI endpoint and model.
 *   Never pair the server key with anything the caller chose: the key travels in a request header, so a
 *   caller-chosen `baseURL` would receive it.
 *
 * Returns null when the caller sent no key and the server has none.
 */
export function resolveAICredentials(
	input: Partial<AICredentials> | undefined,
	server: ServerAISettings,
): AICredentials | null {
	const callerKey = input?.apiKey?.trim();

	if (callerKey) {
		return {
			provider: input?.provider ?? "openai",
			model: input?.model || server.model,
			apiKey: callerKey,
			baseURL: input?.baseURL ?? "",
		};
	}

	if (!server.apiKey) return null;

	return { provider: "openai", model: server.model, apiKey: server.apiKey, baseURL: server.baseURL };
}

/**
 * The key to hand a provider SDK, or null when the provider needs one and none was given.
 *
 * Every SDK we use fills in a missing key from `process.env` (for OpenAI, `OPENAI_API_KEY`, which holds the
 * server key). The chat route passes the caller's provider and `baseURL` straight through, so that fallback
 * would send the server key to the caller's URL. Always pass a string, never undefined. Ollama runs without a key.
 */
export function keyForProvider(provider: AIProvider, apiKey: unknown): string | null {
	const key = typeof apiKey === "string" ? apiKey.trim() : "";
	if (key) return key;

	return provider === "ollama" ? "" : null;
}
