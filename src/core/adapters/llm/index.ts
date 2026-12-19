/**
 * LLM Adapters - Public API
 *
 * Exports all LLM provider adapters and factory function.
 */

import type {
  ILLMProvider,
  LLMProviderType,
  LLMProviderConfig,
} from '../../domain/interfaces/llm-provider.interface.js';

import { OpenAIAdapter } from './openai-adapter.js';
import { GeminiAdapter } from './gemini-adapter.js';
import { AnthropicAdapter } from './anthropic-adapter.js';

// Export base class
export { BaseProvider, LLM_RETRY_OPTIONS } from './base-provider.js';

// Export adapters
export { OpenAIAdapter } from './openai-adapter.js';
export { GeminiAdapter } from './gemini-adapter.js';
export { AnthropicAdapter } from './anthropic-adapter.js';

/**
 * Provider metadata for UI display
 */
export const LLM_PROVIDERS: Record<
  LLMProviderType,
  {
    name: string;
    description: string;
    keyPrefix: string;
    keyPlaceholder: string;
    docsUrl: string;
  }
> = {
  openai: {
    name: 'OpenAI',
    description: 'GPT models and text-embedding-3 (recommended)',
    keyPrefix: 'sk-',
    keyPlaceholder: 'sk-...',
    docsUrl: 'https://platform.openai.com/api-keys',
  },
  gemini: {
    name: 'Google Gemini',
    description: 'Gemini models with generous free tier',
    keyPrefix: '',
    keyPlaceholder: 'Google API key',
    docsUrl: 'https://aistudio.google.com/apikey',
  },
  anthropic: {
    name: 'Anthropic Claude',
    description: 'Claude completions for connection reasons',
    keyPrefix: 'sk-ant-',
    keyPlaceholder: 'sk-ant-...',
    docsUrl: 'https://console.anthropic.com/settings/keys',
  },
};

/**
 * Create an LLM provider adapter based on type
 */
export function createLLMProvider(
  type: LLMProviderType,
  config: LLMProviderConfig
): ILLMProvider {
  switch (type) {
    case 'openai':
      return new OpenAIAdapter(config);
    case 'gemini':
      return new GeminiAdapter(config);
    case 'anthropic':
      return new AnthropicAdapter(config);
    default:
      throw new Error(`Unknown LLM provider type: ${type}`);
  }
}

/**
 * Get default model for a provider
 */
export function getDefaultModel(type: LLMProviderType): string {
  switch (type) {
    case 'openai':
      return 'text-embedding-3-small';
    case 'gemini':
      return 'text-embedding-004';
    case 'anthropic':
      return 'voyage-3-lite';
    default:
      return '';
  }
}

/**
 * Validate API key format (basic validation)
 */
export function validateApiKeyFormat(
  type: LLMProviderType,
  apiKey: string
): boolean {
  if (!apiKey) return false;

  switch (type) {
    case 'openai':
      return apiKey.startsWith('sk-');
    case 'gemini':
      return apiKey.trim().length > 0;
    case 'anthropic':
      return apiKey.startsWith(LLM_PROVIDERS.anthropic.keyPrefix);
    default:
      return false;
  }
}
