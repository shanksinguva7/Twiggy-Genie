import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { generateText, LanguageModel } from "ai";
import type { Config } from "../config";

export type GenieModel = {
  model: LanguageModel;
  // e.g. "google:gemini-3.5-flash-lite", recorded on every assistant message.
  modelId: string;
  providerOptions?: Parameters<typeof generateText>[0]["providerOptions"];
};

// The LLM behind Genie, from GENIE_PROVIDER, GENIE_MODEL and GENIE_THINKING_LEVEL.
// Undefined when no key is set: the app still runs and Genie's chat answers 503.
export function createGenieModel(
  config: Pick<Config, "GENIE_PROVIDER" | "GENIE_MODEL" | "GENIE_THINKING_LEVEL" | "GEMINI_API_KEY">,
): GenieModel | undefined {
  switch (config.GENIE_PROVIDER) {
    case "google":
      if (!config.GEMINI_API_KEY) return undefined;
      return {
        model: createGoogleGenerativeAI({ apiKey: config.GEMINI_API_KEY })(config.GENIE_MODEL),
        modelId: `google:${config.GENIE_MODEL}${config.GENIE_THINKING_LEVEL ? `/${config.GENIE_THINKING_LEVEL}` : ""}`,
        ...(config.GENIE_THINKING_LEVEL && { providerOptions: { google: { thinkingConfig: { thinkingLevel: config.GENIE_THINKING_LEVEL } } } }),
      };
  }
}
