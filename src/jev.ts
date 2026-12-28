import type { Redacted } from "effect";
import { Clock, Effect, Result, Schema, SchemaIssue } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
} from "effect/http";
import type { ClassificationConfig } from "./config.ts";
import {
  type ClassificationExecution,
  EvidenceState,
  Probability,
} from "./model.ts";

export interface ClassificationBatch {
  state: EvidenceState;
  questions: Map<string, { question: string; ids: string[] }>;
}

export interface ProviderResponse {
  model: string;
  scores: Map<string, number>;
  failures: Map<string, string>;
  requestId?: string;
  usage?: ClassificationExecution["usage"];
}

export interface ClassificationProvider {
  name: string;
  model: string;
  classify(
    batch: ClassificationBatch,
  ): Effect.Effect<ProviderResponse, ProviderError>;
}

export class ProviderHttpError extends Schema.TaggedError<ProviderHttpError>()(
  "ProviderHttpError",
  {
    status: Schema.Int,
    retryAfterMs: Schema.Finite,
  },
) {
  override get message() {
    return `Classification provider returned HTTP ${this.status}.`;
  }
}

export class ProviderTransportError extends Schema.TaggedError<ProviderTransportError>()(
  "ProviderTransportError",
  { message: Schema.String },
) {}

export class ProviderPayloadError extends Schema.TaggedError<ProviderPayloadError>()(
  "ProviderPayloadError",
  { message: Schema.String },
) {}

export type ProviderError =
  ProviderHttpError | ProviderTransportError | ProviderPayloadError;

export const ProviderRequest = Schema.Struct({
  model: Schema.String,
  state: EvidenceState,
  questions: Schema.Record(
    Schema.String,
    Schema.Struct({
      type: Schema.Literal("noul"),
      instructions: Schema.String,
    }),
  ),
});

const TokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Envelope = Schema.Struct({
  model: Schema.NonEmptyString,
  id: Schema.optionalKey(Schema.String),
  answers: Schema.Record(Schema.String, Schema.Json),
  usage: Schema.optionalKey(
    Schema.Struct({
      input_tokens: TokenCount,
      output_tokens: TokenCount,
      cost: Schema.optionalKey(
        Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      ),
    }),
  ),
});

const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown),
);

const decodeEnvelope = Schema.decodeUnknownEffect(Envelope);

const envelopeFields = new Set([
  "model",
  "id",
  "answers",
  "usage",
  "usage.input_tokens",
  "usage.output_tokens",
  "usage.cost",
]);

const formatEnvelopeIssue = SchemaIssue.makeFormatterStandardSchemaV1();

function envelopeError(error: Schema.SchemaError): ProviderPayloadError {
  const path = formatEnvelopeIssue(error.issue)
    .issues[0]?.path?.map(String)
    .join(".");

  const field =
    path !== undefined && envelopeFields.has(path) ? ` at ${path}` : "";

  return new ProviderPayloadError({
    message: `Invalid classification response envelope${field}.`,
  });
}

const decodeAnswer = Schema.decodeUnknownResult(
  Schema.Struct({ type: Schema.Literal("noul"), noul: Probability }),
);

function wireQuestion(instructions: string) {
  return { type: "noul" as const, instructions };
}

/** Byte count of a single encoded question value, without its question ID or punctuation. */
export function providerQuestionBytes(question: string): number {
  return Buffer.byteLength(JSON.stringify(wireQuestion(question)));
}

export function providerPayload(
  model: string,
  batch: ClassificationBatch,
): string {
  const payload: typeof ProviderRequest.Type = {
    model,
    state: batch.state,
    questions: Object.fromEntries(
      [...batch.questions].map(([id, item]) => [
        id,
        wireQuestion(item.question),
      ]),
    ),
  };

  return JSON.stringify(payload);
}

function retryDelay(value: string | undefined, now: number): number {
  if (value === undefined) {
    return 0;
  }

  const seconds = Number(value);

  const delay = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - now;

  return Math.max(0, Math.min(60000, delay || 0));
}

const NetworkFailure = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(
    Schema.Struct({ code: Schema.optionalKey(Schema.String) }),
  ),
});

function transportMessage(error: HttpClientError.HttpClientError): string {
  if (error.reason instanceof HttpClientError.TransportError) {
    const parsed = Schema.decodeUnknownResult(NetworkFailure)(
      error.reason.cause,
    );

    if (Result.isSuccess(parsed)) {
      const code = parsed.success.code ?? parsed.success.cause?.code;

      if (code === "ECONNREFUSED") {
        return "Classification provider connection was refused.";
      }

      if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
        return "Unable to resolve classification provider hostname.";
      }

      if (
        code?.startsWith("ERR_TLS_") ||
        code === "CERT_HAS_EXPIRED" ||
        code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
        code === "DEPTH_ZERO_SELF_SIGNED_CERT"
      ) {
        return "Unable to establish TLS with classification provider.";
      }
    }
  }

  return "Classification provider request failed.";
}

export const createHttpProvider = Effect.fn("Classification.httpProvider")(
  function* (input: {
    config: ClassificationConfig;
    apiKey: Redacted.Redacted;
  }) {
    const { config } = input;
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);

    // System One has a separate wire contract from chat completions.
    const endpoint =
      config.provider === "openrouter"
        ? "https://openrouter.ai/api/v1/systemone"
        : "https://api.typesafe.ai/v1/systemone";

    const classify = Effect.fn("Classification.request")(function* (
      batch: ClassificationBatch,
    ) {
      const request = HttpClientRequest.post(endpoint).pipe(
        HttpClientRequest.bearerToken(input.apiKey),
        HttpClientRequest.bodyText(
          providerPayload(config.model, batch),
          "application/json",
        ),
      );

      const response = yield* client.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "manual",
        }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(
          (error) =>
            new ProviderTransportError({ message: transportMessage(error) }),
        ),
      );

      if (response.status < 200 || response.status >= 300) {
        const now = yield* Clock.currentTimeMillis;

        return yield* new ProviderHttpError({
          status: response.status,
          retryAfterMs: retryDelay(response.headers["retry-after"], now),
        });
      }

      const text = yield* response.text.pipe(
        Effect.mapError(
          () =>
            new ProviderTransportError({
              message: "Unable to read classification response.",
            }),
        ),
      );

      const json = yield* decodeJson(text).pipe(
        Effect.mapError(
          () =>
            new ProviderPayloadError({
              message: "Invalid JSON in classification response.",
            }),
        ),
      );

      const envelope = yield* decodeEnvelope(json).pipe(
        Effect.mapError(envelopeError),
      );

      if (
        Object.keys(envelope.answers).some((id) => !batch.questions.has(id))
      ) {
        return yield* new ProviderPayloadError({
          message: "Classification response contains unknown question IDs.",
        });
      }

      const scores = new Map<string, number>();
      const failures = new Map<string, string>();

      for (const id of batch.questions.keys()) {
        const answer = decodeAnswer(
          Object.hasOwn(envelope.answers, id)
            ? envelope.answers[id]
            : undefined,
        );

        if (Result.isSuccess(answer)) {
          scores.set(id, answer.success.noul);
        } else {
          failures.set(
            id,
            "Provider returned a missing or invalid native probability answer.",
          );
        }
      }

      return {
        model: envelope.model,
        scores,
        failures,
        requestId: envelope.id,
        usage: envelope.usage
          ? {
              inputTokens: envelope.usage.input_tokens,
              outputTokens: envelope.usage.output_tokens,
              cost: envelope.usage.cost,
            }
          : undefined,
      };
    }, Effect.scoped);

    return {
      name: config.provider,
      model: config.model,
      classify,
    } satisfies ClassificationProvider;
  },
);
