import { chatCompletionsModel } from "@future-agi/omega-core";
import type { OmegaModelPrice } from "@future-agi/omega-core";

export function nightModel(opts: { baseUrl: string; model: string; apiKey: string; id?: string }) {
  return chatCompletionsModel({ id: opts.id ?? "night-model", baseUrl: opts.baseUrl, model: opts.model, apiKey: opts.apiKey });
}

const price = (inputPerMillionUsd: number, outputPerMillionUsd: number): OmegaModelPrice => ({ inputPerMillionUsd, outputPerMillionUsd });

/** USD per million tokens, by model name. */
export const PRICE_TABLE: Record<string, OmegaModelPrice> = {
  "anthropic/claude-haiku-5.5": price(0.1, 0.5),
  "anthropic/claude-sonnet-5.5": price(2, 10),
  "deepseek/deepseek-v4.1-flash-1214": price(0.13, 0.62),
};

/** Omega's spend ledger looks prices up by provider id, so re-key the entry for `model` under the provider's id. */
export function priceTableFor(providerId: string, model: string): Record<string, OmegaModelPrice> {
  const found = PRICE_TABLE[model];
  if (found === undefined) throw new Error(`no price for model ${model}`);
  return { [providerId]: found };
}
