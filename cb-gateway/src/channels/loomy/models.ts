// Loomy 模型目录：`GET {MODEL_BASE}/desktop/models`，标准 OpenAI 兼容目录 + 额外价格/免费标记。
// **能力埋在 `capabilities` 里**（`capabilities.reasoning` / `input_modalities`），读顶层会拿到 undefined，
// 于是所有模型都被报成「不支持推理」——不报错，只是 DSH 的思考强度选择器整个不出现。
// 2.0.2 **不再下发 `reasoning_efforts`**，所以这里也不报档位表。

import type { Account, CatalogModel, ModelInfo } from '../../types.ts';
import { contextOptions } from '../../shared/model-settings.ts';
import { callModelJson } from './auth.ts';
import { normalizeModels } from './protocol.ts';
import type { RawModel } from './protocol.ts';

const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; models: RawModel[] }>();

async function fetchModels(account: Account): Promise<RawModel[]> {
  // 401 的重放由 `callModelJson` 处理（官方 `fetchCatalog` 也是这个行为）。
  const payload = await callModelJson(account, 'desktop/models');
  // 只收 openai 协议：DSH 没有 anthropic 出口，收进来只会在目录里多一批点了就报错的模型。
  const models = normalizeModels(payload, { protocol: 'openai' });
  if (models.length === 0) throw new Error('Loomy 没有返回任何 openai 协议模型');
  return models;
}

async function modelList(account: Account): Promise<RawModel[]> {
  const cached = cache.get(account.id);
  if (cached && cached.models.length > 0 && Date.now() - cached.at < CACHE_TTL_MS) return cached.models;
  const models = await fetchModels(account);
  cache.set(account.id, { at: Date.now(), models });
  return models;
}

export async function buildModelList(account: Account, defaultContextWindow: number, defaultMaxTokens: number): Promise<ModelInfo[]> {
  const models = await modelList(account);
  return models.map((model) => ({
    id: model.id,
    object: 'model',
    name: model.name,
    context_length: model.contextLength > 0 ? model.contextLength : defaultContextWindow,
    max_output_tokens: model.maxOutput > 0 ? model.maxOutput : defaultMaxTokens,
    ...(model.contextLength > 0 ? {} : { contextLengthEstimated: true }),
    reasoning: model.reasoning,
    input: model.input,
  }));
}

/** 上游原始目录，给 `/models` 页的上下文窗口下拉用。上游只给一个 `limit`，三档按上限比例推。 */
export async function catalog(account: Account, defaultMaxTokens: number): Promise<CatalogModel[]> {
  const models = await modelList(account);
  return models.map((model) => {
    const max = model.contextLength > 0 ? model.contextLength : 0;
    return {
      id: model.id,
      name: model.name,
      contextWindow: max,
      maxTokens: model.maxOutput > 0 ? model.maxOutput : defaultMaxTokens,
      lengths: { default: max, options: contextOptions(max) },
      supportsImages: model.input.includes('image'),
      supportsReasoning: model.reasoning,
      isFree: model.free,
      ...(model.pricing
        ? {
            pointsPerMillionTokens: {
              input: model.pricing.input,
              output: model.pricing.output,
              cached: model.pricing.cached,
            },
          }
        : {}),
    };
  });
}