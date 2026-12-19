/**
 * Model Configs — Re-exports from shared package
 *
 * All model data lives in obsidian-llm-shared.
 * This file provides backward-compatible aliases for this plugin's existing imports.
 */

import {
  AI_PROVIDERS,
  type ModelConfig,
  getModelsByProvider,
  getModelConfig,
  isReasoningModel,
  getEffectiveMaxTokens,
  getThinkingConfig,
} from 'obsidian-llm-shared';

// Re-export shared types/functions under names this plugin already uses
export type CompletionModelConfig = ModelConfig;

export const getCompletionModelsByProvider = getModelsByProvider;
export const getCompletionModelConfig = getModelConfig;

export {
  isReasoningModel,
  getEffectiveMaxTokens,
  getThinkingConfig,
};

export const DEFAULT_COMPLETION_MODELS = {
  openai: AI_PROVIDERS.openai.defaultModel,
  gemini: AI_PROVIDERS.gemini.defaultModel,
  anthropic: AI_PROVIDERS.claude.defaultModel,
};
