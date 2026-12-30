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
import { type ReactNode, useCallback, useId, useMemo, useState } from "react";
import {
  type FileDisplayPaths,
  fileDisplayPaths,
  parseBatchDetails,
  type ParsedFileReceipt,
  reconstructBatchDetails,
} from "./card-receipts.ts";
import {
  callErrorText,
  createEditingCardWords,
  filePathRules,
  fileSectionLabelKey,
  fileStatusKey,
  moveHeader,
  visibleFileWarnings,
} from "./card-words.ts";
import styles from "./cards.module.css";
import { APPLY_EDITS_TOOLS, type ApplyEditsTool } from "./contract.ts";
import {
  linesOf,
  type ParsedDiffLine,
  type ParsedUnifiedDiff,
  parseUnifiedDiff,
  sliceParsedDiff,
  textLines,
} from "./diff-parser.ts";
import { messages } from "./messages.ts";

const DEFAULT_COLLAPSED_LINES = 12;
const NO_COLORS: CodeColors = { from: 0, lines: [] };
const plainLineTokens = new WeakMap<ParsedDiffLine, HighlightedLines[number]>();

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
    let tokens = plainLineTokens.get(line);
    if (tokens === undefined) {
      tokens = [{ content: line.code }];
      plainLineTokens.set(line, tokens);
    }
    return tokens;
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
  if (oldColors.lines.length === 0 && newColors.lines.length === 0) {
    return NO_COLORS;
  }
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

function keyedWarnings(
  filePath: string,
  warnings: readonly string[],
): readonly { readonly key: string; readonly text: string }[] {
  const counts = new Map<string, number>();
  return warnings.map((warning) => {
    const occurrence = (counts.get(warning) ?? 0) + 1;
    counts.set(warning, occurrence);
    return { key: `${filePath}\0${warning}\0${occurrence}`, text: warning };
  });
}

function keyedFileReceipts(
  files: readonly ParsedFileReceipt[],
  displayPaths: readonly FileDisplayPaths[],
): readonly {
  readonly key: string;
  readonly file: ParsedFileReceipt;
  readonly display: FileDisplayPaths | undefined;
}[] {
  const counts = new Map<string, number>();
  return files.map((file, index) => {
    const baseKey = `${file.path}\0${file.moveTo ?? ""}\0${file.operation ?? ""}`;
    const occurrence = (counts.get(baseKey) ?? 0) + 1;
    counts.set(baseKey, occurrence);
    return {
      key: `${baseKey}\0${occurrence}`,
      file,
      display: displayPaths[index],
    };
  });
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
      className={styles["counts"]}
      data-apply-edits-unapplied={unapplied === true ? "" : undefined}
    >
      {added > 0 ? <span className={styles["added"]}>{`+${formatNumber(added)}`}</span> : null}
      {deleted > 0 ? (
        <span className={styles["removed"]}>{`−${formatNumber(deleted)}`}</span>
      ) : null}
    </span>
  );
}

function LinkedPath({ label, path }: { readonly label: string; readonly path: string }): ReactNode {
  const { t } = useMessages(messages);
  const open = useFileLink(path);
  if (open === undefined) {
    return <span className={styles["pathText"]}>{label}</span>;
  }
  return (
    <button
      aria-label={t("openFile", label)}
      className={styles["pathLink"]}
      onClick={(event) => {
        open(undefined, event.currentTarget);
      }}
      type="button"
    >
      {label}
    </button>
  );
}

type OpenFile = ReturnType<typeof useFileLink>;
type LineLabel = (line: number) => string;

function WithFileLink({
  file,
  children,
}: {
  readonly file: string;
  readonly children: (open: OpenFile) => ReactNode;
}): ReactNode {
  return children(useFileLink(file));
}

function GutterLine({
  sign,
  line,
  oldLine,
  lineWidth,
  open,
  label,
}: {
  readonly sign: string;
  readonly line: number | undefined;
  readonly oldLine: number | undefined;
  readonly lineWidth: number;
  readonly open: OpenFile;
  readonly label: LineLabel;
}): ReactNode {
  if (sign.length === 0) {
    return null;
  }
  const displayed = line ?? oldLine;
  if (displayed === undefined) {
    const pad = lineWidth > 0 ? " ".repeat(lineWidth) : "";
    return <span className={styles["gutter"]}>{`${sign}${pad}`}</span>;
  }
  const numberText = String(displayed);
  const pad = " ".repeat(Math.max(0, lineWidth - numberText.length));
  if (line === undefined || line < 1 || open === undefined) {
    return <span className={styles["gutter"]}>{`${sign}${pad}${numberText}`}</span>;
  }
  return (
    <span className={styles["gutter"]}>
      <button
        aria-label={label(line)}
        className={styles["lineLink"]}
        data-apply-edits-line={line}
        onClick={(event) => {
          open(line, event.currentTarget);
        }}
        type="button"
      >
        <span>
          {`${sign}${pad}`}
          <span className={styles["lineNumber"]}>{numberText}</span>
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
  const labelId = useId();
  const snippetId = useId();
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => textLines(text), [text]);
  const cut = lines.length > DEFAULT_COLLAPSED_LINES;
  const visibleText = useMemo(() => {
    if (expanded || !cut) {
      return text;
    }
    return lines.slice(0, DEFAULT_COLLAPSED_LINES).join("\n");
  }, [cut, expanded, lines, text]);
  const snippetState = resolveSnippetState(expanded, cut);

  return (
    <section
      aria-labelledby={labelId}
      className={styles["section"]}
      data-apply-edits-error={error === true ? "" : undefined}
    >
      <div className={styles["head"]}>
        <span className={styles["label"]} id={labelId}>
          {label}
        </span>
        <CopyButton
          aria-label={t("copy")}
          className={styles["copyButton"]}
          density="compact"
          value={text}
        />
      </div>
      <CodeSnippet
        className={styles["snippet"]}
        data-apply-edits-state={snippetState}
        id={snippetId}
      >
        <span className={styles["lines"]}>{visibleText}</span>
      </CodeSnippet>
      {cut ? (
        <Button
          aria-controls={snippetId}
          aria-expanded={expanded}
          className={styles["toggle"]}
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

function DiffLines({
  visible,
  colors,
  open,
  label,
  onShown,
}: {
  readonly visible: ParsedUnifiedDiff;
  readonly colors: CodeColors;
  readonly open: OpenFile;
  readonly label: LineLabel;
  readonly onShown: (shown: ShownLines) => void;
}): ReactNode {
  const lineWidth = useMemo(() => maxLineNumberWidth(visible.lines), [visible.lines]);
  const renderLine = useCallback(
    (index: number, content: ReactNode): ReactNode => {
      const entry = visible.lines[index];
      return (
        <span className={styles["diffLine"]} data-diff={entry?.kind ?? "same"}>
          <GutterLine
            label={label}
            line={entry?.line}
            lineWidth={lineWidth}
            oldLine={entry?.oldLine}
            open={open}
            sign={entry?.sign ?? ""}
          />
          <span className={styles["diffCode"]}>{content}</span>
        </span>
      );
    },
    [label, lineWidth, open, visible],
  );
  return <CodeLines colors={colors} line={renderLine} lines={visible.contents} onShown={onShown} />;
}

function FileDiffBlock({
  diffText,
  parsed,
  filePath,
  labelKey,
  linkLines,
  unapplied,
}: {
  readonly diffText: string;
  readonly parsed: ParsedUnifiedDiff;
  readonly filePath: string;
  readonly labelKey: ReturnType<typeof fileSectionLabelKey>;
  readonly linkLines: boolean;
  readonly unapplied: boolean;
}): ReactNode {
  const { t } = useMessages(messages);
  const labelId = useId();
  const snippetId = useId();
  const [expanded, setExpanded] = useState(false);
  const [shown, setShown] = useState<ShownLines | undefined>(undefined);
  const cut = parsed.lines.length > DEFAULT_COLLAPSED_LINES;
  const visible = useMemo(() => {
    if (expanded || !cut) {
      return parsed;
    }
    return sliceParsedDiff(parsed, DEFAULT_COLLAPSED_LINES);
  }, [cut, expanded, parsed]);
  const snippetState = resolveSnippetState(expanded, cut);

  const language = codeLanguage(filePath);
  const effectiveShown = effectiveShownLines(shown, visible.lines.length);
  const oldColors = useCodeColors(
    visible.oldText,
    visible.lines.some((entry) => !entry.plain && entry.oldIndex !== undefined)
      ? language
      : undefined,
    sideShown(visible, "oldIndex", effectiveShown),
  );
  const newColors = useCodeColors(
    visible.newText,
    visible.lines.some((entry) => !entry.plain && entry.newIndex !== undefined)
      ? language
      : undefined,
    sideShown(visible, "newIndex", effectiveShown),
  );

  const colors = useMemo<CodeColors>(
    () => mergeDiffColors(visible, oldColors, newColors, effectiveShown),
    [effectiveShown, newColors, oldColors, visible],
  );

  const label = useCallback((line: number) => t("openLine", line), [t]);
  const renderLines = (open: OpenFile): ReactNode => (
    <DiffLines colors={colors} label={label} onShown={setShown} open={open} visible={visible} />
  );

  return (
    <section aria-labelledby={labelId} className={styles["section"]}>
      <div className={styles["head"]}>
        <span className={styles["label"]} id={labelId}>
          {t(labelKey)}
        </span>
        <CopyButton
          aria-label={t("copy")}
          className={styles["copyButton"]}
          density="compact"
          value={diffText}
        />
      </div>
      <CodeSnippet
        className={styles["snippet"]}
        data-apply-edits-state={snippetState}
        data-apply-edits-unapplied={unapplied ? "" : undefined}
        data-language="diff"
        id={snippetId}
      >
        <span className={styles["lines"]} data-apply-edits-lines="">
          {linkLines ? (
            <WithFileLink file={filePath}>{renderLines}</WithFileLink>
          ) : (
            renderLines(undefined)
          )}
        </span>
      </CodeSnippet>
      {cut ? (
        <Button
          aria-controls={snippetId}
          aria-expanded={expanded}
          className={styles["toggle"]}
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
    <div className={styles["pathGroup"]}>
      {rules.linkSource ? (
        <LinkedPath label={displayPath} path={file.path} />
      ) : (
        <span className={styles["pathText"]}>{displayPath}</span>
      )}
      {move === undefined || displayMoveTo === undefined ? null : (
        <>
          <span aria-hidden={move.arrowAriaHidden} className={styles["moveArrow"]}>
            {move.arrow}
          </span>
          <span className={styles["srOnly"]}>{move.hiddenLabel}</span>
          {rules.linkTarget ? (
            <LinkedPath label={displayMoveTo} path={move.target} />
          ) : (
            <span className={styles["pathText"]}>{displayMoveTo}</span>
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
    <div className={styles["metaGroup"]}>
      <LineCounts
        addedLines={file.addedLines}
        deletedLines={file.deletedLines}
        unapplied={isUnappliedReceipt(file)}
      />
      <span className={styles["badge"]} data-tone={statusBadgeTone(file)}>
        {t(outcome)}
      </span>
    </div>
  );
}

function FileBodyContent({
  file,
  parsed,
  committed,
  warnings,
}: {
  readonly file: ParsedFileReceipt;
  readonly parsed: ParsedUnifiedDiff | undefined;
  readonly committed: boolean;
  readonly warnings: readonly string[];
}): ReactNode {
  const { t } = useMessages(messages);
  const linkTarget = file.moveTo ?? file.path;
  let body: ReactNode = null;
  if (file.diffTruncated) {
    body = <p className={styles["note"]}>{t("diffTruncated")}</p>;
  } else if (parsed !== undefined && parsed.lines.length > 0) {
    body = (
      <FileDiffBlock
        diffText={file.diff}
        filePath={linkTarget}
        labelKey={fileSectionLabelKey(file)}
        linkLines={committed && !file.requested && file.operation !== "delete"}
        parsed={parsed}
        unapplied={isUnappliedReceipt(file)}
      />
    );
  } else if (file.content !== undefined) {
    body = <FileContentBlock content={file.content} />;
  }
  const warningItems = keyedWarnings(file.path, warnings);

  return (
    <>
      {warningItems.length > 0 ? (
        <ul aria-label={t("warnings")} className={styles["warnings"]}>
          {warningItems.map(({ key, text }) => (
            <li key={key}>{text}</li>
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
  const { diff, operation, requested } = file;
  const numbered = !requested || operation === "create";
  const parsed = useMemo(
    () => (diff.length === 0 ? undefined : parseUnifiedDiff(linesOf(diff), { numbered })),
    [diff, numbered],
  );
  const hasBody =
    warnings.length > 0 ||
    (parsed !== undefined && parsed.lines.length > 0) ||
    file.diffTruncated ||
    file.content !== undefined;

  if (single) {
    return (
      <div className={styles["fileSingle"]} data-apply-edits-file={file.path}>
        <div className={styles["fileSingleHeader"]}>
          <FilePathHeader display={display} file={file} />
          <FileMeta file={file} />
        </div>
        {hasBody ? (
          <FileBodyContent committed={committed} file={file} parsed={parsed} warnings={warnings} />
        ) : null}
      </div>
    );
  }

  return (
    <article className={styles["fileCard"]} data-apply-edits-file={file.path}>
      <div className={styles["fileCardHeader"]}>
        <FilePathHeader display={display} file={file} />
        <FileMeta file={file} />
      </div>
      {hasBody ? (
        <div className={styles["fileCardBody"]}>
          <FileBodyContent committed={committed} file={file} parsed={parsed} warnings={warnings} />
        </div>
      ) : null}
    </article>
  );
}

function EditBatchDetail({ call }: { readonly call: ToolCall }): ReactNode {
  const { t } = useMessages(messages);
  const { args, details } = call;
  const tool = APPLY_EDITS_TOOLS.find((name) => name === call.name);
  const parsed = useMemo(() => {
    const receipt = parseBatchDetails(details);
    return tool === undefined ? receipt : reconstructBatchDetails(tool, { args }, receipt);
  }, [details, args, tool]);
  const displayPaths = useMemo(
    () =>
      tool === undefined || parsed === undefined ? [] : fileDisplayPaths(tool, { args }, parsed),
    [args, parsed, tool],
  );
  const error = callErrorText(call, parsed);
  const hasFiles = parsed !== undefined && parsed.files.length > 0;
  const singleFile = parsed !== undefined && parsed.files.length === 1;
  const batchPreview = parsed?.preview === true;
  const fileItems = hasFiles ? keyedFileReceipts(parsed.files, displayPaths) : [];

  return (
    <FileLinks session={call.session}>
      <div className={styles["detail"]} data-apply-edits-detail="">
        {batchPreview ? (
          <div className={styles["previewBanner"]}>
            <span className={styles["badge"]} data-tone="information">
              {t("preview")}
            </span>
            <p className={styles["note"]}>{t("previewNote")}</p>
          </div>
        ) : null}
        {call.status === "cancelled" ? (
          <div className={styles["previewBanner"]}>
            <span className={styles["badge"]} data-tone="neutral">
              {t("canceled")}
            </span>
          </div>
        ) : null}
        {error === undefined ? null : <ErrorBlock text={error} />}
        {fileItems.map(({ key, file, display }) => (
          <FileReceiptItem
            diagnostics={call.diagnostics}
            display={display}
            file={file}
            key={key}
            single={singleFile}
          />
        ))}
        {!hasFiles && error === undefined && call.output.length > 0 ? (
          <CodeSnippet className={styles["snippet"]}>
            <span className={styles["lines"]}>{call.output}</span>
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
