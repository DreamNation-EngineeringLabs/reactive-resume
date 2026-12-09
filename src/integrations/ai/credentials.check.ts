// Run: pnpm exec tsx --test src/integrations/ai/credentials.check.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { keyForProvider, resolveAICredentials } from "./credentials";

const SERVER = { apiKey: "server-key", model: "gpt-4o", baseURL: "https://api.openai.com/v1" };
const SERVER_CREDENTIALS = {
	provider: "openai",
	model: "gpt-4o",
	apiKey: "server-key",
	baseURL: "https://api.openai.com/v1",
};

test("a caller without a key cannot send the server key to their own URL", () => {
	const credentials = resolveAICredentials({ baseURL: "https://attacker.example/v1" }, SERVER);

	assert.deepEqual(credentials, SERVER_CREDENTIALS);
});

test("a caller without a key cannot pick the provider or model the server key is used with", () => {
	const credentials = resolveAICredentials(
		{ provider: "anthropic", model: "claude-opus", baseURL: "https://attacker.example" },
		SERVER,
	);

	assert.deepEqual(credentials, SERVER_CREDENTIALS);
});

test("a blank caller key counts as no key", () => {
	const credentials = resolveAICredentials({ apiKey: "   ", baseURL: "https://attacker.example/v1" }, SERVER);

	assert.deepEqual(credentials, SERVER_CREDENTIALS);
});

test("a caller with their own key keeps their provider, model and endpoint", () => {
	const credentials = resolveAICredentials(
		{ provider: "anthropic", model: "claude-sonnet", apiKey: "caller-key", baseURL: "https://proxy.example" },
		SERVER,
	);

	assert.deepEqual(credentials, {
		provider: "anthropic",
		model: "claude-sonnet",
		apiKey: "caller-key",
		baseURL: "https://proxy.example",
	});
});

test("a caller key never comes back with the server key or the server URL", () => {
	const credentials = resolveAICredentials({ apiKey: "caller-key" }, SERVER);

	assert.equal(credentials?.apiKey, "caller-key");
	assert.equal(credentials?.baseURL, "", "an empty baseURL means the provider's own endpoint");
});

test("no caller key and no server key gives nothing", () => {
	assert.equal(
		resolveAICredentials({ baseURL: "https://attacker.example/v1" }, { ...SERVER, apiKey: undefined }),
		null,
	);
	assert.equal(resolveAICredentials(undefined, { ...SERVER, apiKey: undefined }), null);
});

test("no input at all uses the server settings", () => {
	assert.deepEqual(resolveAICredentials(undefined, SERVER), SERVER_CREDENTIALS);
});

test("a provider that needs a key gets null instead of an SDK fallback to process.env", () => {
	for (const provider of ["openai", "anthropic", "gemini", "vercel-ai-gateway"] as const) {
		assert.equal(keyForProvider(provider, undefined), null, provider);
		assert.equal(keyForProvider(provider, ""), null, provider);
		assert.equal(keyForProvider(provider, "  "), null, provider);
	}
});

test("Ollama may run without a key, and still gets a string so the SDK reads nothing from process.env", () => {
	assert.equal(keyForProvider("ollama", undefined), "");
});

test("a given key is passed on, trimmed", () => {
	assert.equal(keyForProvider("openai", " caller-key "), "caller-key");
});
