import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { LanguageModel } from "ai";
import type { Config } from "../config";

// The LLM behind Genie, from GENIE_PROVIDER and GENIE_MODEL. Undefined when no key is set:
// the app still runs and Genie's chat answers 503.
export function createGenieModel(config: Pick<Config, "GENIE_PROVIDER" | "GENIE_MODEL" | "GEMINI_API_KEY">): LanguageModel | undefined {
  switch (config.GENIE_PROVIDER) {
    case "google":
      if (!config.GEMINI_API_KEY) return undefined;
      return createGoogleGenerativeAI({ apiKey: config.GEMINI_API_KEY })(config.GENIE_MODEL);
  }
}
