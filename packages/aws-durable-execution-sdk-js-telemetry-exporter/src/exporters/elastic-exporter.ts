import type {
  TelemetryExporter,
  DurableExecutionTelemetryRecord,
} from "../types";

/**
 * Configuration for the Elastic exporter.
 */
export interface ElasticExporterConfig {
  /** Elasticsearch endpoint (e.g. "https://my-deployment.es.us-west-2.aws.elastic-cloud.com"). */
  endpoint: string;

  /** Index name. Default: "durable-execution-telemetry" */
  indexName?: string;

  /**
   * Authentication method.
   * - "apiKey": Elastic API key (default)
   * - "basic": username/password (for example self-managed clusters)
   */
  auth?: "apiKey" | "basic";

  /**
   * Elastic API key, as the base64-encoded `id:api_key` value (the `encoded`
   * field returned by `POST /_security/api_key`). Required if auth is "apiKey".
   */
  apiKey?: string;

  /** Username for basic auth. Required if auth is "basic". */
  username?: string;

  /** Password for basic auth. Required if auth is "basic". */
  password?: string;

  /** Request timeout in milliseconds. Default: 10000 (10s). */
  timeoutMs?: number;

  /** Max serialized record size before truncation. Default: 10_000_000. */
  maxRecordSizeBytes?: number;
}

/**
 * Exports durable execution telemetry records to Elastic (Elastic Cloud or
 * self-managed Elasticsearch).
 *
 * Uses the Index API with executionArn as the document _id, so subsequent
 * exports for the same execution overwrite the document (upsert).
 *
 * Supports API key and basic authentication. Uses native fetch.
 */
export class ElasticExporter implements TelemetryExporter {
  private readonly endpoint: string;
  private readonly indexName: string;
  private readonly timeoutMs: number;
  readonly maxRecordSizeBytes: number;
  #authorization: string;

  constructor(config: ElasticExporterConfig) {
    this.endpoint = config.endpoint.replace(/\/$/, "");
    this.indexName = config.indexName ?? "durable-execution-telemetry";
    this.timeoutMs = config.timeoutMs ?? 10_000;
    this.maxRecordSizeBytes = config.maxRecordSizeBytes ?? 10_000_000;

    if ((config.auth ?? "apiKey") === "basic") {
      if (!config.username || !config.password) {
        throw new Error(
          'ElasticExporter: auth "basic" requires username and password.',
        );
      }
      this.#authorization = `Basic ${Buffer.from(`${config.username}:${config.password}`, "utf8").toString("base64")}`;
    } else {
      if (!config.apiKey) {
        throw new Error('ElasticExporter: auth "apiKey" requires apiKey.');
      }
      this.#authorization = `ApiKey ${config.apiKey}`;
    }
  }

  async export(record: DurableExecutionTelemetryRecord): Promise<void> {
    const docId = encodeURIComponent(record.executionArn);
    let headers: Headers;
    try {
      headers = new Headers({
        "Content-Type": "application/json",
        Authorization: this.#authorization,
      });
    } catch {
      // The runtime's error quotes the header value, so do not chain it.
      throw new Error(
        "Elastic request could not be built: the Authorization header value is not valid in an HTTP header",
      );
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(
        `${this.endpoint}/${this.indexName}/_doc/${docId}`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify(record),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(
          `Elastic index failed: ${response.status} ${response.statusText}${detail ? ` — ${detail.slice(0, 500)}` : ""}`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async flush(): Promise<void> {
    // No buffering — each export is a single index request.
  }
}
