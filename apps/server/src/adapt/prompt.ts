import { z } from "zod";
import type { AdaptationTarget } from "../db/schema.js";
import type { AdaptationStrength } from "./plan.js";

const LANGUAGE_NAME: Record<string, string> = {
  en: "English",
  es: "Spanish",
  ro: "Romanian",
};

export function languageName(language: string): string {
  return LANGUAGE_NAME[language] ?? language;
}

/** Strict-mode structured output: the rewritten passage and nothing else. */
export const ADAPTATION_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: {
    text: {
      type: "string",
      description: "The rewritten passage. Same events, same names, same language.",
    },
  },
} as const;

export const adaptationOutputSchema = z.object({
  text: z.string().trim().min(1),
});

export type AdaptationOutput = z.infer<typeof adaptationOutputSchema>;

export const ADAPTATION_PROVIDER_OPTS = { reasoning: { effort: "low" } } as const;

const STRENGTH: Record<AdaptationStrength, string> = {
  light:
    "Replace each listed word with a close synonym of similar difficulty. Leave every other word, and the shape of the sentences, as they are.",
  plain:
    "Replace each listed word with a very common, simple word. Rephrase a sentence when that is what makes the simple word fit.",
};

const TARGET: Record<AdaptationTarget, string> = {
  approximate:
    "Keep every word that is not on the list. The passage should still contain some vocabulary that is new to a learner. Do not simplify a word that is not listed.",
  lower:
    "Make the wording simpler than this passage. Shorten a sentence where you can do it without dropping an event.",
  higher:
    "Make the wording a little harder than this passage, with the same events. You may use a less common word for a listed one. Do not turn it into a literary rewrite.",
  lowest:
    "Use the smallest vocabulary that can still carry every event, the way a text for a beginner does. Short sentences. Everyday words only.",
};

export interface AdaptationPromptInput {
  language: string;
  target: AdaptationTarget;
  strength: AdaptationStrength;
  /** Lemmas the model must not keep. Never the user's known vocabulary. */
  replace: string[];
  names: string[];
  /** Short reminder of the previous chunk. Not the earlier text. */
  reminder: string | null;
  text: string;
}

/**
 * The prompt carries the chunk and the lemmas to replace. It never carries the
 * user's known vocabulary — a known list would be treated as closed, and the
 * user knows words they have never marked.
 */
export function buildAdaptationPrompt(input: AdaptationPromptInput): {
  system: string;
  user: string;
} {
  const language = languageName(input.language);
  const system = [
    `You rewrite a passage in ${language}. You do not translate.`,
    "Keep every event and every name. This is a rewording, not a summary and not a new scene.",
    "Do not add events. Do not drop a scene. Do not explain the passage.",
    STRENGTH[input.strength],
    TARGET[input.target],
    "Reply with the rewritten passage only, in the text field.",
  ].join("\n");

  const lines: string[] = [];
  if (input.names.length > 0) {
    lines.push(`Names to keep unchanged, as they appear in the passage: ${input.names.join(", ")}`);
  }
  if (input.reminder) {
    lines.push(`What just happened, for continuity only: ${input.reminder}`);
  }
  lines.push(
    `Replace these words with different words. Do not keep them: ${input.replace.join(", ")}`,
  );
  lines.push("", "Passage:", input.text);
  return { system, user: lines.join("\n") };
}
