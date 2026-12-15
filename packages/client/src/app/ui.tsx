import React, { useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, Copy, X } from 'lucide-react';
import type { AgentKey } from '@espera/shared';
import { AGENT_META } from '../services/agents.js';
import type { Signin } from './status.js';

export function AgentAvatar({ agent, size = 28, pulse = false, ring = false }: { agent: AgentKey; size?: number; pulse?: boolean; ring?: boolean }) {
  const meta = AGENT_META[agent];
  return (
    <span
      aria-hidden="true"
      className={`relative inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold text-white ${ring ? 'ring-2 ring-bg' : ''}`}
      style={{ width: size, height: size, background: meta.color, fontSize: Math.round(size * (meta.initial.length > 1 ? 0.36 : 0.42)) }}
    >
      {meta.initial}
      {pulse && <span className="absolute -inset-[3px] animate-ping rounded-full opacity-40" style={{ background: meta.color }} />}
    </span>
  );
}

export function AvatarStack({ agents, size = 24, pending = [] }: { agents: AgentKey[]; size?: number; pending?: AgentKey[] }) {
  return (
    <span className="flex -space-x-1.5">
      {agents.map((a) => <AgentAvatar key={a} agent={a} size={size} ring pulse={pending.includes(a)} />)}
    </span>
  );
}

const DOT: Record<Signin, { cls: string; label: string }> = {
  ok: { cls: 'bg-success', label: '로그인됨' },
  signed_out: { cls: 'bg-danger', label: '로그인 필요' },
  not_installed: { cls: 'bg-danger', label: 'CLI 없음' },
  missing: { cls: 'bg-danger', label: '없음' },
  unknown: { cls: 'bg-fg-3/50', label: '확인 안 됨' },
};

export function SigninDot({ state, withLabel = false }: { state: Signin; withLabel?: boolean }) {
  const d = DOT[state];
  return (
    <span className="inline-flex items-center gap-1.5" title={d.label}>
      <span className={`h-2 w-2 rounded-full ${d.cls}`} />
      {withLabel && <span className={`text-[13px] ${state === 'ok' ? 'text-fg-2' : state === 'unknown' ? 'text-fg-3' : 'text-danger'}`}>{d.label}</span>}
    </span>
  );
}

export function StatusPill({ tone, children, onClick }: { tone: 'ok' | 'warn' | 'error' | 'muted'; children: React.ReactNode; onClick?: () => void }) {
  const tones = { ok: 'text-success', warn: 'text-warn', error: 'text-danger', muted: 'text-fg-3' };
  const dots = { ok: 'bg-success', warn: 'bg-warn', error: 'bg-danger', muted: 'bg-fg-3/60' };
  const Comp = onClick ? 'button' : 'span';
  return (
    <Comp type={onClick ? 'button' : undefined} onClick={onClick} className={`inline-flex items-center gap-1.5 rounded-full bg-card px-2.5 py-1 text-[12px] font-medium shadow-[var(--shadow-sm)] ${onClick ? 'min-h-8 transition-colors hover:bg-surface' : ''} ${tones[tone]}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${dots[tone]}`} />{children}
    </Comp>
  );
}

/** Top bar for full-screen views: back, title (with subtitle), actions. Sticks with a blurred background. */
export function TopBar({ title, subtitle, onBack, leading, actions, className = '' }: {
  title?: React.ReactNode; subtitle?: React.ReactNode; onBack?: () => void; leading?: React.ReactNode; actions?: React.ReactNode; className?: string;
}) {
  return (
    <header className={`glass pt-safe sticky top-0 z-30 shrink-0 border-b border-line/60 ${className}`}>
      <div className="flex h-14 items-center gap-1.5 px-2">
        {onBack && <button type="button" className="icon-btn md:hidden" onClick={onBack} aria-label="뒤로"><ChevronLeft className="h-6 w-6" /></button>}
        {leading}
        <div className="min-w-0 flex-1 px-1">
          {title && <div className="truncate text-[16px] font-semibold leading-5">{title}</div>}
          {subtitle && <div className="truncate text-[12px] leading-4 text-fg-3">{subtitle}</div>}
        </div>
        {actions}
      </div>
    </header>
  );
}

// Recompute the boundaries on Tab: sheet controls can appear or become disabled while open.
function wrapSheetTab(event: React.KeyboardEvent<HTMLDialogElement>) {
  const dialog = event.currentTarget;
  const candidates = Array.from(dialog.querySelectorAll<HTMLElement>(
    'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable], audio[controls], video[controls], iframe',
  )).filter((el) =>
    el.closest('dialog') === dialog && !el.closest('[inert]') && !el.matches(':disabled') &&
    (el.tabIndex >= 0 || (el.isContentEditable && !el.hasAttribute('tabindex'))) &&
    el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible',
  );
  const tabOrder = (el: HTMLElement) => el.tabIndex > 0 ? el.tabIndex : Number.MAX_SAFE_INTEGER;
  const controls = candidates.filter((el) => {
    if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || !el.name || el.checked) return true;
    return !candidates.some((other) => other instanceof HTMLInputElement && other.type === 'radio' &&
      other.name === el.name && other.form === el.form && other.checked);
  }).sort((a, b) => tabOrder(a) - tabOrder(b));

  const first = controls[0];
  const last = controls.at(-1);
  const active = document.activeElement;
  if (active === (event.shiftKey ? first : last) || !controls.some((el) => el === active)) {
    event.preventDefault();
    ((event.shiftKey ? last : first) ?? dialog).focus();
  }
}

/** Bottom sheet on phones, centered dialog on wider screens. */
export function Sheet({ title, onClose, children, footer, wide = false }: { title: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode; wide?: boolean }) {
  const backdrop = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const dialog = backdrop.current!;
    const previous = document.activeElement;
    // Native modality isolates the top sheet and initially focuses its close button.
    // Mount children afterwards so autoFocus and nested sheets run in an open dialog.
    dialog.showModal();
    closeButton.current?.focus({ preventScroll: true });
    setReady(true);
    return () => {
      dialog.close();
      // Native restoration can be skipped when the focused control was removed.
      if (document.activeElement === document.body && previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);
  return (
    <dialog ref={backdrop} role="dialog" aria-modal="true" aria-label={title} className="dialog-backdrop fade-in"
      onCancel={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) onClose();
        } else if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) {
          e.stopPropagation();
          wrapSheetTab(e);
        }
      }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); onClose(); } }}>
      <div className={`dialog sheet-in flex flex-col outline-none ${wide ? 'sm:max-w-2xl' : 'sm:max-w-lg'}`}>
        <div className="sticky top-0 z-10 flex shrink-0 items-center gap-2 bg-elevated px-5 pb-3 pt-4">
          <div className="mx-auto mb-1 h-1 w-10 rounded-full bg-line sm:hidden absolute left-1/2 top-2 -translate-x-1/2" />
          <h2 className="min-w-0 flex-1 break-words text-[17px] font-semibold">{title}</h2>
          <button ref={closeButton} type="button" className="icon-btn icon-btn-sm" onClick={onClose} aria-label="닫기"><X className="h-5 w-5" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-5 pt-1">{ready && children}</div>
        {ready && footer && <div className="pb-safe sticky bottom-0 shrink-0 border-t border-line/60 bg-elevated px-5 py-3">{footer}</div>}
      </div>
    </dialog>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: Array<{ value: T; label: React.ReactNode }>; onChange: (v: T) => void; label?: string }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => <button key={o.value} type="button" aria-pressed={value === o.value} onClick={() => onChange(o.value)}>{o.label}</button>)}
    </div>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)}
      className={`relative h-[30px] w-[50px] shrink-0 rounded-full transition-colors disabled:opacity-40 ${checked ? 'bg-success' : 'bg-surface ring-1 ring-inset ring-line'}`}>
      <span className={`absolute top-[3px] h-6 w-6 rounded-full bg-white shadow transition-all ${checked ? 'left-[23px]' : 'left-[3px]'}`} />
    </button>
  );
}

export function CopyCommand({ command, small = false }: { command: string; small?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={`flex items-center gap-2 rounded-xl bg-[rgb(var(--code-bg))] ${small ? 'px-2.5 py-1.5' : 'px-3 py-2'}`}>
      <code className={`min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono ${small ? 'text-[12px]' : 'text-[13px]'}`}>{command}</code>
      <button type="button" className="icon-btn icon-btn-sm !h-7 !w-7" aria-label="명령 복사"
        onClick={() => { void navigator.clipboard?.writeText(command).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); }); }}>
        {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
      </button>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="label mb-1.5">{label}</span>
      {children}
      {hint && <span className="hint block">{hint}</span>}
    </label>
  );
}

export function Stepper({ value, min, max, onChange, label }: { value: number; min: number; max: number; onChange: (v: number) => void; label: string }) {
  return (
    <div className="inline-flex items-center rounded-xl bg-surface p-1" role="group" aria-label={label}>
      <button type="button" className="h-8 w-9 rounded-lg text-lg text-fg-2 hover:bg-card disabled:opacity-30" disabled={value <= min} onClick={() => onChange(value - 1)} aria-label="줄이기">−</button>
      <span className="w-9 text-center text-[15px] font-semibold tabular-nums">{value}</span>
      <button type="button" className="h-8 w-9 rounded-lg text-lg text-fg-2 hover:bg-card disabled:opacity-30" disabled={value >= max} onClick={() => onChange(value + 1)} aria-label="늘리기">+</button>
    </div>
  );
}
