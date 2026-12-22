import type { ProviderAdapter } from "./types.js";
import { groqAdapter } from "./groq.js";
import { openrouterAdapter } from "./openrouter.js";
import { geminiAdapter } from "./gemini.js";

export const adapterRegistry: Record<ProviderAdapter["provider"], ProviderAdapter> = {
  groq: groqAdapter,
  openrouter: openrouterAdapter,
  gemini: geminiAdapter,
};
