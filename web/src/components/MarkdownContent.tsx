import { Fragment, memo, useCallback, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

interface MarkdownContentProps {
  content: string;
  className?: string;
}

type MdBlock =
  | { type: 'code'; lang: string; content: string }
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'hr' }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; start: number; items: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'paragraph'; text: string };

const SAFE_URL_RE = /^(?:https?:\/\/|mailto:)/i;

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function parseBlocks(raw: string): MdBlock[] {
  const lines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})([\w.+-]*)\s*$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const closeLine = lines[i].trim();
        if (
          closeLine.length >= fenceLen &&
          closeLine.startsWith(fenceChar.repeat(fenceLen)) &&
          new RegExp(`^${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`).test(closeLine)
        ) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'code', lang, content: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
      blocks.push({ type: 'heading', level, text: headingMatch[2] });
      i++;
      continue;
    }

    // Table (header row + separator row)
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      const startI = i;
      while (i < lines.length) {
        const ulMatch = lines[i].match(/^\s*[-*+]\s+(.+)$/);
        if (ulMatch) {
          items.push(ulMatch[1]);
          i++;
        } else if (lines[i].startsWith('  ') && lines[i].trim() && items.length > 0) {
          items[items.length - 1] += '\n' + lines[i].trim();
          i++;
        } else {
          break;
        }
      }
      if (i === startI) {
        i++;
      } else {
        blocks.push({ type: 'ul', items });
      }
      continue;
    }

    // Ordered list
    const olFirst = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
    if (olFirst) {
      const start = Number.parseInt(olFirst[1], 10) || 1;
      const items: string[] = [olFirst[2]];
      i++;
      while (i < lines.length) {
        const olNext = lines[i].match(/^\s*\d+[.)]\s+(.+)$/);
        if (olNext) {
          items.push(olNext[1]);
          i++;
        } else if (lines[i].startsWith('  ') && lines[i].trim() && items.length > 0) {
          items[items.length - 1] += '\n' + lines[i].trim();
          i++;
        } else {
          break;
        }
      }
      blocks.push({ type: 'ol', start, items });
      continue;
    }

    // Paragraph: collect contiguous lines until a block boundary
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i];
      const nextTrimmed = next.trim();
      if (
        !nextTrimmed ||
        /^(`{3,}|~{3,})/.test(nextTrimmed) ||
        /^#{1,4}\s+/.test(nextTrimmed) ||
        /^(?:[-*_]\s*){3,}$/.test(nextTrimmed) ||
        /^>\s?/.test(nextTrimmed) ||
        /^\s*[-*+]\s+/.test(next) ||
        /^\s*\d+[.)]\s+/.test(next) ||
        (nextTrimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(next);
      i++;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

// Inline Markdown tokenizer: code spans, markdown links, bare URLs, bold, italic, strikethrough.
const INLINE_TOKEN_SOURCE =
  '(`[^`\\n]+`)|(\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\))|(https?:\\/\\/[^\\s<>"\'`)\\]]+)|(\\*\\*([^*\\n]+)\\*\\*|__([^_\\n]+)__)|(~~([^~\\n]+)~~)|(\\*([^*\\n]+)\\*)';

function renderInlineText(text: string, keyPrefix: string, depth = 0): ReactNode[] {
  if (depth > 4) return [text];

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let tokenIdx = 0;

  // Use a fresh RegExp per call so recursive calls never clobber outer lastIndex
  const re = new RegExp(INLINE_TOKEN_SOURCE, 'g');
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${keyPrefix}-${tokenIdx++}`;
    const [full, codeSpan, , linkLabel, linkHref, bareUrl, , boldA, boldB, , strikeText, , italicText] =
      match;

    if (codeSpan) {
      nodes.push(
        <code
          key={key}
          className="rounded-md border border-white/[0.08] bg-white/[0.06] px-1.5 py-0.5 font-mono text-[0.87em] text-zinc-100 break-words [overflow-wrap:anywhere]"
        >
          {codeSpan.slice(1, -1)}
        </code>
      );
    } else if (linkLabel && linkHref) {
      if (SAFE_URL_RE.test(linkHref)) {
        nodes.push(
          <a
            key={key}
            href={linkHref}
            target="_blank"
            rel="noreferrer"
            className="text-sky-400 underline decoration-sky-400/40 underline-offset-2 transition-colors hover:text-sky-300"
          >
            {linkLabel}
          </a>
        );
      } else {
        nodes.push(linkLabel);
      }
    } else if (bareUrl) {
      // Trim trailing punctuation like '.', ',', ';', ':' that isn't part of the URL
      let url = bareUrl;
      let trailing = '';
      while (url.length > 0 && /[.,;:!?]$/.test(url)) {
        trailing = url[url.length - 1] + trailing;
        url = url.slice(0, -1);
      }
      nodes.push(
        <Fragment key={key}>
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="text-sky-400 underline decoration-sky-400/40 underline-offset-2 break-all transition-colors hover:text-sky-300"
          >
            {url}
          </a>
          {trailing}
        </Fragment>
      );
    } else if (boldA !== undefined || boldB !== undefined) {
      nodes.push(
        <strong key={key} className="font-semibold text-zinc-50">
          {renderInlineText(boldA ?? boldB, `${key}-b`, depth + 1)}
        </strong>
      );
    } else if (strikeText !== undefined) {
      nodes.push(
        <del key={key} className="text-zinc-400 line-through">
          {renderInlineText(strikeText, `${key}-s`, depth + 1)}
        </del>
      );
    } else if (italicText !== undefined) {
      nodes.push(
        <em key={key} className="italic text-zinc-200">
          {renderInlineText(italicText, `${key}-i`, depth + 1)}
        </em>
      );
    } else {
      nodes.push(full);
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function renderMultilineInline(text: string, keyPrefix: string): ReactNode {
  const lines = text.split('\n');
  if (lines.length === 1) {
    return renderInlineText(lines[0], keyPrefix);
  }
  return lines.map((line, idx) => (
    <Fragment key={`${keyPrefix}-l${idx}`}>
      {idx > 0 && <br />}
      {renderInlineText(line, `${keyPrefix}-l${idx}`)}
    </Fragment>
  ));
}

function CodeBlockCard({ lang, content }: { lang: string; content: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }, [content]);

  return (
    <div className="my-2.5 max-w-full overflow-hidden rounded-xl border border-white/[0.08] bg-[#0e0e13] shadow-sm">
      <div className="flex items-center justify-between border-b border-white/[0.06] bg-white/[0.025] px-3 py-1.5">
        <span className="font-mono text-[11px] font-medium text-zinc-400">
          {lang || 'code'}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-zinc-400 transition-colors hover:bg-white/[0.08] hover:text-zinc-100 active:scale-95"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              <span className="text-emerald-300">Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="w-full overflow-x-auto px-3.5 py-3 font-mono text-[12.5px] leading-[1.6] text-zinc-200 whitespace-pre">
        <code>{content}</code>
      </pre>
    </div>
  );
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  className = '',
}: MarkdownContentProps) {
  const blocks = parseBlocks(content);
  if (blocks.length === 0) return null;

  return (
    <div
      className={`min-w-0 max-w-full space-y-2.5 text-[15px] leading-[1.65] text-zinc-200 break-words [overflow-wrap:anywhere] ${className}`}
    >
      {blocks.map((block, idx) => {
        switch (block.type) {
          case 'code':
            return <CodeBlockCard key={idx} lang={block.lang} content={block.content} />;

          case 'hr':
            return <hr key={idx} className="my-3 border-white/[0.08]" />;

          case 'heading': {
            const headingClasses =
              block.level === 1
                ? 'mt-4 text-[18px] font-semibold tracking-tight text-zinc-50'
                : block.level === 2
                  ? 'mt-3.5 text-[16px] font-semibold tracking-tight text-zinc-100'
                  : block.level === 3
                    ? 'mt-3 text-[15px] font-semibold text-zinc-100'
                    : 'mt-2.5 text-[14px] font-semibold text-zinc-200';
            return (
              <div key={idx} role="heading" aria-level={block.level} className={headingClasses}>
                {renderInlineText(block.text, `h-${idx}`)}
              </div>
            );
          }

          case 'blockquote':
            return (
              <blockquote
                key={idx}
                className="border-l-2 border-white/20 pl-3.5 text-zinc-400 italic"
              >
                {block.lines.map((qLine, qIdx) => (
                  <p key={qIdx} className={qIdx > 0 ? 'mt-1' : undefined}>
                    {renderInlineText(qLine, `bq-${idx}-${qIdx}`)}
                  </p>
                ))}
              </blockquote>
            );

          case 'ul':
            return (
              <ul key={idx} className="list-disc space-y-1.5 pl-5 marker:text-zinc-500">
                {block.items.map((item, iIdx) => (
                  <li key={iIdx} className="pl-0.5">
                    {renderMultilineInline(item, `ul-${idx}-${iIdx}`)}
                  </li>
                ))}
              </ul>
            );

          case 'ol':
            return (
              <ol
                key={idx}
                start={block.start}
                className="list-decimal space-y-1.5 pl-5 marker:text-zinc-500"
              >
                {block.items.map((item, iIdx) => (
                  <li key={iIdx} className="pl-0.5">
                    {renderMultilineInline(item, `ol-${idx}-${iIdx}`)}
                  </li>
                ))}
              </ol>
            );

          case 'table':
            return (
              <div
                key={idx}
                className="my-2.5 max-w-full overflow-x-auto rounded-xl border border-white/[0.08] bg-[#0e0e13]"
              >
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-white/[0.08] bg-white/[0.03]">
                      {block.headers.map((header, hIdx) => (
                        <th
                          key={hIdx}
                          className="px-3 py-2 font-semibold whitespace-nowrap text-zinc-200"
                        >
                          {renderInlineText(header, `th-${idx}-${hIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06]">
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx} className="hover:bg-white/[0.02]">
                        {block.headers.map((_, cIdx) => (
                          <td key={cIdx} className="px-3 py-2 text-zinc-300">
                            {renderInlineText(row[cIdx] ?? '', `td-${idx}-${rIdx}-${cIdx}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );

          case 'paragraph':
            return (
              <p key={idx} className="min-w-0">
                {renderMultilineInline(block.text, `p-${idx}`)}
              </p>
            );
        }
      })}
    </div>
  );
});
