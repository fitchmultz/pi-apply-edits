import { createRequire } from "node:module";
import { getSystemErrorMessage, getSystemErrorName } from "node:util";
import { nativeAddonSpecifier } from "./support.ts";

export function loadNativeAddon(moduleUrl: string): unknown {
  return createRequire(moduleUrl)(nativeAddonSpecifier(moduleUrl));
}

export function hasNativeAddonDigest(value: unknown): value is { readonly sourceDigest: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "sourceDigest" in value &&
    typeof value.sourceDigest === "string"
  );
}

export function nativeSystemError(errno: number, operation: string): Error {
  const code = getSystemErrorName(-errno);
  return Object.assign(new Error(`${operation}: ${code}: ${getSystemErrorMessage(-errno)}`), {
    code,
    errno: -errno,
  });
}
