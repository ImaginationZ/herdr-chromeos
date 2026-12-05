// Port of herdr-core crates/herdr-core/src/rpc.rs at 0b968a2f4218 (hc 0.1.23):
// JSON-RPC 2.0 envelopes and errors with stable kinds.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export class RpcError extends Error {
  override readonly name = "RpcError";
  constructor(
    readonly code: number,
    readonly kind: string,
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }

  static new(kind: string, message: string, hint = ""): RpcError {
    return new RpcError(-32000, kind, message, hint);
  }
  static #protocol(code: number, kind: string, message: string): RpcError {
    return new RpcError(code, kind, message, "see `hc schema`");
  }
  static parseError(message: string): RpcError {
    return RpcError.#protocol(-32700, "parse_error", message);
  }
  static invalidRequest(message: string): RpcError {
    return RpcError.#protocol(-32600, "invalid_request", message);
  }
  static unknownMethod(method: string): RpcError {
    return RpcError.#protocol(-32601, "unknown_method", `unknown method ${q(method)}`);
  }
  static invalidParams(message: string): RpcError {
    return RpcError.#protocol(-32602, "invalid_params", message);
  }
  static internal(message: string): RpcError {
    return new RpcError(-32603, "internal", message, "");
  }

  withHint(hint: string): RpcError {
    return new RpcError(this.code, this.kind, this.message, hint);
  }

  toJson(): JsonObject {
    return { code: this.code, message: this.message, data: { kind: this.kind, hint: this.hint } };
  }

  static fromJson(v: unknown): RpcError {
    const o = isObject(v) ? v : {};
    const data = isObject(o["data"]) ? o["data"] : {};
    return new RpcError(
      typeof o["code"] === "number" && Number.isInteger(o["code"]) ? o["code"] : -32603,
      typeof data["kind"] === "string" ? data["kind"] : "internal",
      typeof o["message"] === "string" ? o["message"] : "",
      typeof data["hint"] === "string" ? data["hint"] : "",
    );
  }
}

export function response(id: Json, result: { ok: Json } | { err: RpcError }): JsonObject {
  return "ok" in result ? { jsonrpc: "2.0", id, result: result.ok } : { jsonrpc: "2.0", id, error: result.err.toJson() };
}

export function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Rust's `{:?}` of a string, as hc's messages quote names. */
export function q(s: string): string {
  return JSON.stringify(s);
}

/** serde's description of a JSON value in "invalid type" messages. */
function unexpected(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return `boolean \`${v}\``;
  if (typeof v === "number") return Number.isInteger(v) ? `integer \`${v}\`` : `floating point \`${v}\``;
  if (typeof v === "string") return `string ${q(v)}`;
  if (Array.isArray(v)) return "sequence";
  return "map";
}

/**
 * Typed reads of params, failing as serde does (`rpc.rs:73-76`): `invalid_params`
 * with "missing field `x`" or "invalid type: …, expected …".
 */
export class Params {
  readonly p: JsonObject;
  constructor(params: unknown) {
    if (params === null || params === undefined) this.p = {};
    else if (isObject(params)) this.p = params;
    else throw RpcError.invalidParams(`invalid type: ${unexpected(params)}, expected a map`);
  }
  #bad(v: unknown, expected: string): RpcError {
    return RpcError.invalidParams(`invalid type: ${unexpected(v)}, expected ${expected}`);
  }
  string(key: string): string {
    const v = this.p[key];
    if (v === undefined) throw RpcError.invalidParams(`missing field \`${key}\``);
    if (typeof v !== "string") throw this.#bad(v, "a string");
    return v;
  }
  optString(key: string): string | undefined {
    const v = this.p[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") throw this.#bad(v, "a string");
    return v;
  }
  bool(key: string, fallback = false): boolean {
    const v = this.p[key];
    if (v === undefined) return fallback;
    if (typeof v !== "boolean") throw this.#bad(v, "a boolean");
    return v;
  }
  u64(key: string): number {
    const v = this.p[key];
    if (v === undefined) throw RpcError.invalidParams(`missing field \`${key}\``);
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw this.#bad(v, "u64");
    return v;
  }
  stringMap(key: string): Record<string, string> {
    const v = this.p[key];
    if (v === undefined || v === null) return {};
    if (!isObject(v)) throw this.#bad(v, "a map");
    const out: Record<string, string> = {};
    for (const k of Object.keys(v).sort()) {
      const s = v[k];
      if (typeof s !== "string") throw this.#bad(s, "a string");
      out[k] = s;
    }
    return out;
  }
  stringList(key: string): string[] {
    const v = this.p[key];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw this.#bad(v, "a sequence");
    return v.map((s) => {
      if (typeof s !== "string") throw this.#bad(s, "a string");
      return s;
    });
  }
}
