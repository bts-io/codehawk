import { CONSENT_ALLOW_LIMIT } from "./schemas";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function consentAllows(text: string, caller: string): "allowed" | "not_allowed" | "invalid_consent_file" {
  let value: unknown;
  try { value = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return "invalid_consent_file"; }
  if (!isObject(value)) return "invalid_consent_file";
  if (!Object.hasOwn(value, "related_context")) return "not_allowed";
  const context = value.related_context;
  if (!isObject(context)) return "invalid_consent_file";
  if (!Object.hasOwn(context, "allow")) return "not_allowed";
  const allow = context.allow;
  if (!Array.isArray(allow) || allow.length > CONSENT_ALLOW_LIMIT ||
      !allow.every((name): name is string => typeof name === "string" && /^[A-Za-z0-9-]{1,39}\/(?:[A-Za-z0-9._-]{1,100}|\*)$/.test(name))) {
    return "invalid_consent_file";
  }
  const lower = caller.toLowerCase();
  const wildcard = `${lower.split("/")[0]}/*`;
  return allow.some((name) => name.toLowerCase() === lower || name.toLowerCase() === wildcard) ? "allowed" : "not_allowed";
}
