"use client";

import type { VersionStatus } from "@/lib/contract";
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  RefObject,
  SVGProps,
} from "react";
import { useEffect, useId } from "react";

/**
 * The interface kit. Every screen is built from these, so spacing, radius,
 * type and motion stay identical everywhere: a new screen should never need a
 * one-off style.
 */

export const cx = (...parts: Array<string | false | null | undefined>): string =>
  parts.filter(Boolean).join(" ");

/* ── icons ─────────────────────────────────────────────────────────────────── */

/**
 * One stroke weight, one grid (20×20), drawn for this app. Inline SVG rather
 * than an icon font or library: a dozen paths cost less than any dependency.
 */
const PATHS = {
  ask: "M4 5.5A2.5 2.5 0 0 1 6.5 3h7A2.5 2.5 0 0 1 16 5.5v5a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3A2.5 2.5 0 0 1 4 10.5z",
  library: "M4 4h3v12H4zM8.5 4h3v12h-3zM13 4.6l2.8-.7 2.6 11.6-2.8.7z",
  plus: "M10 4.5v11M4.5 10h11",
  upload: "M10 13V4M6.5 7.5 10 4l3.5 3.5M4 13.5V15a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 16 15v-1.5",
  file: "M6 3h5.5L15 6.5V16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 3v4h4",
  trash: "M4.5 6h11M8 6V4.5h4V6M6 6l.7 10h6.6L14 6",
  history: "M3.8 10a6.2 6.2 0 1 0 1.8-4.4M3.5 3.5V6h2.5M10 7v3.2l2.2 1.4",
  download: "M10 4v9M6.5 9.5 10 13l3.5-3.5M4.5 16h11",
  refresh: "M15.5 9A5.6 5.6 0 0 0 5 7M4.5 11A5.6 5.6 0 0 0 15 13M15.5 4.5V9H11M4.5 15.5V11H9",
  logout: "M8 4H5.5A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8M12 6.5 15.5 10 12 13.5M15.5 10H8",
  close: "M5.5 5.5l9 9M14.5 5.5l-9 9",
  menu: "M3.5 6h13M3.5 10h13M3.5 14h13",
  send: "M10 15.5V4.5M5.5 9 10 4.5 14.5 9",
  stop: "M6.5 6.5h7v7h-7z",
  check: "M4.5 10.5 8 14l7.5-8",
  scope: "M3.5 5h13M6 10h8M8.5 15h3",
  quote: "M5 8.5h3.5V13H5zM5 8.5c0-2 1-3.2 3-3.5M11.5 8.5H15V13h-3.5zM11.5 8.5c0-2 1-3.2 3-3.5",
  chevron: "M7.5 8.5 10 11l2.5-2.5",
  alert: "M10 6.5v4.2M10 13.6v.1M8.6 3.6 2.9 13.5A1.6 1.6 0 0 0 4.3 16h11.4a1.6 1.6 0 0 0 1.4-2.5L11.4 3.6a1.6 1.6 0 0 0-2.8 0z",
  shield: "M10 3 4.5 5v4.5c0 3.4 2.3 6 5.5 7.5 3.2-1.5 5.5-4.1 5.5-7.5V5z",
  layers: "M10 3.5 3.5 7 10 10.5 16.5 7zM3.5 10.5 10 14l6.5-3.5M3.5 13.5 10 17l6.5-3.5",
  copy: "M7.5 7.5h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM4.5 12.5A1 1 0 0 1 3.5 11.5v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1",
  guide:
    "M10 2.8a7.2 7.2 0 1 1 0 14.4 7.2 7.2 0 0 1 0-14.4zM12.9 7.1l-1.7 4.1-4.1 1.7 1.7-4.1z",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({
  name,
  className,
  ...rest
}: { name: IconName } & Omit<SVGProps<SVGSVGElement>, "name">) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cx("size-[18px] shrink-0", className)}
      {...rest}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/**
 * The mark: a page, and in its corner the small lapis square every citation
 * in the app is drawn with. The product's promise, as a logo.
 */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={cx("inline-flex items-center gap-2", className)}>
      <svg viewBox="0 0 24 24" aria-hidden="true" className="size-6">
        <rect x="2.5" y="2.5" width="16" height="19" rx="4" fill="var(--color-ink)" />
        <path d="M7 8.5h7M7 12h7M7 15.5h4" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
        <rect x="14" y="14" width="7.5" height="7.5" rx="2.2" fill="var(--color-lapis)" stroke="var(--color-canvas)" strokeWidth="1.5" />
      </svg>
      <span className="text-[16px] font-semibold tracking-[-0.02em] text-ink">Docchat</span>
    </span>
  );
}

/* ── buttons ───────────────────────────────────────────────────────────────── */

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "sm" | "md";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    "bg-ink text-surface shadow-[inset_0_1px_0_rgb(255_255_255/0.12)] hover:bg-[#1c2539] disabled:bg-ink-3",
  secondary:
    "border border-line-strong bg-surface text-ink hover:border-ink-3 hover:bg-canvas disabled:text-ink-3",
  ghost: "text-ink-2 hover:bg-sunken hover:text-ink disabled:text-ink-3",
  danger: "text-fault hover:bg-fault-soft disabled:text-ink-3",
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: "h-8 gap-1.5 rounded-sm px-2.5 text-xs",
  md: "h-10 gap-2 rounded-md px-4 text-sm",
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  busy?: boolean;
  icon?: IconName;
}

export function Button({
  variant = "secondary",
  size = "sm",
  busy = false,
  icon,
  className,
  children,
  disabled,
  ...rest
}: ButtonProps) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={cx(
        "inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap",
        "transition-[background-color,border-color,color,transform] duration-150 ease-out",
        "active:scale-[0.98] disabled:cursor-not-allowed disabled:active:scale-100",
        BUTTON_SIZES[size],
        BUTTON_VARIANTS[variant],
        className,
      )}
    >
      {busy ? <Spinner /> : icon ? <Icon name={icon} className="size-4" /> : null}
      {children}
    </button>
  );
}

/** A square, icon-only button. `label` is required: it is the accessible name. */
export function IconButton({
  icon,
  label,
  className,
  ...rest
}: { icon: IconName; label: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...rest}
      className={cx(
        "inline-grid size-8 shrink-0 place-items-center rounded-sm text-ink-2",
        "transition-colors duration-150 hover:bg-sunken hover:text-ink",
        className,
      )}
    >
      <Icon name={icon} />
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg
      className={cx("size-3.5 animate-spin", className)}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2" />
      <path d="M14.5 8A6.5 6.5 0 0 0 8 1.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/* ── form fields ───────────────────────────────────────────────────────────── */

interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: string;
  error?: string | undefined;
}

export function Field({ label, hint, error, className, ...rest }: FieldProps) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-medium text-ink-2">
        {label}
      </label>
      <input
        id={id}
        {...rest}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        className={cx(
          "h-11 rounded-md border bg-surface px-3.5 text-base text-ink placeholder:text-ink-3",
          "transition-[border-color,box-shadow] duration-150 outline-none",
          "focus:border-lapis focus:shadow-[0_0_0_3px_var(--color-lapis-soft)]",
          error ? "border-fault" : "border-line-strong hover:border-ink-3",
          className,
        )}
      />
      {hint && !error ? (
        <p id={`${id}-hint`} className="text-xs text-ink-3">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={`${id}-error`} className="animate-fade text-xs text-fault">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ── status ────────────────────────────────────────────────────────────────── */

export const STATUS: Record<VersionStatus, { dot: string; text: string; label: string }> = {
  ready: { dot: "bg-live", text: "text-live", label: "Ready" },
  processing: { dot: "bg-wait", text: "text-wait", label: "Reading" },
  pending: { dot: "bg-wait", text: "text-wait", label: "Queued" },
  failed: { dot: "bg-fault", text: "text-fault", label: "Unreadable" },
  superseded: { dot: "bg-line-strong", text: "text-ink-3", label: "Replaced" },
};

/** A dot and a word. The dot pulses while work is in progress. */
export function Status({ status, label }: { status: VersionStatus; label?: string }) {
  const tone = STATUS[status];
  const busy = status === "processing" || status === "pending";
  return (
    <span className={cx("inline-flex items-center gap-1.5 text-xs font-medium", tone.text)}>
      <span className="relative inline-flex size-1.5">
        {busy ? (
          <span className={cx("absolute inset-0 animate-ping rounded-full opacity-60", tone.dot)} />
        ) : null}
        <span className={cx("relative inline-flex size-1.5 rounded-full", tone.dot)} />
      </span>
      {label ?? tone.label}
    </span>
  );
}

/* ── layout primitives ─────────────────────────────────────────────────────── */

export function SectionHeader({
  title,
  count,
  action,
  className,
}: {
  title: ReactNode;
  count?: number;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx("flex h-14 shrink-0 items-center justify-between gap-3 px-5", className)}>
      <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
        {title}
        {count !== undefined ? (
          <span className="tabular rounded-full bg-sunken px-1.5 text-2xs font-medium text-ink-2">
            {count}
          </span>
        ) : null}
      </h2>
      {action}
    </div>
  );
}

/** An empty state is an invitation: what this space is for, and the next step. */
export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon?: IconName;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex animate-rise flex-col items-center px-6 py-12 text-center">
      {icon ? (
        <span className="mb-4 grid size-11 place-items-center rounded-lg border border-line bg-surface text-ink-2 shadow-float">
          <Icon name={icon} />
        </span>
      ) : null}
      <p className="text-base font-semibold text-ink">{title}</p>
      {children ? <p className="mt-1.5 max-w-[38ch] text-sm text-ink-2">{children}</p> : null}
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}

type Tone = "fault" | "wait" | "live" | "neutral";

const NOTICE_TONES: Record<Tone, string> = {
  fault: "border-fault/20 bg-fault-soft text-fault",
  wait: "border-wait/20 bg-wait-soft text-wait",
  live: "border-live/20 bg-live-soft text-live",
  neutral: "border-line bg-surface text-ink-2",
};

export function Notice({
  tone = "fault",
  title,
  children,
  action,
  className,
}: {
  tone?: Tone;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role={tone === "fault" ? "alert" : "status"}
      className={cx(
        "flex animate-rise items-start gap-3 rounded-md border px-3.5 py-3 text-sm",
        NOTICE_TONES[tone],
        className,
      )}
    >
      <div className="min-w-0 flex-1">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? (
          <div className={cx(title ? "mt-0.5 opacity-90" : undefined, "break-anywhere")}>
            {children}
          </div>
        ) : null}
      </div>
      {action}
    </div>
  );
}

/* ── behaviour ─────────────────────────────────────────────────────────────── */

/**
 * Close a popover or drawer on Escape or on a pointer-down outside it. One
 * listener pair per open surface, removed as soon as it closes.
 */
export function useDismiss(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  onDismiss: () => void,
): void {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onDismiss();
    };
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onDismiss();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open, ref, onDismiss]);
}

/* ── formatting ────────────────────────────────────────────────────────────── */

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function formatWhen(iso: string): string {
  const date = new Date(iso);
  const minutes = Math.round((Date.now() - date.getTime()) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** "p. 7" / "pp. 7–8" / null when the format has no pagination. */
export function formatLocation(pageFrom: number | null, pageTo: number | null): string | null {
  if (pageFrom === null) return null;
  if (pageTo === null || pageTo === pageFrom) return `p. ${pageFrom}`;
  return `pp. ${pageFrom}–${pageTo}`;
}

/** "S3" → "3": the number is the label; the prefix is wire format. */
export const refNumber = (ref: string): string => ref.replace(/^S/i, "");
