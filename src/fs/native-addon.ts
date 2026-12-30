import { createRequire } from "node:module";
import { getSystemErrorMessage, getSystemErrorName } from "node:util";
import { nativeAddonSpecifier } from "./support.ts";

export function loadNativeAddon(moduleUrl: string): unknown {
  return createRequire(moduleUrl)(nativeAddonSpecifier(moduleUrl));
}

export function hasNativeAddonShape(value: unknown, methods: readonly string[]): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "sourceDigest" in value &&
    typeof value.sourceDigest === "string" &&
    methods.every(
      (name) =>
        name in value && typeof (value as Readonly<Record<string, unknown>>)[name] === "function",
    )
  );
}

export function nativeSystemError(errno: number, operation: string): Error {
  const code = getSystemErrorName(-errno);
  return Object.assign(new Error(`${operation}: ${code}: ${getSystemErrorMessage(-errno)}`), {
    code,
    errno: -errno,
  });
}
