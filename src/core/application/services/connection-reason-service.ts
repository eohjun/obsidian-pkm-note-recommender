/**
 * ConnectionReasonService
 *
 * Generates connection classifications and reasons using LLM.
 * Manages caching to avoid redundant API calls.
 */

import type { Plugin } from 'obsidian';
import type {
  ILLMProvider,
  TextCompletionRequest,
} from '../../domain/interfaces/llm-provider.interface.js';
import { ConnectionClassification, type ConnectionClassificationType } from '../../domain/value-objects/connection-classification.js';

export interface ConnectionReasonResult {
  classification: ConnectionClassificationType;
  reason: string;
}

interface CachedReason {
  sourceNoteId: string;
  targetNoteId: string;
  inputHash: string;
  result: ConnectionReasonResult;
  createdAt: string; // ISO string for serialization
}

const CLASSIFICATION_PROMPT = `당신은 Zettelkasten PKM 시스템의 연결 분류 전문가입니다.

두 노트 사이의 관계를 분석하고 다음 중 하나로 분류하세요:
- 상위 맥락: 대상 노트가 소스 노트의 더 큰 프레임워크나 배경을 제공
- 보충 설명: 대상 노트가 소스 노트의 특정 측면을 보충하거나 확장
- 적용 사례: 대상 노트가 소스 노트 개념의 실제 적용 예시
- 비판 관점: 대상 노트가 소스 노트의 핵심 주장이나 개념 자체에 대한 반론, 한계, 또는 대립되는 시각을 제시 (주의: 두 노트가 함께 제3의 개념을 비판하는 경우는 '비판 관점'이 아니라 '보충 설명'이나 '상위 맥락'임)
- 연결 직관: 표면적 관계는 적지만 깊은 구조적 유사성이나 직관적 연결 존재

중요: '비판 관점'은 대상 노트가 소스 노트를 직접 비판할 때만 해당됩니다.
예시:
- 소스: "낙관 편향" + 대상: "우울한 현실주의" → 비판 관점 ✓ (낙관 편향의 역설/한계를 보여줌)
- 소스: "후회 회피" + 대상: "합리적 선택 이론의 한계" → 보충 설명 ✓ (둘 다 합리적 선택 이론을 비판하는 같은 편)

응답 형식 (반드시 JSON만 출력):
{"classification": "분류명", "reason": "1-2문장의 연결 사유 설명"}

소스 노트 (현재 작업 중인 노트):
제목: {{sourceTitle}}
내용: {{sourceContent}}

대상 노트 (추천된 노트):
제목: {{targetTitle}}
내용: {{targetContent}}`;

const CACHE_KEY = 'connection-reasons-cache';
const CACHE_EXPIRY_DAYS = 7;

export class ConnectionReasonService {
  private provider: ILLMProvider | null = null;
  private cache: Map<string, CachedReason> = new Map();
  private pendingRequests: Map<string, Promise<ConnectionReasonResult>> = new Map();

  constructor(provider?: ILLMProvider) {
    if (provider) {
      this.provider = provider;
    }
  }

  /**
   * Set or update the LLM provider
   */
  setProvider(provider: ILLMProvider | null): void {
    this.provider = provider;
  }

  /**
   * Check if service is ready (has provider)
   */
  isReady(): boolean {
    return this.provider !== null;
  }

  private getCacheKey(sourceNoteId: string, targetNoteId: string, inputHash: string): string {
    return `${sourceNoteId}:${targetNoteId}:${inputHash}`;
  }

  private getCachedReason(key: string): ConnectionReasonResult | null {
    const cached = this.cache.get(key);

    if (cached) {
      const createdAt = new Date(cached.createdAt);
      const ageMs = Date.now() - createdAt.getTime();
      const expiryMs = CACHE_EXPIRY_DAYS * 24 * 60 * 60 * 1000;

      if (ageMs < expiryMs) {
        return cached.result;
      }
      // Expired - remove from cache
      this.cache.delete(key);
    }
    return null;
  }

  /**
   * Generate connection classification and reason using LLM
   */
  async generateConnectionReason(
    sourceNoteId: string,
    sourceTitle: string,
    sourceContent: string,
    targetNoteId: string,
    targetTitle: string,
    targetContent: string,
    isCurrent: () => boolean,
  ): Promise<ConnectionReasonResult> {
    if (!this.provider) {
      throw new Error('Connection provider unavailable');
    }

    const inputs = {
      sourceTitle, sourceContent: this.truncateContent(sourceContent, 800),
      targetTitle, targetContent: this.truncateContent(targetContent, 800),
    };
    const prompt = CLASSIFICATION_PROMPT.replace(/{{(\w+)}}/g, (_, key: keyof typeof inputs) => inputs[key]);
    // Embedding IDs can collide. Bind both cached and pending results to the model input.
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prompt));
    if (!isCurrent()) throw new Error('Superseded recommendation');
    const inputHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    const cacheKey = this.getCacheKey(sourceNoteId, targetNoteId, inputHash);
    const cached = this.getCachedReason(cacheKey);
    if (cached) {
      return cached;
    }

    // Check if request is already pending (deduplication)
    const pending = this.pendingRequests.get(cacheKey);
    if (pending) {
      return pending;
    }

    // Create new request
    const requestPromise = this.doGenerateReason(prompt)
      .then((result) => {
        if (this.pendingRequests.get(cacheKey) !== requestPromise) return result;
        this.cache.set(cacheKey, {
          sourceNoteId,
          targetNoteId,
          inputHash,
          result,
          createdAt: new Date().toISOString(),
        });
        return result;
      })
      .finally(() => {
        if (this.pendingRequests.get(cacheKey) === requestPromise) this.pendingRequests.delete(cacheKey);
      });

    this.pendingRequests.set(cacheKey, requestPromise);
    return requestPromise;
  }

  private async doGenerateReason(prompt: string): Promise<ConnectionReasonResult> {
    if (!this.provider) throw new Error('Connection provider unavailable');

    const request: TextCompletionRequest = {
      prompt,
      maxTokens: 200,
      temperature: 0.3, // Lower temperature for consistent classifications
    };

    const response = await this.provider.generateCompletion(request);
    return this.parseResponse(response.text);
  }

  private truncateContent(content: string, maxLength: number): string {
    // Remove frontmatter
    const withoutFrontmatter = content.replace(/^---[\s\S]*?---\n?/, '');

    // Remove markdown formatting
    const cleaned = withoutFrontmatter
      .replace(/^#+\s+.+$/gm, '') // Remove headings
      .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1') // Wiki links to text
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // Markdown links to text
      .replace(/[*_~`]/g, '') // Remove formatting chars
      .replace(/\n{3,}/g, '\n\n') // Normalize newlines
      .trim();

    if (cleaned.length <= maxLength) {
      return cleaned;
    }
    return cleaned.substring(0, maxLength) + '...';
  }

  private parseResponse(text: string): ConnectionReasonResult {
    const json = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
    const parsed = JSON.parse(json);
    if (!this.validResult(parsed)) throw new Error('Invalid connection reason');
    return { classification: parsed.classification, reason: parsed.reason.trim() };
  }

  private validResult(result: ConnectionReasonResult): boolean {
    if (!result || !ConnectionClassification.isValidClassificationType(result.classification) ||
        typeof result.reason !== 'string') return false;
    const reason = result.reason.trim();
    return reason.length >= 5 && reason.length <= 300 && reason !== '관련 주제로 연결됨' &&
      !/[\r\n]|\[\[|\]\(/.test(reason);
  }

  /**
   * Persist cache to storage
   */
  async saveCache(plugin: Plugin): Promise<void> {
    const cacheData = Array.from(this.cache.values());

    const existingData = (await plugin.loadData()) ?? {};
    await plugin.saveData({
      ...existingData,
      [CACHE_KEY]: cacheData,
    });
  }

  /**
   * Load cache from storage
   */
  async loadCache(plugin: Plugin): Promise<void> {
    const data = await plugin.loadData();
    const cacheData = data?.[CACHE_KEY];
    if (!Array.isArray(cacheData)) {
      return;
    }

    const expiryMs = CACHE_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
    const now = Date.now();

    for (const item of cacheData) {
      // Skip invalid items
      if (!item?.sourceNoteId || !item.targetNoteId || !item.inputHash || !this.validResult(item.result)) {
        continue;
      }

      // Skip expired items
      const createdAt = new Date(item.createdAt);
      if (now - createdAt.getTime() > expiryMs) {
        continue;
      }

      const key = this.getCacheKey(item.sourceNoteId, item.targetNoteId, item.inputHash);
      this.cache.set(key, item);
    }
  }

  /**
   * Clear all cached reasons
   */
  clearCache(): void {
    this.cache.clear();
    this.pendingRequests.clear();
  }

  /**
   * Clear cached reasons for a specific source note.
   * Used when user explicitly requests a refresh.
   */
  clearCacheForSource(sourceNoteId: string): void {
    for (const [key, cached] of this.cache) {
      if (cached.sourceNoteId === sourceNoteId) {
        this.cache.delete(key);
      }
    }
    for (const [key] of this.pendingRequests) {
      if (key.startsWith(`${sourceNoteId}:`)) {
        this.pendingRequests.delete(key);
      }
    }
  }

  /**
   * Get cache statistics
   */
  getCacheStats(): { size: number; pendingCount: number } {
    return {
      size: this.cache.size,
      pendingCount: this.pendingRequests.size,
    };
  }
}
