import type { ChatSettings } from '../types';

/**
 * The agent's own command that opens its model / reasoning-effort picker, or null when we don't
 * know one (then the model chip only shows, it doesn't open anything).
 */
export function modelPickerCommand(brand: string): string | null {
  switch (brand) {
    case 'claude':
    case 'codex':
    case 'copilot':
    case 'gemini':
    case 'pi':
      return '/model';
    case 'opencode':
      return '/models';
    default:
      return null;
  }
}

/** A model id as shown on the phone: without a provider prefix ("anthropic/claude-x" → "claude-x"). */
export function displayModelName(model: string): string {
  const trimmed = model.trim();
  return trimmed.split('/').pop() || trimmed;
}

/** "gpt-6.3-astra · high", or "" when nothing is known. Claude Code's own `<synthetic>` notes count as nothing. */
export function formatModelEffort(settings?: ChatSettings | null): string {
  const model = settings?.model && settings.model !== '<synthetic>' ? displayModelName(settings.model) : '';
  const effort = settings?.effort?.trim() ?? '';
  return [model, effort].filter(Boolean).join(' · ');
}
