import { useState } from 'react';
import { ArrowDown, ArrowUp, CornerDownLeft, Loader2, Terminal, X } from 'lucide-react';

export interface ActiveSlashCommand {
  command: string;
  sentAt: number;
  baselineClean: string;
}

export type InteractivePanelItem =
  | { kind: 'header'; text: string }
  | { kind: 'subtitle'; text: string }
  | {
      kind: 'option';
      optionIndex: number;
      label: string;
      description?: string;
      isSelected: boolean;
      isCurrent: boolean;
      raw: string;
    }
  | { kind: 'scroll'; direction: 'up' | 'down'; label?: string; extraCount?: number }
  | { kind: 'effort'; text: string }
  | { kind: 'hint'; text: string }
  | { kind: 'text'; text: string };

export interface InteractivePanelData {
  title: string;
  lines: string[];
  items: InteractivePanelItem[];
  optionCount: number;
  selectedOptionIndex: number;
  isInteractive: boolean;
  supportsSessionOnlyKey: boolean;
  waiting: boolean;
  isAutoDetected: boolean;
  signature: string;
}

// eslint-disable-next-line no-control-regex
const STRAY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const PURE_BORDER_RE =
  /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬│┃║╹╻╸╺╵╷|▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟▔▁\-_=~·•*]+$/;
const COPILOT_TAB_BAR_RE =
  /^Current\s{2,}Sessions(?:\s{2,}Issues|\s{2,}Pull requests|\s{2,}Gists|\b)/i;
const TUI_PLACEHOLDER_PROMPT_RE =
  /^[❯›>$]?\s*(?:Type your message|Ask\s+(?:[A-Za-z]+\s+to\s+do\s+)?anything[….!]*|Ask\s+(?:Codex|Claude|Copilot|Gemini|Pi|OpenCode)\b|Ask a question|Send a message|Enter (?:a |your )?(?:message|prompt)|Try\s+"|@path\/to\/file)/i;
const BARE_PROMPT_RE = /^[❯›>$]\s*$/;

const INTERACTIVE_HEADER_RE =
  /^(?:Select|Choose|Pick|Switch)\s+(?:a\s+)?(?:model|models|reasoning|effort|provider|theme|session|permission|permissions|approval|approvals|agent|auth)\b|^Select\s+Model\s+and\s+Effort\b|^Model\s+Selection\b|^Help$|^Keyboard\s+shortcuts\b|^Hotkeys\b|^Session\s+(?:cost|status|usage)\b|^Context\s+Usage\b|^MCP\s+servers?\b|^Settings\b|^Permissions\b|^Connect\s+a?\s*provider\b/i;

const INTERACTIVE_HINT_RE =
  /\benter\s+(?:to\s+)?(?:select|confirm|set\s+as\s+default)\b|\besc\s+(?:to\s+)?(?:back|cancel|exit|close)\b|\besc\/enter\b|\b↑\/↓\b|\buse\s+arrow\s+keys\b|\bpress\s+esc\b|\bpress\s+ctrl\+p\s+to\s+see\s+all\s+available\s+actions\b|\bnavigate\s*·\s*enter\b|\bs\s+to\s+use\s+this\s+session\s+only\b/i;

const EFFORT_SLIDER_RE =
  /(?:^[◐◑◒◓◉○●▌▍▎▏]\s+.*effort\b|←\s*[\/·]?\s*→|\bto\s+adjust\b.*\beffort\b|\beffort\b.*←\s*[\/·]?\s*→|[▌▍▎▏]{2,})/i;

const MORE_ITEMS_SCROLL_RE = /^(?:…|\.{3})\s*\+(\d+)\s+(\w+)/i;

const INTERACTIVE_MENU_SIGNAL_RE =
  /^(?:→|❯|›|▸|►|●)\s+(?:\d+\.\s+\S+|\S+(?:.*(?:✓|✔|\(current\)|\(default\)|\(recommended\))|\s+\[[^\]]+\]))|^Model Name:\s*\S+|^(?:Select|Choose|Pick|Switch)\s+(?:a\s+)?(?:model|models|reasoning|effort|provider|theme|session|permission|approval)\b|\benter\s+(?:to\s+)?(?:select|confirm|set\s+as\s+default)\b|\besc\/enter\b|\b↑\/↓\s+to\s+(?:navigate|select|move)\b|\bpress\s+esc\s+to\s+cancel\b|\bpress\s+ctrl\+p\s+to\s+see\s+all\s+available\s+actions\b/i;

const TERMINAL_STATUS_FOOTER_RE =
  /^(?:\$[\d.]+\s*\([^)]*\)\s*)?\d+(?:\.\d+)?%\/\d+[kKmM]?\s*\([^)]*\)|^~\s+\d+\.\d+\.\d+$|^~$|\bbypass permissions on\b|\bshift\+tab to cycle\b|\|\s*Context\s+\d+[kKmM]?\s*\(\d+%\)|^\[OMC#|\bctx:\[|\bpayload est\s*~|\bconsider \/compact\b|^branch:\S|\bInteractive\s*·\s*Manual Approval\b|\bctrl\+t show reasoning\b|\bSession:\s*[\d.]+\s*AIC\b|\bnew task\?\s*\/clear\b|\btab\s+agents\b.*\bctrl\+p\b|\bno sandbox\b|\bworkspace\s*\(\/directory\)|^\d+\s+tasks?\s*\(\d+\s+done|Scroll wheel is sending arrow keys|\?\s+for\s+shortcuts\b|←\s+for\s+agents\b|\bf2\s+to\s+view\b|\b\d+\s+warnings?\s*·\s*f2\b|\b(?:low|medium|high|xhigh|max)\s*·\s*(?:~[/\\]|[A-Za-z]:[/\\]|\/)|\b\d+%\s+(?:context\s+)?left\b/i;

const PICKER_CURSOR_EVIDENCE_RE =
  /^(?:→|❯|›|▸|►|●)\s+(?:\d+\.\s+\S+|.*(?:✓|✔|\(current\)|\(default\)|\(recommended\)|\(active\)|\[[^\]]+\]))/i;

const HORIZONTAL_DIVIDER_RE = /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘╔╗╚╝▔▁]{8,}/;
const MENU_CURSOR_LINE_RE = /^(?:❯|›|→|▸|►|●)\s+(.+)$/;
const INLINE_SCROLL_NUMBERED_RE = /^([↑↓])\s+(\d+\.\s+\S.*)$/;
const NUMBERED_OPTION_RE = /^(?:[↑↓]\s+)?\d+\.\s+\S+/;
const COMMAND_ECHO_PREFIX_RE = /^(?:❯|›|>|\$)\s*\/[a-zA-Z0-9_.:-]+/;

function isShellBootstrap(line: string, brand: string): boolean {
  if (
    /^Windows PowerShell\b/i.test(line) ||
    /^PowerShell\s+7\b/i.test(line) ||
    /^Copyright\s*\(C\)\s*Microsoft\b/i.test(line) ||
    /^Install the latest PowerShell\b/i.test(line) ||
    /^Try the new cross-platform PowerShell\b/i.test(line) ||
    /^Loading personal and system profiles\b/i.test(line)
  ) {
    return true;
  }
  const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const agentPat = `(?:claude|codex|copilot|gemini|opencode|cursor|cursor-agent|kimi|qwen|grok|devin|cline|droid|amp|kiro|pi|kilo|hermes|qodercli|letta${
    escaped ? `|${escaped}` : ''
  })`;
  return (
    new RegExp(
      `^(?:\\([^)]+\\)\\s*)?PS\\s+[^>]*>\\s*(?:(?:&\\s*)?(?:['"]?[^'"]*[/\\\\])?${agentPat}['"]?(?:\\s+.*)?)?$`,
      'i'
    ).test(line) ||
    new RegExp(
      `^[❯›>$]\\s*(?:&\\s*)?${agentPat}(?:\\s+(?:--?\\S+|resume|continue))*\\s*$`,
      'i'
    ).test(line)
  );
}

function stripTrailingStatusChrome(rawLines: string[], brand: string): string[] {
  let end = rawLines.length - 1;
  while (end >= 0) {
    const trimmed = rawLines[end].trim();
    if (
      !trimmed ||
      PURE_BORDER_RE.test(trimmed) ||
      BARE_PROMPT_RE.test(trimmed) ||
      TERMINAL_STATUS_FOOTER_RE.test(trimmed) ||
      TUI_PLACEHOLDER_PROMPT_RE.test(trimmed) ||
      isShellBootstrap(trimmed, brand)
    ) {
      end--;
      continue;
    }
    break;
  }
  return rawLines.slice(0, end + 1);
}

function cleanPanelContentLines(slice: string[], brand: string): string[] {
  const out: string[] = [];
  for (const rawLine of slice) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (PURE_BORDER_RE.test(trimmed) || COPILOT_TAB_BAR_RE.test(trimmed)) continue;
    if (isShellBootstrap(trimmed, brand)) continue;
    if (TERMINAL_STATUS_FOOTER_RE.test(trimmed)) continue;
    if (TUI_PLACEHOLDER_PROMPT_RE.test(trimmed)) continue;
    if (BARE_PROMPT_RE.test(trimmed)) continue;
    if (trimmed === '↑' || trimmed === '↓') {
      out.push(trimmed);
      continue;
    }
    const unwrapped = rawLine
      .replace(/^\s*[│┃║]\s?/, '')
      .replace(/\s?[│┃║]\s*$/, '')
      .trim();
    if (!unwrapped || PURE_BORDER_RE.test(unwrapped) || TERMINAL_STATUS_FOOTER_RE.test(unwrapped)) {
      continue;
    }
    out.push(unwrapped);
  }
  return out;
}

function splitOptionLabelAndDesc(body: string): { label: string; description?: string } {
  // Collapse TUI column-alignment spaces right after item numbers (e.g. "1.  Default" -> "1. Default")
  const normalized = body.trim().replace(/^(\d+\.)\s+/, '$1 ');
  const wideSplit = normalized.match(/^(.+?)\s{2,}(.+)$/);
  if (wideSplit) {
    return {
      label: wideSplit[1].trim(),
      description: wideSplit[2].replace(/\s{2,}/g, ' ').trim(),
    };
  }
  return { label: normalized };
}

function parseInteractiveMenuItems(lines: string[]): {
  items: InteractivePanelItem[];
  optionCount: number;
  selectedOptionIndex: number;
  isInteractive: boolean;
  supportsSessionOnlyKey: boolean;
} {
  if (lines.length === 0) {
    return {
      items: [],
      optionCount: 0,
      selectedOptionIndex: -1,
      isInteractive: false,
      supportsSessionOnlyKey: false,
    };
  }

  const cursorLineIndices = new Set<number>();
  const numberedLineIndices = new Set<number>();
  let hasHint = false;
  let hasHeader = false;
  let hasStandaloneScrollDown = false;
  let hasInlineScrollDown = false;
  let hasMoreModelsLine = false;
  let supportsSessionOnlyKey = false;

  let hasPickerCursorEvidence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/\bs\s+to\s+use\s+this\s+session\s+only\b/i.test(line)) {
      supportsSessionOnlyKey = true;
    }
    if (line === '↓') {
      hasStandaloneScrollDown = true;
      continue;
    }
    if (MORE_ITEMS_SCROLL_RE.test(line)) {
      hasMoreModelsLine = true;
      continue;
    }
    if (EFFORT_SLIDER_RE.test(line)) {
      hasHint = true;
      continue;
    }
    if (INTERACTIVE_HINT_RE.test(line)) {
      hasHint = true;
      continue;
    }
    if (i <= 2 && INTERACTIVE_HEADER_RE.test(line)) {
      hasHeader = true;
      continue;
    }
    if (COMMAND_ECHO_PREFIX_RE.test(line)) continue;
    if (TUI_PLACEHOLDER_PROMPT_RE.test(line)) continue;
    if (MENU_CURSOR_LINE_RE.test(line)) {
      cursorLineIndices.add(i);
      if (PICKER_CURSOR_EVIDENCE_RE.test(line)) {
        hasPickerCursorEvidence = true;
      }
    } else if (NUMBERED_OPTION_RE.test(line)) {
      numberedLineIndices.add(i);
      const scrollMatch = line.match(INLINE_SCROLL_NUMBERED_RE);
      if (scrollMatch?.[1] === '↓') {
        hasInlineScrollDown = true;
      }
    }
  }

  // Require positive interactive menu evidence (header, navigation hint, numbered list, or picker cursor metadata)
  // so a normal idle prompt like "› Ask Codex to do anything" is NEVER mistaken for an interactive menu!
  const hasMenuStructure =
    hasHeader || hasHint || numberedLineIndices.size >= 2 || hasPickerCursorEvidence;

  const isMetaOrChrome = (line: string): boolean =>
    line === '↑' ||
    line === '↓' ||
    MORE_ITEMS_SCROLL_RE.test(line) ||
    EFFORT_SLIDER_RE.test(line) ||
    INTERACTIVE_HEADER_RE.test(line) ||
    INTERACTIVE_HINT_RE.test(line) ||
    COMMAND_ECHO_PREFIX_RE.test(line) ||
    TUI_PLACEHOLDER_PROMPT_RE.test(line) ||
    TERMINAL_STATUS_FOOTER_RE.test(line) ||
    /^(?:Model Name|Provider|Context|Cost|Pricing|Switch between|Applies to|Use arrow|Press|Tip:|Note:|Search:|Filter:|Type to filter|Current model:|Showing \d+|Effort:|Thinking effort)/i.test(
      line
    ) ||
    /^[•●⏺✻⎿└├⚠←]/.test(line);

  const optionLineIndices = new Set<number>(
    hasMenuStructure ? [...cursorLineIndices, ...numberedLineIndices] : []
  );
  const wrappedDescLineIndices = new Set<number>();

  if (hasMenuStructure && numberedLineIndices.size > 0) {
    const sortedNum = Array.from(numberedLineIndices).sort((a, b) => a - b);
    const firstNum = sortedNum[0];
    const lastNum = sortedNum[sortedNum.length - 1];

    for (let i = firstNum + 1; i < lastNum; i++) {
      if (optionLineIndices.has(i)) continue;
      if (!isMetaOrChrome(lines[i].trim())) {
        wrappedDescLineIndices.add(i);
      }
    }

    for (let i = lastNum + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (isMetaOrChrome(trimmed)) {
        break;
      }
      optionLineIndices.add(i);
    }
  } else if (hasMenuStructure && cursorLineIndices.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < lines.length; i++) {
        if (optionLineIndices.has(i)) continue;
        if (isMetaOrChrome(lines[i].trim())) continue;
        if (optionLineIndices.has(i - 1) || optionLineIndices.has(i + 1)) {
          optionLineIndices.add(i);
          changed = true;
        }
      }
    }
  }

  const items: InteractivePanelItem[] = [];
  let optionCount = 0;
  let selectedOptionIndex = -1;
  let emittedTopScrollUp = false;
  let firstOptionEmitted = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (wrappedDescLineIndices.has(i)) {
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'option') {
        const extra = line.replace(/\s{2,}/g, ' ');
        prev.description = prev.description ? `${prev.description} ${extra}` : extra;
        continue;
      }
    }
    if (line === '↑') {
      let hiddenAbove: number | undefined;
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
        const m = lines[j].trim().match(/^(?:(?:❯|›|→|▸|►|●|↑)\s+)?(\d+)\.\s+/);
        if (m) {
          const n = Number.parseInt(m[1], 10);
          if (n > 1) hiddenAbove = n - 1;
          break;
        }
      }
      emittedTopScrollUp = true;
      items.push({
        kind: 'scroll',
        direction: 'up',
        label: hiddenAbove
          ? `Scroll up (${hiddenAbove} more above)`
          : 'More options above',
        extraCount: hiddenAbove,
      });
      continue;
    }
    if (line === '↓') {
      items.push({ kind: 'scroll', direction: 'down', label: 'More options below', extraCount: 1 });
      continue;
    }
    const moreMatch = line.match(MORE_ITEMS_SCROLL_RE);
    if (moreMatch) {
      const count = Number.parseInt(moreMatch[1], 10) || 1;
      const noun = moreMatch[2] || 'more';
      items.push({
        kind: 'scroll',
        direction: 'down',
        label: `Show +${count} more ${noun}`,
        extraCount: count,
      });
      continue;
    }
    if (i <= 2 && INTERACTIVE_HEADER_RE.test(line)) {
      items.push({ kind: 'header', text: line.replace(/\s{2,}/g, ' · ') });
      continue;
    }
    if (EFFORT_SLIDER_RE.test(line)) {
      items.push({ kind: 'effort', text: line.replace(/\s{2,}/g, ' ') });
      continue;
    }
    if (INTERACTIVE_HINT_RE.test(line) || /^Model Name:\s*/i.test(line)) {
      items.push({ kind: 'hint', text: line.replace(/\s{2,}/g, ' · ') });
      continue;
    }
    if (optionLineIndices.has(i)) {
      const isSelected = cursorLineIndices.has(i);
      const inlineScroll = !isSelected ? line.match(INLINE_SCROLL_NUMBERED_RE) : null;
      const body = isSelected
        ? line.replace(/^(?:❯|›|→|▸|►|●)\s+/, '')
        : inlineScroll
          ? inlineScroll[2]
          : line;

      const numMatch = body.match(/^(\d+)\.\s+/);
      const itemNum = numMatch ? Number.parseInt(numMatch[1], 10) : null;
      if (!firstOptionEmitted && !emittedTopScrollUp) {
        if (itemNum !== null && itemNum > 1) {
          const hiddenAbove = itemNum - 1;
          emittedTopScrollUp = true;
          items.push({
            kind: 'scroll',
            direction: 'up',
            label: `Scroll up (${hiddenAbove} more above)`,
            extraCount: hiddenAbove,
          });
        } else if (inlineScroll?.[1] === '↑') {
          emittedTopScrollUp = true;
          items.push({
            kind: 'scroll',
            direction: 'up',
            label: 'Scroll up for earlier options',
            extraCount: 1,
          });
        }
      }
      firstOptionEmitted = true;

      const isCurrent = /(?:✓|✔|\(current\)|\(active\))/i.test(body);
      const { label, description } = splitOptionLabelAndDesc(body);
      const optIdx = optionCount++;
      if (isSelected) {
        selectedOptionIndex = optIdx;
      }
      items.push({
        kind: 'option',
        optionIndex: optIdx,
        label,
        description,
        isSelected,
        isCurrent,
        raw: line,
      });
      if (inlineScroll?.[1] === '↓' && !hasMoreModelsLine && !hasStandaloneScrollDown && hasInlineScrollDown) {
        items.push({
          kind: 'scroll',
          direction: 'down',
          label: 'Scroll down for more options',
          extraCount: 1,
        });
      }
      continue;
    }
    if (
      items.length > 0 &&
      items[items.length - 1].kind === 'header' &&
      !COMMAND_ECHO_PREFIX_RE.test(line) &&
      !/^[⎿└]/.test(line)
    ) {
      items.push({ kind: 'subtitle', text: line.replace(/\s{2,}/g, ' ') });
      continue;
    }
    items.push({ kind: 'text', text: line.replace(/\s{3,}/g, '  ') });
  }

  const isInteractive = optionCount > 0 || (hasHint && (hasHeader || cursorLineIndices.size > 0));
  return { items, optionCount, selectedOptionIndex, isInteractive, supportsSessionOnlyKey };
}

function sliceActivePanelFromRaw(
  rawText: string,
  brand: string,
  activeSlashCommand?: ActiveSlashCommand | null
): string[] {
  const sanitized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const trimmedLines = stripTrailingStatusChrome(sanitized.split('\n'), brand);
  if (trimmedLines.length === 0) return [];

  const windowStart = Math.max(0, trimmedLines.length - 65);
  const windowLines = trimmedLines.slice(windowStart);

  // Rule 1: Explicit interactive dialog header
  for (let i = windowLines.length - 1; i >= 0; i--) {
    const t = windowLines[i].replace(/^\s*[│┃║]\s?/, '').replace(/\s?[│┃║]\s*$/, '').trim();
    if (INTERACTIVE_HEADER_RE.test(t)) {
      const cleaned = cleanPanelContentLines(windowLines.slice(i), brand);
      if (cleaned.length > 0) return cleaned;
    }
  }

  // Rule 2: Horizontal rule divider separating the bottom interactive dialog from scrollback
  const hasSignalInWindow = windowLines.some((l) => INTERACTIVE_MENU_SIGNAL_RE.test(l.trim()));
  if (hasSignalInWindow || activeSlashCommand) {
    for (let i = windowLines.length - 1; i >= 0; i--) {
      if (!HORIZONTAL_DIVIDER_RE.test(windowLines[i])) continue;
      const below = cleanPanelContentLines(windowLines.slice(i + 1), brand);
      if (below.length > 0 && (activeSlashCommand || below.some((l) => INTERACTIVE_MENU_SIGNAL_RE.test(l)))) {
        return below;
      }
    }
  }

  // Rule 3: Explicit echoed slash command (e.g. "❯ /model" + "⎿ Kept model as ...")
  if (activeSlashCommand) {
    const escapedCmd = activeSlashCommand.command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const echoRe = new RegExp(`^(?:❯|›|>|\\$)\\s*${escapedCmd}(?:\\s|$)`, 'i');
    for (let i = windowLines.length - 1; i >= 0; i--) {
      if (echoRe.test(windowLines[i].trim())) {
        const cleaned = cleanPanelContentLines(windowLines.slice(i), brand);
        if (cleaned.length > 0) return cleaned;
      }
    }

    // Rule 4: Scroll-aware anchor diff against baselineClean
    const currentClean = cleanPanelContentLines(trimmedLines, brand);
    const baseClean = cleanPanelContentLines(
      stripTrailingStatusChrome(
        activeSlashCommand.baselineClean
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n')
          .replace(STRAY_ANSI_RE, '')
          .split('\n'),
        brand
      ),
      brand
    );
    if (baseClean.length > 0 && currentClean.length > 0) {
      for (let bIdx = baseClean.length - 1; bIdx >= Math.max(0, baseClean.length - 6); bIdx--) {
        const anchor = baseClean[bIdx];
        const matchIdx = currentClean.lastIndexOf(anchor);
        if (matchIdx !== -1 && matchIdx < currentClean.length - 1) {
          return currentClean.slice(matchIdx + 1).slice(-28);
        }
      }
    }
    return currentClean.slice(-18);
  }

  // Auto-detect fallback when no header or divider existed
  const cleanedWindow = cleanPanelContentLines(windowLines, brand);
  const firstSignal = cleanedWindow.findIndex((l) => INTERACTIVE_MENU_SIGNAL_RE.test(l));
  if (firstSignal === -1) return [];
  return cleanedWindow.slice(Math.max(0, firstSignal - 2)).slice(-24);
}

export function extractInteractiveCommandPanel(
  clean: string,
  brand: string,
  activeSlashCommand?: ActiveSlashCommand | null
): InteractivePanelData | null {
  if (activeSlashCommand) {
    const unchanged = clean.trim() === activeSlashCommand.baselineClean.trim();
    if (unchanged) {
      return {
        title: activeSlashCommand.command,
        lines: [],
        items: [],
        optionCount: 0,
        selectedOptionIndex: -1,
        isInteractive: true,
        supportsSessionOnlyKey: false,
        waiting: true,
        isAutoDetected: false,
        signature: `wait:${activeSlashCommand.command}:${activeSlashCommand.sentAt}`,
      };
    }

    const lines = sliceActivePanelFromRaw(clean, brand, activeSlashCommand);
    if (lines.length === 0) return null;
    const { items, optionCount, selectedOptionIndex, isInteractive, supportsSessionOnlyKey } =
      parseInteractiveMenuItems(lines);
    return {
      title: activeSlashCommand.command,
      lines,
      items,
      optionCount,
      selectedOptionIndex,
      isInteractive,
      supportsSessionOnlyKey,
      waiting: false,
      isAutoDetected: false,
      signature: lines.join('\n'),
    };
  }

  const lines = sliceActivePanelFromRaw(clean, brand, null);
  if (lines.length === 0) return null;
  const { items, optionCount, selectedOptionIndex, isInteractive, supportsSessionOnlyKey } =
    parseInteractiveMenuItems(lines);
  if (!isInteractive) return null;

  const inferredTitle = lines.some((l) => /\bmodel\b/i.test(l))
    ? '/model'
    : lines.some((l) => /\bhelp\b/i.test(l))
      ? '/help'
      : 'Interactive Menu';

  return {
    title: inferredTitle,
    lines,
    items,
    optionCount,
    selectedOptionIndex,
    isInteractive,
    supportsSessionOnlyKey,
    waiting: false,
    isAutoDetected: true,
    signature: lines.join('\n'),
  };
}

export function InteractiveCommandCard({
  panel,
  onSendKeys,
  onDismiss,
  onSwitchToTerm,
}: {
  panel: InteractivePanelData;
  onSendKeys?: (keys: string[]) => Promise<void> | void;
  onDismiss: () => void;
  onSwitchToTerm?: () => void;
}) {
  const [sending, setSending] = useState(false);

  const sendKeySequence = async (keys: string[], dismissAfter = false) => {
    if (!onSendKeys || keys.length === 0 || sending) return;
    setSending(true);
    try {
      await onSendKeys(keys);
      if (dismissAfter) {
        onDismiss();
      }
    } finally {
      window.setTimeout(() => setSending(false), 140);
    }
  };

  const handleOptionTap = (optionIndex: number, isSelected: boolean) => {
    if (!onSendKeys || sending) return;
    if (isSelected) {
      void sendKeySequence(['Enter']);
      return;
    }
    if (panel.selectedOptionIndex >= 0) {
      const delta = optionIndex - panel.selectedOptionIndex;
      if (delta !== 0) {
        const key = delta > 0 ? 'Down' : 'Up';
        const steps = Math.min(50, Math.abs(delta));
        void sendKeySequence(Array.from({ length: steps }, () => key));
        return;
      }
    }
    void sendKeySequence(['Enter']);
  };

  const handleScrollPage = (direction: 'up' | 'down', extraCount?: number) => {
    if (!onSendKeys || sending) return;
    const overshoot = extraCount !== undefined ? Math.max(1, Math.min(3, extraCount)) : 1;
    if (direction === 'down') {
      const toBottomEdge =
        panel.selectedOptionIndex >= 0 && panel.optionCount > 0
          ? Math.max(0, panel.optionCount - 1 - panel.selectedOptionIndex)
          : 0;
      const steps = Math.min(50, Math.max(1, toBottomEdge + overshoot));
      void sendKeySequence(Array.from({ length: steps }, () => 'Down'));
    } else {
      const toTopEdge = panel.selectedOptionIndex >= 0 ? panel.selectedOptionIndex : 0;
      const steps = Math.min(50, Math.max(1, toTopEdge + overshoot));
      void sendKeySequence(Array.from({ length: steps }, () => 'Up'));
    }
  };

  const handleCloseButton = () => {
    if (panel.isInteractive && !panel.waiting && onSendKeys) {
      void sendKeySequence(['Escape'], true);
      return;
    }
    onDismiss();
  };

  return (
    <div
      data-testid="interactive-command-panel"
      className="rounded-2xl border border-emerald-500/30 bg-[#101218] shadow-lg shadow-black/40"
    >
      <div className="flex items-center justify-between gap-2 rounded-t-2xl border-b border-white/[0.08] bg-emerald-500/[0.07] px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span className="truncate font-mono text-[12px] font-semibold text-emerald-200">
            {panel.title}
          </span>
          {panel.isInteractive ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-400/25 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
              Interactive
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/10 bg-white/[0.05] px-1.5 py-0.5 text-[10px] font-medium text-zinc-300">
              Output
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onSwitchToTerm && (
            <button
              type="button"
              onClick={onSwitchToTerm}
              className="rounded-lg border border-white/10 bg-white/[0.05] px-2 py-1 text-[10.5px] font-medium text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
            >
              Term
            </button>
          )}
          <button
            type="button"
            onClick={handleCloseButton}
            aria-label="Dismiss command output"
            className="flex h-6 w-6 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-zinc-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {panel.waiting ? (
        <div className="flex items-center gap-2 px-3.5 py-3 text-xs text-zinc-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
          <span>Waiting for {panel.title} output…</span>
        </div>
      ) : (
        <div data-testid="interactive-panel-list" className="min-w-0 space-y-1 overflow-x-clip px-3 py-2.5">
          {panel.items.map((item, i) => {
            if (item.kind === 'header') {
              return (
                <div
                  key={i}
                  className="px-1 pt-0.5 pb-0.5 text-[13.5px] font-semibold text-zinc-100"
                >
                  {item.text}
                </div>
              );
            }
            if (item.kind === 'subtitle') {
              return (
                <p key={i} className="px-1 pb-1 text-[11.5px] leading-snug text-zinc-400">
                  {item.text}
                </p>
              );
            }
            if (item.kind === 'scroll') {
              const isUp = item.direction === 'up';
              return (
                <button
                  key={i}
                  type="button"
                  data-testid={isUp ? 'interactive-scroll-up' : 'interactive-scroll-down'}
                  disabled={sending || !onSendKeys}
                  onClick={() => handleScrollPage(item.direction, item.extraCount)}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] py-1.5 text-[11.5px] font-medium text-emerald-200 transition-colors hover:border-emerald-400/40 hover:bg-emerald-500/[0.13] active:scale-[0.99] disabled:opacity-50"
                >
                  {isUp ? <ArrowUp className="h-3.5 w-3.5" /> : <ArrowDown className="h-3.5 w-3.5" />}
                  <span>
                    {item.label || (isUp ? 'More options above' : 'More options below')}
                  </span>
                </button>
              );
            }
            if (item.kind === 'effort') {
              return (
                <div
                  key={i}
                  className="mt-1 flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-1.5"
                >
                  <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-zinc-300">
                    {item.text.replace(/\s*←\s*[\/·]?\s*→.*$/i, '').trim()}
                  </span>
                  {onSendKeys && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={sending}
                        onClick={() => void sendKeySequence(['Left'])}
                        aria-label="Decrease effort"
                        className="flex h-7 w-8 items-center justify-center rounded-lg border border-white/12 bg-[#171820] font-mono text-xs text-zinc-200 hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
                      >
                        ←
                      </button>
                      <button
                        type="button"
                        disabled={sending}
                        onClick={() => void sendKeySequence(['Right'])}
                        aria-label="Increase effort"
                        className="flex h-7 w-8 items-center justify-center rounded-lg border border-white/12 bg-[#171820] font-mono text-xs text-zinc-200 hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
                      >
                        →
                      </button>
                    </div>
                  )}
                </div>
              );
            }
            if (item.kind === 'option') {
              return (
                <button
                  key={i}
                  type="button"
                  data-testid="interactive-menu-option"
                  data-selected={item.isSelected ? 'true' : 'false'}
                  disabled={sending || !onSendKeys}
                  onClick={() => handleOptionTap(item.optionIndex, item.isSelected)}
                  className={`flex w-full min-w-0 items-start gap-2.5 overflow-hidden rounded-xl border px-3 py-2 text-left transition-all active:scale-[0.99] disabled:opacity-60 ${
                    item.isSelected
                      ? 'border-emerald-400/45 bg-emerald-500/[0.14] text-emerald-50 shadow-sm'
                      : 'border-white/[0.06] bg-white/[0.02] text-zinc-200 hover:border-white/15 hover:bg-white/[0.06]'
                  }`}
                >
                  <span
                    className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                      item.isSelected
                        ? 'bg-emerald-400 text-zinc-950'
                        : 'border border-white/15 text-zinc-500'
                    }`}
                  >
                    {item.isSelected ? '›' : ''}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[13px] font-semibold leading-snug break-words [overflow-wrap:anywhere]">
                        {item.label}
                      </span>
                      {item.isCurrent && (
                        <span className="rounded-md border border-emerald-400/30 bg-emerald-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-300">
                          current
                        </span>
                      )}
                      {item.isSelected && (
                        <span className="ml-auto text-[10px] font-medium text-emerald-300/90">
                          Tap to select
                        </span>
                      )}
                    </div>
                    {item.description && (
                      <p
                        className={`mt-0.5 text-[11.5px] leading-snug break-words [overflow-wrap:anywhere] ${
                          item.isSelected ? 'text-emerald-100/80' : 'text-zinc-400'
                        }`}
                      >
                        {item.description}
                      </p>
                    )}
                  </div>
                </button>
              );
            }
            if (item.kind === 'hint') {
              return (
                <div
                  key={i}
                  className="px-1 pt-1 text-[11px] leading-snug text-zinc-500 break-words [overflow-wrap:anywhere]"
                >
                  {item.text}
                </div>
              );
            }
            return (
              <div
                key={i}
                className="rounded-lg bg-white/[0.02] px-2 py-1 font-mono text-[12px] leading-relaxed text-zinc-200 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
              >
                {item.text}
              </div>
            );
          })}
        </div>
      )}

      {onSendKeys && panel.isInteractive && (
        <div className="sticky bottom-0 z-10 flex items-center gap-1 overflow-x-auto rounded-b-2xl border-t border-white/[0.08] bg-[#0e1016]/95 px-2.5 py-2 backdrop-blur-md">
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Up'])}
            aria-label="Move selection up"
            className="inline-flex h-8 min-w-[34px] shrink-0 items-center justify-center rounded-xl border border-white/12 bg-[#171820] px-2 text-zinc-100 transition-all hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Down'])}
            aria-label="Move selection down"
            className="inline-flex h-8 min-w-[34px] shrink-0 items-center justify-center rounded-xl border border-white/12 bg-[#171820] px-2 text-zinc-100 transition-all hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Enter'])}
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-xl bg-emerald-500 px-2.5 text-xs font-semibold text-zinc-950 transition-all hover:bg-emerald-400 active:scale-95 disabled:opacity-50"
          >
            <CornerDownLeft className="h-3.5 w-3.5 stroke-[2.5]" />
            <span>Select</span>
          </button>
          {panel.supportsSessionOnlyKey && (
            <button
              type="button"
              disabled={sending}
              onClick={() => void sendKeySequence(['s'])}
              title="Apply to this session only (s)"
              className="inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/12 px-2 text-[11.5px] font-medium text-emerald-200 transition-all hover:bg-emerald-500/20 active:scale-95 disabled:opacity-50"
            >
              This session
            </button>
          )}
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Tab'])}
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-white/12 bg-[#171820] px-2 font-mono text-[11.5px] font-medium text-zinc-200 transition-all hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
          >
            Tab
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Escape'], true)}
            className="ml-auto inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/12 px-2 font-mono text-[11.5px] font-medium text-rose-200 transition-all hover:bg-rose-500/20 active:scale-95 disabled:opacity-50"
          >
            Esc
          </button>
        </div>
      )}
    </div>
  );
}
