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
import {
  callErrorText,
  createEditingCardWords,
  type FileDisplayPaths,
  fileDisplayPaths,
  filePathRules,
  fileSectionLabelKey,
  fileStatusKey,
  linesOf,
  moveHeader,
  parseBatchDetails,
  type ParsedDiffLine,
  type ParsedFileReceipt,
  type ParsedUnifiedDiff,
  parseUnifiedDiff,
  reconstructBatchDetails,
  sliceParsedDiff,
  visibleFileWarnings,
} from "./card-words.ts";
import styles from "./cards.module.css";
import { APPLY_EDITS_TOOLS, type ApplyEditsTool } from "./contract.ts";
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
    const line = entry.line ?? entry.oldLine;
    if (line !== undefined && line > maxLine) {
      maxLine = line;
    }
  }
  return maxLine > 0 ? String(maxLine).length : 0;
}

export function effectiveShownLines(
  shown: ShownLines | undefined,
  lineCount: number,
): ShownLines | undefined {
  return shown !== undefined && shown.from < lineCount ? shown : undefined;
}

export function sideShown(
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

export function mergeDiffColors(
  visible: ParsedUnifiedDiff,
  oldColors: CodeColors,
  newColors: CodeColors,
  shown: ShownLines | undefined,
): CodeColors {
  const effectiveShown = effectiveShownLines(shown, visible.lines.length);
  const from = effectiveShown?.from ?? 0;
  const merged: HighlightedLines[number][] = [];
  for (let index = from; index < visible.lines.length; index++) {
    const tokens = tokensForLine(visible.lines[index], oldColors, newColors);
    if (tokens === undefined) {
      break;
    }
    merged.push(tokens);
  }
  return { from, lines: merged };
}

function statusBadgeTone(file: ParsedFileReceipt): BadgeTone {
  if (file.status === "failed") {
    return "negative";
  }
  if (file.status === "uncertain") {
    return "warning";
  }
  if (file.status === "unchanged" || file.operation === "no_change") {
    return "neutral";
  }
  if (file.status === undefined) {
    return file.preview ? "information" : "neutral";
  }
  if (file.preview) {
    return "information";
  }
  if (file.status === "applied") {
    return "positive";
  }
  return "neutral";
}

function LineCounts({
  addedLines,
  deletedLines,
  unapplied,
}: {
  readonly addedLines: number | undefined;
  readonly deletedLines: number | undefined;
  readonly unapplied?: boolean;
}): ReactNode {
  const added = addedLines ?? 0;
  const deleted = deletedLines ?? 0;
  if (added <= 0 && deleted <= 0) {
    return null;
  }
  return (
    <span
      className={styles.counts}
      data-apply-edits-unapplied={unapplied === true ? "" : undefined}
    >
      {added > 0 ? <span className={styles.added}>{`+${formatNumber(added)}`}</span> : null}
      {deleted > 0 ? <span className={styles.removed}>{`−${formatNumber(deleted)}`}</span> : null}
    </span>
  );
}

function LinkedPath({ label, path }: { readonly label: string; readonly path: string }): ReactNode {
  const { t } = useMessages(messages);
  const open = useFileLink(path);
  if (open === undefined) {
    return <span className={styles.pathText}>{label}</span>;
  }
  return (
    <button
      aria-label={t("openFile", label)}
      className={styles.pathLink}
      onClick={(event) => {
        open(undefined, event.currentTarget);
      }}
      type="button"
    >
      {label}
    </button>
  );
}

export function DiffGutter({
  sign,
  line,
  oldLine,
  lineWidth,
  file,
  linkLines,
}: {
  readonly sign: string;
  readonly line: number | undefined;
  readonly oldLine: number | undefined;
  readonly lineWidth: number;
  readonly file: string;
  readonly linkLines: boolean;
}): ReactNode {
  const { t } = useMessages(messages);
  const open = useFileLink(file);
  if (sign.length === 0) {
    return null;
  }
  const displayed = line ?? oldLine;
  if (displayed === undefined) {
    const pad = lineWidth > 0 ? " ".repeat(lineWidth) : "";
    return <span className={styles.gutter}>{`${sign}${pad}`}</span>;
  }
  const numberText = String(displayed);
  const pad = " ".repeat(Math.max(0, lineWidth - numberText.length));
  if (line === undefined || !linkLines || open === undefined) {
    return <span className={styles.gutter}>{`${sign}${pad}${numberText}`}</span>;
  }
  return (
    <span className={styles.gutter}>
      <button
        aria-label={t("openLine", line)}
        className={styles.lineLink}
        data-apply-edits-line={line}
        onClick={(event) => {
          open(line, event.currentTarget);
        }}
        type="button"
      >
        <span>
          {`${sign}${pad}`}
          <span className={styles.lineNumber}>{numberText}</span>
        </span>
      </button>
    </span>
  );
}

function CollapsibleCodeBlock({
  label,
  text,
  error,
}: {
  readonly label: string;
  readonly text: string;
  readonly error?: boolean;
}): ReactNode {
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
    <section className={styles.section} data-apply-edits-error={error === true ? "" : undefined}>
      <div className={styles.head}>
        <span className={styles.label}>{label}</span>
        <CopyButton
          aria-label={t("copy")}
          className={styles.copyButton}
          density="compact"
          value={text}
        />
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

function ErrorBlock({ text }: { readonly text: string }): ReactNode {
  const { t } = useMessages(messages);
  return <CollapsibleCodeBlock error label={t("error")} text={text} />;
}

function FileContentBlock({ content }: { readonly content: string }): ReactNode {
  const { t } = useMessages(messages);
  return <CollapsibleCodeBlock label={t("content")} text={content} />;
}

function FileDiffBlock({
  diffText,
  filePath,
  labelKey,
  linkLines,
  unapplied,
}: {
  readonly diffText: string;
  readonly filePath: string;
  readonly labelKey: ReturnType<typeof fileSectionLabelKey>;
  readonly linkLines: boolean;
  readonly unapplied: boolean;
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
  const effectiveShown = effectiveShownLines(shown, visible.lines.length);
  const oldColors = useCodeColors(
    visible.oldText,
    language,
    sideShown(visible, "oldIndex", effectiveShown),
  );
  const newColors = useCodeColors(
    visible.newText,
    language,
    sideShown(visible, "newIndex", effectiveShown),
  );

  const colors = useMemo<CodeColors>(
    () => mergeDiffColors(visible, oldColors, newColors, effectiveShown),
    [effectiveShown, newColors, oldColors, visible],
  );

  const renderLine = useCallback(
    (index: number, content: ReactNode): ReactNode => {
      const entry = visible.lines[index];
      const kind = entry?.kind ?? "same";
      return (
        <span className={styles.diffLine} data-diff={kind}>
          <DiffGutter
            file={filePath}
            line={entry?.line}
            oldLine={entry?.oldLine}
            lineWidth={lineWidth}
            linkLines={linkLines}
            sign={entry?.sign ?? ""}
          />
          <span className={styles.diffCode}>{content}</span>
        </span>
      );
    },
    [filePath, lineWidth, linkLines, visible],
  );

  return (
    <section className={styles.section}>
      <div className={styles.head}>
        <span className={styles.label}>{t(labelKey)}</span>
        <CopyButton
          aria-label={t("copy")}
          className={styles.copyButton}
          density="compact"
          value={diffText}
        />
      </div>
      <CodeSnippet
        className={styles.snippet}
        data-apply-edits-state={snippetState}
        data-apply-edits-unapplied={unapplied ? "" : undefined}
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
            setShown(undefined);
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
  display,
}: {
  readonly file: ParsedFileReceipt;
  readonly display: FileDisplayPaths | undefined;
}): ReactNode {
  const { t } = useMessages(messages);
  const rules = filePathRules(file);
  const move = moveHeader(file, t("movedTo"));
  const displayPath = display?.path ?? file.path;
  const displayMoveTo = display?.moveTo ?? file.moveTo;
  return (
    <div className={styles.pathGroup}>
      {rules.linkSource ? (
        <LinkedPath label={displayPath} path={file.path} />
      ) : (
        <span className={styles.pathText}>{displayPath}</span>
      )}
      {move === undefined || displayMoveTo === undefined ? null : (
        <>
          <span aria-hidden={move.arrowAriaHidden} className={styles.moveArrow}>
            {move.arrow}
          </span>
          <span className={styles.srOnly}>{move.hiddenLabel}</span>
          {rules.linkTarget ? (
            <LinkedPath label={displayMoveTo} path={move.target} />
          ) : (
            <span className={styles.pathText}>{displayMoveTo}</span>
          )}
        </>
      )}
    </div>
  );
}

function isUnappliedReceipt(file: ParsedFileReceipt): boolean {
  return (
    !file.preview &&
    !file.requested &&
    (file.status === "failed" || file.status === "unattempted" || file.status === "uncertain")
  );
}

function FileMeta({ file }: { readonly file: ParsedFileReceipt }): ReactNode {
  const { t } = useMessages(messages);
  const outcome = fileStatusKey(file);
  return (
    <div className={styles.metaGroup}>
      <LineCounts
        addedLines={file.addedLines}
        deletedLines={file.deletedLines}
        unapplied={isUnappliedReceipt(file)}
      />
      <span className={styles.badge} data-tone={statusBadgeTone(file)}>
        {t(outcome)}
      </span>
    </div>
  );
}

function FileBodyContent({
  file,
  committed,
  warnings,
}: {
  readonly file: ParsedFileReceipt;
  readonly committed: boolean;
  readonly warnings: readonly string[];
}): ReactNode {
  const { t } = useMessages(messages);
  const linkTarget = file.moveTo ?? file.path;
  let body: ReactNode = null;
  if (file.diffTruncated) {
    body = <p className={styles.note}>{t("diffTruncated")}</p>;
  } else if (file.diff.length > 0) {
    body = (
      <FileDiffBlock
        diffText={file.diff}
        filePath={linkTarget}
        labelKey={fileSectionLabelKey(file)}
        linkLines={committed && !file.requested}
        unapplied={isUnappliedReceipt(file)}
      />
    );
  } else if (file.content !== undefined) {
    body = <FileContentBlock content={file.content} />;
  }

  return (
    <>
      {warnings.length > 0 ? (
        <ul aria-label={t("warnings")} className={styles.warnings}>
          {warnings.map((warning, index) => (
            <li key={`${file.path}-warn-${index}`}>{warning}</li>
          ))}
        </ul>
      ) : null}
      {body}
    </>
  );
}

function FileReceiptItem({
  file,
  single,
  diagnostics,
  display,
}: {
  readonly file: ParsedFileReceipt;
  readonly single: boolean;
  readonly diagnostics: ToolCall["diagnostics"];
  readonly display: FileDisplayPaths | undefined;
}): ReactNode {
  const committed = file.status === "applied" && !file.preview;
  const warnings = visibleFileWarnings(file, diagnostics);
  const hasBody =
    warnings.length > 0 || file.diff.length > 0 || file.diffTruncated || file.content !== undefined;

  if (single) {
    return (
      <div className={styles.fileSingle} data-apply-edits-file={file.path}>
        <div className={styles.fileSingleHeader}>
          <FilePathHeader display={display} file={file} />
          <FileMeta file={file} />
        </div>
        <FileBodyContent committed={committed} file={file} warnings={warnings} />
      </div>
    );
  }

  return (
    <article className={styles.fileCard} data-apply-edits-file={file.path}>
      <div className={styles.fileCardHeader}>
        <FilePathHeader display={display} file={file} />
        <FileMeta file={file} />
      </div>
      {hasBody ? (
        <div className={styles.fileCardBody}>
          <FileBodyContent committed={committed} file={file} warnings={warnings} />
        </div>
      ) : null}
    </article>
  );
}

function EditBatchDetail({ call }: { readonly call: ToolCall }): ReactNode {
  const { t } = useMessages(messages);
  const tool = APPLY_EDITS_TOOLS.find((name) => name === call.name);
  const parsed = useMemo(
    () =>
      parseBatchDetails(call.details) ??
      (tool === undefined ? undefined : reconstructBatchDetails(tool, call)),
    [call, tool],
  );
  const displayPaths = useMemo(
    () => (tool === undefined || parsed === undefined ? [] : fileDisplayPaths(tool, call, parsed)),
    [call, parsed, tool],
  );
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
        {call.status === "cancelled" ? (
          <div className={styles.previewBanner}>
            <span className={styles.badge} data-tone="neutral">
              {t("canceled")}
            </span>
          </div>
        ) : null}
        {error === undefined ? null : <ErrorBlock text={error} />}
        {hasFiles
          ? parsed.files.map((file, index) => (
              <FileReceiptItem
                diagnostics={call.diagnostics}
                display={displayPaths[index]}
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
