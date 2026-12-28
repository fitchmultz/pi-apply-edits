import {
  Button,
  CodeSnippet,
  CopyButton,
  type HighlightedLines,
  Stack,
} from "@earendil-works/elanor-react";
import {
  type CodeColors,
  codeLanguage,
  CodeLines,
  ErrorLine,
  ExpandLessIcon,
  ExpandMoreIcon,
  type ShownLines,
  useCodeColors,
  useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { FileLinks, useFileLink } from "@earendil-works/pi-roam/v1/web/files";
import type { ToolCall, ToolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { type CSSProperties, type ReactNode, useCallback, useMemo, useState } from "react";
import type { FileStatus } from "../src/editing/contracts.ts";
import {
  callErrorText,
  createEditingCardWords,
  linesOf,
  parseBatchDetails,
  type ParsedDiffLine,
  type ParsedFileReceipt,
  type ParsedUnifiedDiff,
  parseUnifiedDiff,
  sliceParsedDiff,
} from "./card-words.ts";
import type { ApplyEditsTool } from "./contract.ts";
import { messages } from "./messages.ts";

const DEFAULT_COLLAPSED_LINES = 12;

function sideShown(
  diff: ParsedUnifiedDiff,
  side: "oldIndex" | "newIndex",
  shown: ShownLines | undefined,
): ShownLines | undefined {
  if (shown === undefined) {
    return undefined;
  }
  let from: number | undefined;
  let to = 0;
  const end = Math.min(shown.to, diff.lines.length);
  for (let index = shown.from; index < end; index++) {
    const entry = diff.lines[index];
    const at = entry?.[side];
    if (at === undefined) {
      continue;
    }
    from ??= at;
    to = at + 1;
  }
  return from === undefined ? { from: 0, to: 0 } : { from, to };
}

function tokensForLine(
  line: ParsedDiffLine | undefined,
  oldColors: CodeColors,
  newColors: CodeColors,
): HighlightedLines[number] | undefined {
  if (line === undefined) {
    return undefined;
  }
  if (line.plain) {
    return [{ content: line.code }];
  }
  if (line.newIndex !== undefined) {
    return newColors.lines[line.newIndex - newColors.from];
  }
  if (line.oldIndex !== undefined) {
    return oldColors.lines[line.oldIndex - oldColors.from];
  }
  return undefined;
}

const CARD_STYLE: CSSProperties = {
  border: "1px solid var(--color-border-subtle, rgba(128, 128, 128, 0.25))",
  borderRadius: "8px",
  padding: "8px 10px",
  display: "flex",
  flexDirection: "column",
  gap: "6px",
};

const HEADER_ROW_STYLE: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "6px",
  fontSize: "12px",
};

const PATH_GROUP_STYLE: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "4px",
  minWidth: 0,
};

const PATH_BUTTON_STYLE: CSSProperties = {
  background: "none",
  border: "none",
  padding: 0,
  margin: 0,
  fontFamily: "var(--font-mono, monospace)",
  fontSize: "12px",
  color: "inherit",
  textDecoration: "underline",
  textUnderlineOffset: "2px",
  cursor: "pointer",
  textAlign: "left",
  wordBreak: "break-all",
};

const PATH_TEXT_STYLE: CSSProperties = {
  fontFamily: "var(--font-mono, monospace)",
  fontSize: "12px",
  wordBreak: "break-all",
};

const META_GROUP_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "6px",
  flexShrink: 0,
};

const BADGE_BASE_STYLE: CSSProperties = {
  borderRadius: "999px",
  padding: "1px 7px",
  fontSize: "11px",
  fontWeight: 500,
  lineHeight: 1.4,
};

const WARNING_LIST_STYLE: CSSProperties = {
  margin: 0,
  paddingLeft: "16px",
  fontSize: "12px",
  color: "var(--color-text-warning, #b45309)",
};

const PREVIEW_BANNER_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "8px",
  fontSize: "12px",
  color: "var(--color-text-secondary, inherit)",
};

const DIFF_HEAD_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  fontSize: "11px",
  color: "var(--color-text-secondary, inherit)",
};

const DIFF_LINE_BASE: CSSProperties = {
  display: "block",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

const DIFF_LINE_STYLES: Readonly<Record<ParsedDiffLine["kind"], CSSProperties>> = {
  add: { ...DIFF_LINE_BASE, backgroundColor: "var(--color-diff-add-bg, rgba(34, 197, 94, 0.14))" },
  remove: {
    ...DIFF_LINE_BASE,
    backgroundColor: "var(--color-diff-remove-bg, rgba(239, 68, 68, 0.14))",
  },
  hunk: { ...DIFF_LINE_BASE, color: "var(--color-text-secondary, rgba(128, 128, 128, 0.9))" },
  same: DIFF_LINE_BASE,
};

const LINE_GUTTER_BUTTON_STYLE: CSSProperties = {
  background: "none",
  border: "none",
  padding: "0 6px 0 2px",
  margin: 0,
  fontFamily: "inherit",
  fontSize: "inherit",
  color: "inherit",
  opacity: 0.75,
  cursor: "pointer",
};

const LINE_GUTTER_TEXT_STYLE: CSSProperties = {
  padding: "0 6px 0 2px",
  opacity: 0.75,
};

const PREVIEW_BADGE_STYLE: CSSProperties = {
  ...BADGE_BASE_STYLE,
  backgroundColor: "rgba(59, 130, 246, 0.14)",
  color: "var(--color-text-info, #2563eb)",
};

function statusBadgeStyle(status: FileStatus): CSSProperties {
  switch (status) {
    case "applied": {
      return {
        ...BADGE_BASE_STYLE,
        backgroundColor: "rgba(34, 197, 94, 0.15)",
        color: "var(--color-text-positive, #15803d)",
      };
    }
    case "failed":
    case "uncertain": {
      return {
        ...BADGE_BASE_STYLE,
        backgroundColor: "rgba(239, 68, 68, 0.15)",
        color: "var(--color-text-negative, #b91c1c)",
      };
    }
    case "unchanged":
    case "unattempted": {
      return {
        ...BADGE_BASE_STYLE,
        backgroundColor: "rgba(128, 128, 128, 0.16)",
        color: "var(--color-text-secondary, inherit)",
      };
    }
  }
}

function LinkedPath({ path }: { readonly path: string }): ReactNode {
  const { t } = useMessages(messages);
  const open = useFileLink(path);
  if (open === undefined) {
    return <span style={PATH_TEXT_STYLE}>{path}</span>;
  }
  return (
    <button
      aria-label={t("openFile", path)}
      onClick={(event) => {
        open(undefined, event.currentTarget);
      }}
      style={PATH_BUTTON_STYLE}
      type="button"
    >
      {path}
    </button>
  );
}

function DiffGutter({
  sign,
  line,
  file,
}: {
  readonly sign: string;
  readonly line: number | undefined;
  readonly file: string;
}): ReactNode {
  const { t } = useMessages(messages);
  const open = useFileLink(file);
  if (sign.length === 0) {
    return null;
  }
  if (open === undefined || line === undefined) {
    return <span style={LINE_GUTTER_TEXT_STYLE}>{sign}</span>;
  }
  return (
    <button
      aria-label={t("openLine", line)}
      onClick={(event) => {
        open(line, event.currentTarget);
      }}
      style={LINE_GUTTER_BUTTON_STYLE}
      type="button"
    >
      {sign}
    </button>
  );
}

function FileDiffBlock({
  diffText,
  filePath,
  linkLines,
}: {
  readonly diffText: string;
  readonly filePath: string;
  readonly linkLines: boolean;
}): ReactNode {
  const { t } = useMessages(messages);
  const [expanded, setExpanded] = useState(false);
  const [shown, setShown] = useState<ShownLines | undefined>(undefined);
  const allRawLines = useMemo(() => linesOf(diffText), [diffText]);
  const parsed = useMemo(() => parseUnifiedDiff(allRawLines), [allRawLines]);
  const cut = parsed.lines.length > DEFAULT_COLLAPSED_LINES;
  const visible = useMemo(() => {
    if (expanded || !cut) {
      return parsed;
    }
    return sliceParsedDiff(parsed, DEFAULT_COLLAPSED_LINES);
  }, [cut, expanded, parsed]);

  const language = codeLanguage(filePath);
  const oldColors = useCodeColors(visible.oldText, language, sideShown(visible, "oldIndex", shown));
  const newColors = useCodeColors(visible.newText, language, sideShown(visible, "newIndex", shown));

  const colors = useMemo<CodeColors>(() => {
    const from = shown?.from ?? 0;
    const merged: HighlightedLines[number][] = [];
    for (let index = from; index < visible.lines.length; index++) {
      const tokens = tokensForLine(visible.lines[index], oldColors, newColors);
      if (tokens === undefined) {
        break;
      }
      merged.push(tokens);
    }
    return { from, lines: merged };
  }, [newColors, oldColors, shown, visible]);

  const renderLine = useCallback(
    (index: number, content: ReactNode): ReactNode => {
      const entry = visible.lines[index];
      const kind = entry?.kind ?? "same";
      return (
        <span data-diff={kind} style={DIFF_LINE_STYLES[kind]}>
          <DiffGutter
            file={filePath}
            line={linkLines ? entry?.line : undefined}
            sign={entry?.sign ?? ""}
          />
          {content}
        </span>
      );
    },
    [filePath, linkLines, visible],
  );

  return (
    <Stack gap="xxSmall">
      <div style={DIFF_HEAD_STYLE}>
        <span>{t("changes")}</span>
        <CopyButton aria-label={t("copy")} density="compact" value={diffText} />
      </div>
      <CodeSnippet data-language="diff">
        <CodeLines colors={colors} line={renderLine} lines={visible.contents} onShown={setShown} />
      </CodeSnippet>
      {cut ? (
        <Button
          aria-expanded={expanded}
          density="compact"
          hierarchy="tertiary"
          iconEnd={expanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
          onClick={() => {
            setExpanded((current) => !current);
          }}
        >
          {expanded
            ? t("showFirstLines", DEFAULT_COLLAPSED_LINES)
            : t("showAllLines", parsed.lines.length)}
        </Button>
      ) : null}
    </Stack>
  );
}

function FilePathHeader({
  file,
  committed,
}: {
  readonly file: ParsedFileReceipt;
  readonly committed: boolean;
}): ReactNode {
  const sourceRemoved = committed && (file.operation === "delete" || file.operation === "move");
  return (
    <div style={PATH_GROUP_STYLE}>
      {sourceRemoved ? (
        <span style={PATH_TEXT_STYLE}>{file.path}</span>
      ) : (
        <LinkedPath path={file.path} />
      )}
      {file.moveTo === undefined ? null : (
        <>
          <span aria-hidden="true">{"->"}</span>
          {committed ? (
            <LinkedPath path={file.moveTo} />
          ) : (
            <span style={PATH_TEXT_STYLE}>{file.moveTo}</span>
          )}
        </>
      )}
    </div>
  );
}

function FileReceiptCard({ file }: { readonly file: ParsedFileReceipt }): ReactNode {
  const { t } = useMessages(messages);
  const hasCounts = file.addedLines !== undefined || file.deletedLines !== undefined;
  const committed = file.status === "applied" && !file.preview;
  const linkTarget = file.moveTo ?? file.path;

  return (
    <div data-apply-edits-file={file.path} style={CARD_STYLE}>
      <div style={HEADER_ROW_STYLE}>
        <FilePathHeader committed={committed} file={file} />
        <div style={META_GROUP_STYLE}>
          {hasCounts ? (
            <span style={PATH_TEXT_STYLE}>
              {`+${file.addedLines ?? 0}/-${file.deletedLines ?? 0}`}
            </span>
          ) : null}
          {file.preview ? <span style={PREVIEW_BADGE_STYLE}>{t("preview")}</span> : null}
          <span style={statusBadgeStyle(file.status)}>{t(file.status)}</span>
        </div>
      </div>

      {file.warnings.length > 0 ? (
        <ul aria-label={t("warnings")} style={WARNING_LIST_STYLE}>
          {file.warnings.map((warning, index) => (
            <li key={`${file.path}-warn-${index}`}>{warning}</li>
          ))}
        </ul>
      ) : null}

      {file.diff.length > 0 ? (
        <FileDiffBlock diffText={file.diff} filePath={linkTarget} linkLines={committed} />
      ) : null}
      {file.diff.length === 0 && file.diffTruncated ? (
        <span style={DIFF_HEAD_STYLE}>{t("diffTruncated")}</span>
      ) : null}
    </div>
  );
}

function EditBatchDetail({ call }: { readonly call: ToolCall }): ReactNode {
  const { t } = useMessages(messages);
  const parsed = useMemo(() => parseBatchDetails(call.details), [call.details]);
  const error = callErrorText(call, parsed);
  const hasFiles = parsed !== undefined && parsed.files.length > 0;

  return (
    <FileLinks session={call.session}>
      <Stack data-apply-edits-detail="" gap="xSmall">
        {parsed?.preview === true ? (
          <div style={PREVIEW_BANNER_STYLE}>
            <span style={PREVIEW_BADGE_STYLE}>{t("preview")}</span>
            <span>{t("previewNote")}</span>
          </div>
        ) : null}
        {error === undefined ? null : <ErrorLine text={error} />}
        {hasFiles
          ? parsed.files.map((file, index) => (
              <FileReceiptCard file={file} key={`${file.path}-${index}`} />
            ))
          : null}
        {!hasFiles && error === undefined && call.output.length > 0 ? (
          <CodeSnippet>{call.output}</CodeSnippet>
        ) : null}
      </Stack>
    </FileLinks>
  );
}

function createEditingCard(tool: ApplyEditsTool): ToolCard {
  return {
    ...createEditingCardWords(tool),
    input: () => null,
    detail: EditBatchDetail,
  };
}

/** The transcript tool cards for `apply_patch`, `replace_text`, and `write_files`. */
export const APPLY_EDITS_CARDS: readonly {
  readonly tool: ApplyEditsTool;
  readonly card: ToolCard;
}[] = [
  { tool: "apply_patch", card: createEditingCard("apply_patch") },
  { tool: "replace_text", card: createEditingCard("replace_text") },
  { tool: "write_files", card: createEditingCard("write_files") },
];
