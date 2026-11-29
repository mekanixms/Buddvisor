const ProviderFactory = require('../../src/providers/ProviderFactory');
const LlamaCppProvider = require('../../src/providers/LlamaCppProvider');
const OpenAIProvider = require('../../src/providers/OpenAIProvider');
const OllamaProvider = require('../../src/providers/OllamaProvider');
const ClaudeProvider = require('../../src/providers/ClaudeProvider');
const GeminiProvider = require('../../src/providers/GeminiProvider');
const KimiProvider = require('../../src/providers/KimiProvider');
const OpenRouterProvider = require('../../src/providers/OpenRouterProvider');
const QwenProvider = require('../../src/providers/QwenProvider');
const {
  normalizeSamplingParams,
  pickSamplingParams,
  copySamplingParams,
} = require('../../src/providers/samplingParams');

const chatMessages = [{ role: 'user', content: 'hi' }];

function mockChatCompletion(provider) {
  const create = jest.fn().mockResolvedValue({
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  provider.client.chat.completions.create = create;
  return create;
}

describe('sampling params', () => {
  it('drops blank values and keeps an explicit zero', () => {
    const config = {
      temperature: null,
      top_p: '',
      top_k: 0,
      min_p: 0,
      model: 'local',
    };
    expect(normalizeSamplingParams(config)).toEqual([]);
    expect(config).toEqual({ top_k: 0, min_p: 0, model: 'local' });
    expect(pickSamplingParams(config)).toEqual({ top_k: 0, min_p: 0 });
  });

  it('rejects values outside the accepted range', () => {
    const config = { temperature: 3, top_p: 1.2, top_k: 1.5, min_p: -0.1 };
    const errors = normalizeSamplingParams(config);
    expect(errors).toHaveLength(4);
    expect(ProviderFactory.validateConfig('ollama', { temperature: 3 }).valid).toBe(false);
  });

  it('clears a stored temperature when an edit sends null', () => {
    const stored = { model: 'llama3.1', temperature: 0.7, top_p: 0.9 };
    const merged = { ...stored, temperature: null, top_k: 40 };
    expect(ProviderFactory.validateConfig('ollama', merged).valid).toBe(true);
    expect(merged.temperature).toBeUndefined();
    expect(merged.top_p).toBe(0.9);
    expect(merged.top_k).toBe(40);
  });

  it('copies only the sampling values that are set', () => {
    const target = { model: 'local' };
    copySamplingParams(target, { temperature: 0, baseURL: 'http://localhost:8080/v1' });
    expect(target).toEqual({ model: 'local', temperature: 0 });
    copySamplingParams(target, null);
    copySamplingParams(target, 'encrypted');
    expect(target).toEqual({ model: 'local', temperature: 0 });
  });

  it('omits sampling arguments when none were configured', async () => {
    const provider = new LlamaCppProvider({ apiKey: 'local', baseURL: 'http://127.0.0.1:9/v1' });
    const create = mockChatCompletion(provider);
    await provider.chat(chatMessages, {});
    const body = create.mock.calls[0][0];
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.top_k).toBeUndefined();
    expect(body.min_p).toBeUndefined();
    expect(provider.temperature).toBeUndefined();
  });

  it('sends temperature, top_p, top_k, and min_p to llama.cpp when they are set', async () => {
    const provider = new LlamaCppProvider({
      apiKey: 'local',
      baseURL: 'http://127.0.0.1:9/v1',
      temperature: 0.3,
      top_p: 0.8,
      top_k: 20,
      min_p: 0.05,
    });
    const create = mockChatCompletion(provider);
    await provider.chat(chatMessages, {});
    expect(create.mock.calls[0][0]).toMatchObject({
      temperature: 0.3,
      top_p: 0.8,
      top_k: 20,
      min_p: 0.05,
    });
  });

  it('lets a per-call temperature replace the saved one', async () => {
    const provider = new LlamaCppProvider({
      apiKey: 'local',
      baseURL: 'http://127.0.0.1:9/v1',
      temperature: 0.9,
    });
    const create = mockChatCompletion(provider);
    await provider.chat(chatMessages, { temperature: 0 });
    expect(create.mock.calls[0][0].temperature).toBe(0);
  });

  it('sends temperature and top_p to OpenAI, and skips top_k and min_p', async () => {
    const provider = new OpenAIProvider({
      apiKey: 'sk-test',
      model: 'gpt-4',
      temperature: 0.2,
      top_p: 0.5,
      top_k: 10,
      min_p: 0.1,
    });
    const create = mockChatCompletion(provider);
    await provider.chat(chatMessages, {});
    const body = create.mock.calls[0][0];
    expect(body.temperature).toBe(0.2);
    expect(body.top_p).toBe(0.5);
    expect(body.top_k).toBeUndefined();
    expect(body.min_p).toBeUndefined();
  });

  it('leaves sampling off newer OpenAI models that only accept the built-in default', async () => {
    const provider = new OpenAIProvider({
      apiKey: 'sk-test',
      model: 'gpt-5',
      temperature: 0.2,
      top_p: 0.5,
    });
    const create = mockChatCompletion(provider);
    await provider.chat(chatMessages, {});
    const body = create.mock.calls[0][0];
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
  });

  it('sends all four sampling options to Ollama', async () => {
    const provider = new OllamaProvider({
      baseURL: 'http://127.0.0.1:9',
      temperature: 0.4,
      top_p: 0.9,
      top_k: 40,
      min_p: 0.1,
    });
    provider.client.chat = jest.fn().mockResolvedValue({
      message: { content: 'ok' },
      done: true,
    });
    await provider.chat(chatMessages, {});
    expect(provider.client.chat.mock.calls[0][0].options).toMatchObject({
      temperature: 0.4,
      top_p: 0.9,
      top_k: 40,
      min_p: 0.1,
    });
  });

  it('sends temperature, top_p, and top_k to Claude', async () => {
    const provider = new ClaudeProvider({
      apiKey: 'sk-ant-test',
      temperature: 0.4,
      top_p: 0.9,
      top_k: 40,
      min_p: 0.05,
    });
    provider.client.messages.create = jest.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      model: 'claude',
    });
    await provider.chat(chatMessages, {});
    const body = provider.client.messages.create.mock.calls[0][0];
    expect(body.temperature).toBe(0.4);
    expect(body.top_p).toBe(0.9);
    expect(body.top_k).toBe(40);
    expect(body.min_p).toBeUndefined();
  });

  it('uses Gemini camelCase names and skips min_p', () => {
    const provider = new GeminiProvider({
      apiKey: 'gemini-test',
      temperature: 0.4,
      top_p: 0.9,
      top_k: 32,
      min_p: 0.05,
    });
    const seen = [];
    provider.genAI.getGenerativeModel = (cfg) => {
      seen.push(cfg);
      return {};
    };
    provider._buildGenerativeRequest(chatMessages, {});
    expect(seen[0].generationConfig).toMatchObject({
      temperature: 0.4,
      topP: 0.9,
      topK: 32,
    });
    expect(seen[0].generationConfig.minP).toBeUndefined();
    expect(seen[0].generationConfig.min_p).toBeUndefined();
  });

  it('omits Gemini sampling keys when they are unset', () => {
    const provider = new GeminiProvider({ apiKey: 'gemini-test' });
    const seen = [];
    provider.genAI.getGenerativeModel = (cfg) => {
      seen.push(cfg);
      return {};
    };
    provider._buildGenerativeRequest(chatMessages, {});
    expect(seen[0].generationConfig.temperature).toBeUndefined();
    expect(seen[0].generationConfig.topP).toBeUndefined();
    expect(seen[0].generationConfig.topK).toBeUndefined();
  });

  it('keeps Kimi thinking models at temperature 1 and skips other sampling args', async () => {
    const provider = new KimiProvider({
      apiKey: 'sk-kimi',
      model: 'kimi-k2-thinking',
      temperature: 0.2,
      top_p: 0.8,
      top_k: 20,
      min_p: 0.05,
    });
    const create = mockChatCompletion(provider);
    await provider.chat(chatMessages, {});
    const body = create.mock.calls[0][0];
    expect(body.temperature).toBe(1);
    expect(body.top_p).toBeUndefined();
    expect(body.top_k).toBeUndefined();
    expect(body.min_p).toBeUndefined();
  });

  it('sends temperature and top_p for other Kimi models only when set', async () => {
    const unset = new KimiProvider({ apiKey: 'sk-kimi', model: 'kimi-k2-instruct' });
    const unsetCreate = mockChatCompletion(unset);
    await unset.chat(chatMessages, {});
    expect(unsetCreate.mock.calls[0][0].temperature).toBeUndefined();
    expect(unsetCreate.mock.calls[0][0].top_p).toBeUndefined();

    const set = new KimiProvider({
      apiKey: 'sk-kimi',
      model: 'kimi-k2-instruct',
      temperature: 0.2,
      top_p: 0.7,
      min_p: 0.05,
    });
    const setCreate = mockChatCompletion(set);
    await set.chat(chatMessages, {});
    const body = setCreate.mock.calls[0][0];
    expect(body.temperature).toBe(0.2);
    expect(body.top_p).toBe(0.7);
    expect(body.min_p).toBeUndefined();
  });

  it('sends every sampling argument through OpenRouter', () => {
    const provider = new OpenRouterProvider({
      apiKey: 'sk-or-test',
      temperature: 0.2,
      top_p: 0.8,
      top_k: 40,
      min_p: 0.05,
    });
    const params = provider.buildRequestParams(
      [{ role: 'user', content: 'hi' }],
      {},
      false
    );
    expect(params).toMatchObject({
      temperature: 0.2,
      top_p: 0.8,
      top_k: 40,
      min_p: 0.05,
    });
  });

  it('sends top_k to Qwen and skips min_p', () => {
    const provider = new QwenProvider({
      apiKey: 'sk-qwen',
      temperature: 0.2,
      top_k: 50,
      min_p: 0.05,
    });
    const target = {};
    provider.assignSampling(target, {});
    expect(target).toEqual({ temperature: 0.2, top_k: 50 });
  });
});
