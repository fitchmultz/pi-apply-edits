import {
  Button,
  CodeSnippet,
  CopyButton,
  type HighlightedLines,
} from "@earendil-works/elanor-react";
import { formatNumber } from "@earendil-works/pi-roam/v1";
import {
  type CodeColors,
  codeLanguage,
  CodeLines,
  ExpandLessIcon,
  ExpandMoreIcon,
  type ShownLines,
  useCodeColors,
  useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { FileLinks, useFileLink } from "@earendil-works/pi-roam/v1/web/files";
import type { ToolCall, ToolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useCallback, useMemo, useState } from "react";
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
import styles from "./cards.module.css";
import type { ApplyEditsTool } from "./contract.ts";
import { messages } from "./messages.ts";

const DEFAULT_COLLAPSED_LINES = 12;

type BadgeTone = "positive" | "negative" | "warning" | "information" | "neutral";

function resolveSnippetState(expanded: boolean, cut: boolean): "open" | "cut" | "whole" {
  if (expanded) {
    return "open";
  }
  return cut ? "cut" : "whole";
}

function maxLineNumberWidth(lines: readonly ParsedDiffLine[]): number {
  let maxLine = 0;
  for (const entry of lines) {
    if (entry.line !== undefined && entry.line > maxLine) {
      maxLine = entry.line;
    }
  }
  return maxLine > 0 ? String(maxLine).length : 0;
}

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

function statusBadgeTone(status: FileStatus): BadgeTone {
  switch (status) {
    case "applied": {
      return "positive";
    }
    case "failed": {
      return "negative";
    }
    case "uncertain": {
      return "warning";
    }
    case "unchanged":
    case "unattempted": {
      return "neutral";
    }
  }
}

function LineCounts({
  addedLines,
  deletedLines,
}: {
  readonly addedLines: number | undefined;
  readonly deletedLines: number | undefined;
}): ReactNode {
  if (addedLines === undefined && deletedLines === undefined) {
    return null;
  }
  return (
    <span className={styles.counts}>
      <span className={styles.added}>{`+${formatNumber(addedLines ?? 0)}`}</span>
      <span className={styles.removed}>{`−${formatNumber(deletedLines ?? 0)}`}</span>
    </span>
  );
}

function LinkedPath({ path }: { readonly path: string }): ReactNode {
  const { t } = useMessages(messages);
  const open = useFileLink(path);
  if (open === undefined) {
    return <span className={styles.pathText}>{path}</span>;
  }
  return (
    <button
      aria-label={t("openFile", path)}
      className={styles.pathLink}
      onClick={(event) => {
        open(undefined, event.currentTarget);
      }}
      type="button"
    >
      {path}
    </button>
  );
}

function DiffGutter({
  sign,
  line,
  lineWidth,
  file,
  linkLines,
}: {
  readonly sign: string;
  readonly line: number | undefined;
  readonly lineWidth: number;
  readonly file: string;
  readonly linkLines: boolean;
}): ReactNode {
  const { t } = useMessages(messages);
  const open = useFileLink(file);
  if (sign.length === 0) {
    return null;
  }
  if (line === undefined) {
    const pad = lineWidth > 0 ? " ".repeat(lineWidth) : "";
    return <span className={styles.gutter}>{`${sign}${pad}`}</span>;
  }
  const numberText = String(line);
  const pad = " ".repeat(Math.max(0, lineWidth - numberText.length));
  if (!linkLines || open === undefined) {
    return <span className={styles.gutter}>{`${sign}${pad}${numberText}`}</span>;
  }
  return (
    <button
      aria-label={t("openLine", line)}
      className={styles.lineLink}
      data-apply-edits-line={line}
      onClick={(event) => {
        open(line, event.currentTarget);
      }}
      type="button"
    >
      {`${sign}${pad}`}
      <span className={styles.lineNumber}>{numberText}</span>
    </button>
  );
}

function ErrorBlock({ text }: { readonly text: string }): ReactNode {
  const { t } = useMessages(messages);
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => linesOf(text), [text]);
  const cut = lines.length > DEFAULT_COLLAPSED_LINES;
  const visibleText = useMemo(() => {
    if (expanded || !cut) {
      return text;
    }
    return lines.slice(0, DEFAULT_COLLAPSED_LINES).join("\n");
  }, [cut, expanded, lines, text]);
  const snippetState = resolveSnippetState(expanded, cut);

  return (
    <section className={styles.section} data-apply-edits-error="">
      <div className={styles.head}>
        <span className={styles.label}>{t("error")}</span>
        <CopyButton aria-label={t("copy")} density="compact" value={text} />
      </div>
      <CodeSnippet className={styles.snippet} data-apply-edits-state={snippetState}>
        <span className={styles.lines}>{visibleText}</span>
      </CodeSnippet>
      {cut ? (
        <Button
          aria-expanded={expanded}
          className={styles.toggle}
          density="compact"
          hierarchy="tertiary"
          iconEnd={expanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
          onClick={() => {
            setExpanded((current) => !current);
          }}
        >
          {expanded
            ? t("showFirstLines", DEFAULT_COLLAPSED_LINES)
            : t("showAllLines", lines.length)}
        </Button>
      ) : null}
    </section>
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
  const lineWidth = useMemo(() => maxLineNumberWidth(visible.lines), [visible.lines]);
  const snippetState = resolveSnippetState(expanded, cut);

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
        <span className={styles.diffLine} data-diff={kind}>
          <DiffGutter
            file={filePath}
            line={entry?.line}
            lineWidth={lineWidth}
            linkLines={linkLines}
            sign={entry?.sign ?? ""}
          />
          {content}
        </span>
      );
    },
    [filePath, lineWidth, linkLines, visible],
  );

  return (
    <section className={styles.section}>
      <div className={styles.head}>
        <span className={styles.label}>{t("changes")}</span>
        <CopyButton aria-label={t("copy")} density="compact" value={diffText} />
      </div>
      <CodeSnippet
        className={styles.snippet}
        data-apply-edits-state={snippetState}
        data-language="diff"
      >
        <span className={styles.lines} data-apply-edits-lines="">
          <CodeLines
            colors={colors}
            line={renderLine}
            lines={visible.contents}
            onShown={setShown}
          />
        </span>
      </CodeSnippet>
      {cut ? (
        <Button
          aria-expanded={expanded}
          className={styles.toggle}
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
    </section>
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
    <div className={styles.pathGroup}>
      {sourceRemoved ? (
        <span className={styles.pathText}>{file.path}</span>
      ) : (
        <LinkedPath path={file.path} />
      )}
      {file.moveTo === undefined ? null : (
        <>
          <span aria-hidden="true" className={styles.moveArrow}>
            {"→"}
          </span>
          {committed ? (
            <LinkedPath path={file.moveTo} />
          ) : (
            <span className={styles.pathText}>{file.moveTo}</span>
          )}
        </>
      )}
    </div>
  );
}

function FileMeta({
  file,
  showPreviewBadge,
}: {
  readonly file: ParsedFileReceipt;
  readonly showPreviewBadge: boolean;
}): ReactNode {
  const { t } = useMessages(messages);
  return (
    <div className={styles.metaGroup}>
      <LineCounts addedLines={file.addedLines} deletedLines={file.deletedLines} />
      {showPreviewBadge ? (
        <span className={styles.badge} data-tone="information">
          {t("preview")}
        </span>
      ) : null}
      <span className={styles.badge} data-tone={statusBadgeTone(file.status)}>
        {t(file.status)}
      </span>
    </div>
  );
}

function FileBodyContent({
  file,
  committed,
}: {
  readonly file: ParsedFileReceipt;
  readonly committed: boolean;
}): ReactNode {
  const { t } = useMessages(messages);
  const linkTarget = file.moveTo ?? file.path;

  return (
    <>
      {file.warnings.length > 0 ? (
        <ul aria-label={t("warnings")} className={styles.warnings}>
          {file.warnings.map((warning, index) => (
            <li key={`${file.path}-warn-${index}`}>{warning}</li>
          ))}
        </ul>
      ) : null}
      {file.diff.length > 0 ? (
        <FileDiffBlock diffText={file.diff} filePath={linkTarget} linkLines={committed} />
      ) : null}
      {file.diff.length === 0 && file.diffTruncated ? (
        <p className={styles.note}>{t("diffTruncated")}</p>
      ) : null}
    </>
  );
}

function FileReceiptItem({
  file,
  single,
  batchPreview,
}: {
  readonly file: ParsedFileReceipt;
  readonly single: boolean;
  readonly batchPreview: boolean;
}): ReactNode {
  const committed = file.status === "applied" && !file.preview;
  const hasBody = file.warnings.length > 0 || file.diff.length > 0 || file.diffTruncated;
  const showPreviewBadge = file.preview && !batchPreview;

  if (single) {
    return (
      <div className={styles.fileSingle} data-apply-edits-file={file.path}>
        <div className={styles.fileSingleHeader}>
          <FilePathHeader committed={committed} file={file} />
          <FileMeta file={file} showPreviewBadge={showPreviewBadge} />
        </div>
        <FileBodyContent committed={committed} file={file} />
      </div>
    );
  }

  return (
    <article className={styles.fileCard} data-apply-edits-file={file.path}>
      <div className={styles.fileCardHeader}>
        <FilePathHeader committed={committed} file={file} />
        <FileMeta file={file} showPreviewBadge={showPreviewBadge} />
      </div>
      {hasBody ? (
        <div className={styles.fileCardBody}>
          <FileBodyContent committed={committed} file={file} />
        </div>
      ) : null}
    </article>
  );
}

function EditBatchDetail({ call }: { readonly call: ToolCall }): ReactNode {
  const { t } = useMessages(messages);
  const parsed = useMemo(() => parseBatchDetails(call.details), [call.details]);
  const error = callErrorText(call, parsed);
  const hasFiles = parsed !== undefined && parsed.files.length > 0;
  const singleFile = parsed !== undefined && parsed.files.length === 1;
  const batchPreview = parsed?.preview === true;

  return (
    <FileLinks session={call.session}>
      <div className={styles.detail} data-apply-edits-detail="">
        {batchPreview ? (
          <div className={styles.previewBanner}>
            <span className={styles.badge} data-tone="information">
              {t("preview")}
            </span>
            <p className={styles.note}>{t("previewNote")}</p>
          </div>
        ) : null}
        {error === undefined ? null : <ErrorBlock text={error} />}
        {hasFiles
          ? parsed.files.map((file, index) => (
              <FileReceiptItem
                batchPreview={batchPreview}
                file={file}
                key={`${file.path}-${index}`}
                single={singleFile}
              />
            ))
          : null}
        {!hasFiles && error === undefined && call.output.length > 0 ? (
          <CodeSnippet className={styles.snippet}>
            <span className={styles.lines}>{call.output}</span>
          </CodeSnippet>
        ) : null}
      </div>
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
