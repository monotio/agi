/**
 * Whether a provider accepts a key that is about to be saved. Each new key asks for one entry of
 * the provider's model list, once. Only a clear refusal keeps a key from being saved.
 */
import { getDevBaseUrl } from "../agent/llmShared.ts";
import { PROVIDER_LABEL } from "../agent/providerFailure.ts";
import type { AiSettings, AiSettingsProvider } from "./aiSettings.ts";

type KeyProvider = Exclude<AiSettingsProvider, "stub">;
type KeyAnswer = "accepted" | "refused" | "unreachable" | "unchecked";

const CHECK_MS = 8000;

function modelList(provider: KeyProvider, key: string): [string, Record<string, string>] {
  switch (provider) {
    case "anthropic":
      return [
        `${getDevBaseUrl("/api/anthropic") ?? "https://api.anthropic.com"}/v1/models?limit=1`,
        {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
      ];
    case "openai":
      return [
        `${getDevBaseUrl("/api/openai") ?? "https://api.openai.com"}/v1/models?limit=1`,
        { authorization: `Bearer ${key}` },
      ];
    case "gemini":
      return [
        `${getDevBaseUrl("/api/gemini") ?? "https://generativelanguage.googleapis.com"}/v1beta/models?pageSize=1`,
        { "x-goog-api-key": key },
      ];
  }
}

export async function checkKey(
  provider: KeyProvider,
  key: string,
  limitMs = CHECK_MS,
): Promise<KeyAnswer> {
  // A key is one run of plain characters, and a request header can hold nothing else.
  if (!/^[\x21-\x7e]+$/.test(key)) return "refused";
  const [url, headers] = modelList(provider, key);
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(limitMs) });
    if (response.ok) return "accepted";
    if (response.status === 408 || response.status === 429 || response.status >= 500)
      return "unreachable";
    const answer = await response.text();
    // A key with limited permissions can work for requests and still not list models.
    const refused =
      provider === "gemini"
        ? answer.includes("API_KEY_INVALID")
        : response.status === 401 && !/\b(scopes?|permissions?)\b/i.test(answer);
    return refused ? "refused" : "unchecked";
  } catch {
    return "unreachable";
  }
}

/** Check every key that changed: a refusal to show instead of saving, or what to say after it. */
export async function checkChangedKeys(
  before: AiSettings,
  after: AiSettings,
): Promise<{ readonly refusal: string; readonly note: string }> {
  const key = (settings: AiSettings, provider: KeyProvider) =>
    settings.profiles[provider].apiKey.trim();
  const answers = await Promise.all(
    (["openai", "anthropic", "gemini"] as const)
      .filter((provider) => key(after, provider) && key(after, provider) !== key(before, provider))
      .map(async (provider) => ({
        name: PROVIDER_LABEL[provider],
        answer: await checkKey(provider, key(after, provider)),
      })),
  );
  const refused = answers.find(({ answer }) => answer === "refused");
  const unsure = answers.flatMap(({ name, answer }) =>
    answer === "unreachable"
      ? [`${name} could not be reached, so the key was not checked.`]
      : answer === "unchecked"
        ? [`${name} did not let this key be checked.`]
        : [],
  );
  return {
    refusal: refused ? `${refused.name} did not accept this key. Copy it again and save.` : "",
    note: unsure.length ? ["Saved.", ...unsure].join(" ") : "",
  };
}
