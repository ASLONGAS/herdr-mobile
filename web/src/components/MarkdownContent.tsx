import {
  Children,
  isValidElement,
  memo,
  useCallback,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeHighlight from 'rehype-highlight';
import rehypeKatex from 'rehype-katex';
import { common as lowlightCommon } from 'lowlight';
import dockerfileLang from 'highlight.js/lib/languages/dockerfile';
import dosLang from 'highlight.js/lib/languages/dos';
import nginxLang from 'highlight.js/lib/languages/nginx';
import powershellLang from 'highlight.js/lib/languages/powershell';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Copy,
  Flame,
  Info,
  Lightbulb,
} from 'lucide-react';
import { MermaidBlock } from './MermaidDiagram';

interface MarkdownContentProps {
  content: string;
  className?: string;
}

const HIGHLIGHT_LANGUAGES = {
  ...lowlightCommon,
  powershell: powershellLang,
  dockerfile: dockerfileLang,
  dos: dosLang,
  nginx: nginxLang,
};

const REMARK_PLUGINS = [
  remarkGfm,
  remarkBreaks,
  [remarkMath, { singleDollarTextMath: false }],
] as const;

const REHYPE_PLUGINS = [
  [rehypeKatex, { strict: false, throwOnError: false }],
  [
    rehypeHighlight,
    { detect: false, ignoreMissing: true, languages: HIGHLIGHT_LANGUAGES },
  ],
] as const;

function extractPlainText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractPlainText).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return '';
}

function extractLanguage(className?: string): string {
  if (!className) return '';
  const match = className.match(/\blanguage-([^\s]+)/);
  return match ? match[1] : '';
}

const CALLOUT_STYLES = {
  NOTE: {
    label: 'Note',
    border: 'border-sky-500/35',
    bg: 'bg-sky-500/[0.08]',
    title: 'text-sky-300',
    Icon: Info,
  },
  TIP: {
    label: 'Tip',
    border: 'border-emerald-500/35',
    bg: 'bg-emerald-500/[0.08]',
    title: 'text-emerald-300',
    Icon: Lightbulb,
  },
  IMPORTANT: {
    label: 'Important',
    border: 'border-violet-500/35',
    bg: 'bg-violet-500/[0.08]',
    title: 'text-violet-300',
    Icon: AlertCircle,
  },
  WARNING: {
    label: 'Warning',
    border: 'border-amber-500/35',
    bg: 'bg-amber-500/[0.08]',
    title: 'text-amber-300',
    Icon: AlertTriangle,
  },
  CAUTION: {
    label: 'Caution',
    border: 'border-rose-500/35',
    bg: 'bg-rose-500/[0.08]',
    title: 'text-rose-300',
    Icon: Flame,
  },
} as const;

type CalloutKind = keyof typeof CALLOUT_STYLES;

function detectCallout(children: ReactNode): { kind: CalloutKind; rest: ReactNode } | null {
  const arr = Children.toArray(children);
  const firstIdx = arr.findIndex((c) => typeof c !== 'string' || c.trim().length > 0);
  if (firstIdx === -1) return null;

  const first = arr[firstIdx];
  if (!isValidElement<{ children?: ReactNode }>(first)) return null;

  const firstChildren = Children.toArray(first.props.children);
  const firstNonEmptyIdx = firstChildren.findIndex(
    (c) => typeof c !== 'string' || c.trim().length > 0
  );
  if (firstNonEmptyIdx === -1) return null;

  const lead = firstChildren[firstNonEmptyIdx];
  if (typeof lead !== 'string') return null;

  const match = lead.match(
    /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n|[ \t]+|$)/i
  );
  if (!match) return null;

  const kind = match[1].toUpperCase() as CalloutKind;
  const remainder = lead.slice(match[0].length);
  const trailingNodes: ReactNode[] = [];

  if (remainder.length > 0) {
    trailingNodes.push(remainder);
  }

  let nextIdx = firstNonEmptyIdx + 1;
  // remark-breaks converts the newline after [!KIND] into a <br /> separator
  const nextChild = nextIdx < firstChildren.length ? firstChildren[nextIdx] : null;
  if (remainder.length === 0 && isValidElement(nextChild) && nextChild.type === 'br') {
    nextIdx++;
    const afterBr = nextIdx < firstChildren.length ? firstChildren[nextIdx] : null;
    if (typeof afterBr === 'string') {
      const cleaned = afterBr.replace(/^\n/, '');
      if (cleaned.length > 0) {
        trailingNodes.push(cleaned);
      }
      nextIdx++;
    }
  }

  for (let i = nextIdx; i < firstChildren.length; i++) {
    trailingNodes.push(firstChildren[i]);
  }

  const hasInlineContent = trailingNodes.some(
    (n) => typeof n !== 'string' || n.trim().length > 0
  );
  const remaining = arr.slice(firstIdx + 1);

  return {
    kind,
    rest: (
      <>
        {hasInlineContent && <p className="min-w-0 leading-[1.65]">{trailingNodes}</p>}
        {remaining}
      </>
    ),
  };
}

function CodeBlockCard({
  lang,
  rawCode,
  action,
  children,
}: {
  lang: string;
  rawCode: string;
  /** Shown in the header before Copy (e.g. a mermaid block's Diagram toggle). */
  action?: ReactNode;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }, [rawCode]);

  const isDiff = lang.toLowerCase() === 'diff' || lang.toLowerCase() === 'patch';

  return (
    <div className="my-2.5 min-w-0 max-w-full overflow-hidden rounded-xl border border-white/[0.08] bg-[#0e0e13] shadow-sm">
      <div className="flex items-center justify-between border-b border-white/[0.06] bg-white/[0.025] px-3 py-1.5">
        <span className="font-mono text-[11px] font-medium text-zinc-400">
          {lang || 'code'}
        </span>
        <div className="flex items-center gap-1">
        {action}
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
      </div>

      {isDiff ? (
        <div className="w-full max-w-full overflow-x-auto py-2 font-mono text-[12.5px] leading-[1.6]">
          {rawCode.split('\n').map((line, idx) => {
            let lineClass = 'text-zinc-300';
            if (line.startsWith('@@') || line.startsWith('diff --git')) {
              lineClass = 'bg-sky-500/10 text-sky-300';
            } else if (line.startsWith('+') && !line.startsWith('+++')) {
              lineClass = 'bg-emerald-500/12 text-emerald-300';
            } else if (line.startsWith('-') && !line.startsWith('---')) {
              lineClass = 'bg-rose-500/12 text-rose-300';
            }
            return (
              <div key={idx} className={`px-3.5 whitespace-pre ${lineClass}`}>
                {line || ' '}
              </div>
            );
          })}
        </div>
      ) : (
        <pre className="w-full max-w-full overflow-x-auto px-3.5 py-3 font-mono text-[12.5px] leading-[1.6] text-zinc-200 whitespace-pre">
          {children}
        </pre>
      )}
    </div>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  pre({ node: _node, children }) {
    const childArray = Children.toArray(children);
    const codeChild = childArray.find((c) => isValidElement(c));
    let lang = '';
    let rawCode = '';
    let blockContent: ReactNode = children;

    if (isValidElement<{ className?: string; children?: ReactNode }>(codeChild)) {
      lang = extractLanguage(codeChild.props.className);
      rawCode = extractPlainText(codeChild.props.children).replace(/\n$/, '');
      blockContent = (
        <code className={codeChild.props.className}>{codeChild.props.children}</code>
      );
    } else {
      rawCode = extractPlainText(children).replace(/\n$/, '');
    }

    if (lang.toLowerCase() === 'mermaid') {
      return (
        <MermaidBlock
          source={rawCode}
          renderCode={(action) => (
            <CodeBlockCard lang={lang} rawCode={rawCode} action={action}>
              {blockContent}
            </CodeBlockCard>
          )}
        />
      );
    }

    return (
      <CodeBlockCard lang={lang} rawCode={rawCode}>
        {blockContent}
      </CodeBlockCard>
    );
  },

  code({ node: _node, className, children, ...props }) {
    return (
      <code
        className={`rounded-md border border-white/[0.08] bg-white/[0.06] px-1.5 py-0.5 font-mono text-[0.87em] text-zinc-100 break-words [overflow-wrap:anywhere]${className ? ` ${className}` : ''}`}
        {...props}
      >
        {children}
      </code>
    );
  },

  h1({ node: _node, children }) {
    return (
      <h1 className="mt-4 text-[18px] font-semibold tracking-tight text-zinc-50 first:mt-0">
        {children}
      </h1>
    );
  },
  h2({ node: _node, children }) {
    return (
      <h2 className="mt-3.5 text-[16px] font-semibold tracking-tight text-zinc-100 first:mt-0">
        {children}
      </h2>
    );
  },
  h3({ node: _node, children }) {
    return (
      <h3 className="mt-3 text-[15px] font-semibold text-zinc-100 first:mt-0">
        {children}
      </h3>
    );
  },
  h4({ node: _node, children }) {
    return (
      <h4 className="mt-2.5 text-[14px] font-semibold text-zinc-200 first:mt-0">
        {children}
      </h4>
    );
  },
  h5({ node: _node, children }) {
    return (
      <h5 className="mt-2 text-[13.5px] font-semibold text-zinc-300 first:mt-0">
        {children}
      </h5>
    );
  },
  h6({ node: _node, children }) {
    return (
      <h6 className="mt-2 text-[13px] font-semibold text-zinc-400 uppercase tracking-wide first:mt-0">
        {children}
      </h6>
    );
  },

  p({ node: _node, children }) {
    return <p className="min-w-0 leading-[1.65]">{children}</p>;
  },

  a({ node: _node, href, children, ...props }) {
    if (!href || /^\s*javascript:/i.test(href)) {
      return (
        <span className="text-zinc-300 underline decoration-zinc-600/60">
          {children}
        </span>
      );
    }
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="text-sky-400 underline decoration-sky-400/40 underline-offset-2 break-words transition-colors hover:text-sky-300"
        {...props}
      >
        {children}
      </a>
    );
  },

  strong({ node: _node, children }) {
    return <strong className="font-semibold text-zinc-50">{children}</strong>;
  },

  em({ node: _node, children }) {
    return <em className="italic text-zinc-200">{children}</em>;
  },

  del({ node: _node, children }) {
    return <del className="text-zinc-400 line-through">{children}</del>;
  },

  hr({ node: _node }) {
    return <hr className="my-3 border-white/[0.08]" />;
  },

  blockquote({ node: _node, children }) {
    const callout = detectCallout(children);
    if (callout) {
      const style = CALLOUT_STYLES[callout.kind];
      const Icon = style.Icon;
      return (
        <div
          className={`my-2.5 min-w-0 max-w-full space-y-1.5 rounded-xl border ${style.border} ${style.bg} px-3.5 py-2.5 text-[14px] text-zinc-200`}
        >
          <div className={`flex items-center gap-1.5 text-[12px] font-semibold ${style.title}`}>
            <Icon className="h-3.5 w-3.5 shrink-0" />
            <span>{style.label}</span>
          </div>
          <div className="min-w-0 space-y-1.5">{callout.rest}</div>
        </div>
      );
    }

    return (
      <blockquote className="my-2 min-w-0 space-y-1.5 border-l-2 border-white/20 pl-3.5 text-zinc-400 italic">
        {children}
      </blockquote>
    );
  },

  ul({ node: _node, className, children, ...props }) {
    return (
      <ul
        className={`min-w-0 list-disc space-y-1.5 pl-5 marker:text-zinc-500 ${className ?? ''}`}
        {...props}
      >
        {children}
      </ul>
    );
  },

  ol({ node: _node, start, className, children, ...props }) {
    return (
      <ol
        start={start}
        className={`min-w-0 list-decimal space-y-1.5 pl-5 marker:text-zinc-500 ${className ?? ''}`}
        {...props}
      >
        {children}
      </ol>
    );
  },

  li({ node: _node, className, children, ...props }) {
    return (
      <li className={`min-w-0 pl-0.5 [&>p]:my-0.5 [&>ul]:mt-1.5 [&>ol]:mt-1.5 ${className ?? ''}`} {...props}>
        {children}
      </li>
    );
  },

  table({ node: _node, children }) {
    return (
      <div className="my-2.5 max-w-full overflow-x-auto rounded-xl border border-white/[0.08] bg-[#0e0e13]">
        <table className="w-full border-collapse text-left text-[13px]">{children}</table>
      </div>
    );
  },

  thead({ node: _node, children }) {
    return <thead className="border-b border-white/[0.08] bg-white/[0.03]">{children}</thead>;
  },

  tbody({ node: _node, children }) {
    return <tbody className="divide-y divide-white/[0.06]">{children}</tbody>;
  },

  tr({ node: _node, children }) {
    return <tr className="hover:bg-white/[0.02]">{children}</tr>;
  },

  th({ node: _node, style, children }) {
    return (
      <th
        style={style}
        className="px-3 py-2 font-semibold whitespace-nowrap text-zinc-200"
      >
        {children}
      </th>
    );
  },

  td({ node: _node, style, children }) {
    return (
      <td style={style} className="px-3 py-2 text-zinc-300">
        {children}
      </td>
    );
  },

  img({ node: _node, src, alt }) {
    if (!src) return null;
    return (
      <img
        src={src}
        alt={alt || ''}
        loading="lazy"
        className="my-2 max-h-72 max-w-full rounded-xl border border-white/10 bg-[#070709] object-contain"
      />
    );
  },
};

export const MarkdownContent = memo(function MarkdownContent({
  content,
  className = '',
}: MarkdownContentProps) {
  if (!content.trim()) return null;

  return (
    <div
      className={`md-content min-w-0 max-w-full space-y-2.5 text-[15px] leading-[1.65] text-zinc-200 break-words [overflow-wrap:anywhere] ${className}`}
    >
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS as unknown as ComponentPropsWithoutRef<typeof ReactMarkdown>['remarkPlugins']}
        rehypePlugins={REHYPE_PLUGINS as unknown as ComponentPropsWithoutRef<typeof ReactMarkdown>['rehypePlugins']}
        components={MARKDOWN_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
