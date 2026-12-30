import type { JsonRepresentation } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, truncateHead } from "@earendil-works/pi-coding-agent";
import type { ApplyEditsBatchDetails, EditingExecution } from "./apply-edits.ts";
import { formatEditingReceipt, type StructuredReceipt } from "./editing/schemas.ts";

export { receiptSchema } from "./editing/schemas.ts";

export function toolResult(result: EditingExecution): {
  content: { type: "text"; text: string }[];
  details: ApplyEditsBatchDetails;
  structuredContent: JsonRepresentation<StructuredReceipt>;
  isError: boolean;
} {
  const { text, previewDiff, details, structuredReceipt, isError } = formatEditingReceipt(result, {
    truncatePreview: truncateHead,
    maxPreviewBytes: DEFAULT_MAX_BYTES,
  });
  const content: { type: "text"; text: string }[] = [
    { type: "text", text: text.trim().length === 0 ? structuredReceipt.summary : text },
  ];
  if (previewDiff !== undefined) {
    content.push({ type: "text", text: previewDiff });
  }
  return { content, details, structuredContent: structuredReceipt, isError };
}
