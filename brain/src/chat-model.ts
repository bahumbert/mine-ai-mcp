import { z } from "zod";
import { timeoutSignal } from "./wall-timers.ts";

export interface ChatTurn {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

/** One answer, with what the server said about its size: a prompt close to the context window is cut silently. */
export interface ChatReply {
  readonly text: string;
  /** Tokens the server read from the prompt (`usage.prompt_tokens`); null when it does not say. */
  readonly promptTokens: number | null;
  readonly replyTokens?: number | null;
  /** The context window the model ran with: configured, or read from Ollama; null when unknown. */
  readonly contextTokens: number | null;
  /**
   * Milliseconds from the ask to the start of the attempt that answered, by the brain's model queue (`ModelQueue`): the
   * time held, and for a call taken back the model time thrown away. Set by the queue only; absent when its slots are unknown.
   */
  readonly waitMs?: number;
}

/**
 * Which share of the model server's slots a call may use (the brain's model queue, spec 2026-12-23-chat-lane D1, D3):
 * `chat` is the chat tier's reply (a person's line, another bot's line, narration, conversation), bot chat among them held
 * to a cap; `shared` is every other call (goals, work, signs, the order check) and takes any idle slot.
 */
export type ModelLane = "chat" | "shared";

/** What a caller says about one call. The brain's model queue reads most of it; a model reads only `schema`. */
export interface CompleteOptions {
  /**
   * The JSON schema the answer must follow, where the server holds one (see `ChatModel.holdsSchema`). Sent only with
   * `jsonMode`; a server that refuses it gets the same request as a plain JSON object. Present only when set.
   */
  readonly schema?: Readonly<Record<string, unknown>>;
  /** Which held call goes out first when a slot frees: lower first (chat 0), equal ones by arrival. */
  readonly priority?: number;
  /** The lane the call runs in; absent is `shared`. */
  readonly lane?: ModelLane;
  /**
   * A person's line to the bot or to everyone: it takes any idle slot, outside the bot chat cap (spec 2026-12-23-chat-lane
   * D2). Present only when true.
   */
  readonly urgent?: boolean;
  /** Never taken back for a person's line (the work call that decides a situation). Present only when true. */
  readonly keep?: boolean;
  /**
   * Told each time the model queue puts the call in line for a slot: at first, after its slot was taken back, and for a
   * repair or send-back round that finds none free.
   */
  readonly queued?: () => void;
  /**
   * Told each time the model queue gives the call its slot, before the model is asked; a caller that limits only the
   * waits for a slot stops its clock here. An abort made here ends the call unasked.
   */
  readonly granted?: () => void;
}

/**
 * The model server did not give an answer: the request timed out, the connection was refused or reset, the status was
 * not ok, or the body was not a completion. Says nothing about the model's reply, so callers wait and ask again; they
 * must not count it as a bad reply. Never thrown for a call its caller aborted.
 */
export class ModelUnavailable extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ModelUnavailable";
  }
}

/** A text-in, text-out model. One per tier: chat, action, planner (ADR-008). */
export interface ChatModel {
  readonly name: string;
  /**
   * Any implementation throws {@link ModelUnavailable} when the server gave no usable answer (timeout, network error,
   * error status, unreadable body), and the caller's own abort reason when `signal` aborted: the agent waits for the
   * first and stops on the second, and counts neither as a bad reply.
   */
  complete(turns: readonly ChatTurn[], signal: AbortSignal, options?: CompleteOptions): Promise<ChatReply>;
  /** True when a call with `CompleteOptions.schema` is sent with the schema; absent for a model that never holds one. */
  readonly holdsSchema?: boolean;
}

/** Statuses a server answers for a `response_format` it does not take (the schema is then sent as a plain JSON object). **(unverified)**: plan 2026-12-27-fix-bot-replies line 109. */
const SCHEMA_REFUSED_STATUSES: readonly number[] = [400, 422];

/** The `response_format` of a request: the schema when one is given, else any JSON object. */
function responseFormat(schema: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  return schema === undefined ? { type: "json_object" } : { type: "json_schema", json_schema: { name: "reply", schema } };
}

export interface OpenAiCompatibleConfig {
  /** e.g. `https://api.openai.com/v1`, `https://openrouter.ai/api/v1`, `http://127.0.0.1:11434/v1` (Ollama). */
  readonly baseUrl: string;
  /** Null for local servers that need none. Never logged. */
  readonly apiKey: string | null;
  readonly model: string;
  /** Ask for `response_format: json_object`; turn off for providers that reject it. */
  readonly jsonMode: boolean;
  readonly timeoutMs: number;
  /** Higher for lively dialogue, low for picking skills and planning. */
  readonly temperature: number;
  /**
   * The model's context window in tokens, when known. Null: asked from Ollama's `/api/ps` (the window the model was
   * loaded with, `OLLAMA_CONTEXT_LENGTH`), since Ollama's OpenAI API cannot set it and cuts a longer prompt silently.
   */
  readonly contextTokens: number | null;
  /**
   * Sent as `reasoning_effort` when set: how much a thinking model thinks before answering (`none` turns it off on
   * Ollama and most providers). Unset: the model's default, which is ON for recent thinking models (qwen3.5+, gemma4).
   */
  readonly reasoningEffort?: string | null;
}

const completionSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1),
  usage: z.object({ prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().nonnegative() }).partial().nullish(),
});

const ollamaRunningSchema = z.object({
  models: z.array(z.object({ name: z.string(), model: z.string().optional(), context_length: z.number().int().positive().optional() })),
});

/** Any server speaking the OpenAI `/chat/completions` API: OpenAI, OpenRouter, Groq, Mistral, Ollama, LM Studio... */
export class OpenAiCompatibleModel implements ChatModel {
  readonly name: string;
  private contextTokens: number | null;
  private contextAsked = false;
  /** Set once the server refused the schema: every later call is a plain JSON object, and `holdsSchema` is false. */
  private schemaRefused = false;

  constructor(private readonly config: OpenAiCompatibleConfig) {
    this.name = config.model;
    this.contextTokens = config.contextTokens;
  }

  private get baseUrl(): string {
    return this.config.baseUrl.replace(/\/+$/u, "");
  }

  get holdsSchema(): boolean {
    return this.config.jsonMode && !this.schemaRefused;
  }

  async complete(turns: readonly ChatTurn[], signal: AbortSignal, options?: CompleteOptions): Promise<ChatReply> {
    try {
      return await this.request(turns, signal, this.holdsSchema ? options?.schema : undefined);
    } catch (error) {
      // The caller's own abort passes as it is: it is a stop, not a server that went away.
      if (signal.aborted || error instanceof ModelUnavailable) throw error;
      throw new ModelUnavailable(`[LLM_UNAVAILABLE] ${this.config.model}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  private async request(turns: readonly ChatTurn[], signal: AbortSignal, schema: Readonly<Record<string, unknown>> | undefined): Promise<ChatReply> {
    let response = await this.post(turns, signal, schema);
    if (schema !== undefined && !response.ok && SCHEMA_REFUSED_STATUSES.includes(response.status)) {
      await response.text();
      response = await this.post(turns, signal, undefined);
      if (response.ok && !this.schemaRefused) {
        this.schemaRefused = true;
        console.warn(`[LLM] ${this.config.model} refused the JSON schema: its answers are checked as plain JSON objects from now on`);
      }
    }
    if (!response.ok) {
      throw new ModelUnavailable(`[LLM_HTTP_${response.status}] ${this.config.model}: ${(await response.text()).slice(0, 300)}`);
    }
    const completion = completionSchema.parse(await response.json());
    if (!this.contextAsked) {
      this.contextAsked = true;
      this.contextTokens ??= await this.askOllamaContext(signal);
    }
    return {
      text: completion.choices[0]?.message.content ?? "",
      promptTokens: completion.usage?.prompt_tokens ?? null,
      ...(completion.usage?.completion_tokens === undefined ? {} : { replyTokens: completion.usage.completion_tokens }),
      contextTokens: this.contextTokens,
    };
  }

  /** One POST of a completion; `schema` goes in `response_format` only with `jsonMode`, else a plain JSON object. */
  private async post(turns: readonly ChatTurn[], signal: AbortSignal, schema: Readonly<Record<string, unknown>> | undefined): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.config.apiKey !== null) headers.authorization = `Bearer ${this.config.apiKey}`;
    return fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.config.model,
        messages: turns,
        temperature: this.config.temperature,
        ...(this.config.jsonMode ? { response_format: responseFormat(schema) } : {}),
        ...(this.config.reasoningEffort ? { reasoning_effort: this.config.reasoningEffort } : {}),
      }),
      signal: AbortSignal.any([signal, timeoutSignal(this.config.timeoutMs)]),
    });
  }

  /** The window Ollama loaded this model with (asked once, after a first answer so the model is loaded); null elsewhere. */
  private async askOllamaContext(signal: AbortSignal): Promise<number | null> {
    try {
      const response = await fetch(`${this.baseUrl.replace(/\/v1$/u, "")}/api/ps`, { signal: AbortSignal.any([signal, timeoutSignal(2_000)]) });
      if (!response.ok) return null;
      const running = ollamaRunningSchema.parse(await response.json());
      return running.models.find((model) => model.name === this.config.model || model.model === this.config.model)?.context_length ?? null;
    } catch {
      return null;
    }
  }
}
