/** Text hygiene shared by extraction, chunking and prompt assembly. */

import { createHash } from "node:crypto";

const SOFT_HYPHEN = /­/g;
const ZERO_WIDTH = /[​-‏⁠﻿]/g;
const NBSP = /[   ]/g;

/** Normalise unicode noise that PDF extraction routinely produces. */
export function normalizeWhitespace(input: string): string {
  return input
    .normalize("NFKC")
    .replace(SOFT_HYPHEN, "")
    .replace(ZERO_WIDTH, "")
    .replace(NBSP, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Rejoin words split across a line break by hyphenation ("manage-\nment").
 * Only joins when both halves are lowercase letters, so "COVID-\n19" and
 * "cost-\nbenefit" style compounds are left alone.
 */
export function dehyphenate(input: string): string {
  return input.replace(/(\p{Ll}{2,})-\n(\p{Ll}{2,})/gu, "$1$2");
}

/** Collapse a heading stack into a breadcrumb for chunk context. */
export function headingPath(stack: readonly (string | undefined)[]): string | null {
  const parts = stack.map((s) => s?.trim() ?? "").filter(Boolean);
  return parts.length ? parts.join(" › ") : null;
}

/** Single-line preview safe to show in a list. */
export function preview(text: string, max = 220): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Strip characters that would let document text break out of the XML-ish
 * source envelope we build the prompt from. Defence in depth against prompt
 * injection from uploaded files: a document cannot close its own tag.
 */
export function escapeForPromptEnvelope(text: string): string {
  return text.replace(/</g, "‹").replace(/>/g, "›");
}

export function titleFromFilename(filename: string): string {
  const base = filename.replace(/\.[^./\\]+$/, "");
  const cleaned = base.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Untitled document";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

const SLUG_MAX_CODE_POINTS = 160;

/**
 * The key that decides "same document, new version": two titles that differ
 * only in case, accents, spacing or punctuation are the same document.
 *
 * Collisions here are data loss, not cosmetics — an upload whose slug matches
 * an existing document becomes its new version and supersedes it. So:
 *
 * - Letters and digits of *every* script are kept (`\p{L}\p{N}`). Keeping only
 *   a-z would reduce "Договор" and "Отчёт" to the same empty slug.
 * - A title with no letters or digits at all ("***", "🙂") falls back to a
 *   digest of the title itself, never to a shared constant: deterministic, so
 *   re-uploading "***" still versions "***", but distinct from every other.
 * - Truncation counts code points, so it can never split a surrogate pair.
 */
export function documentSlug(title: string): string {
  const slug = Array.from(
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, ""),
  )
    .slice(0, SLUG_MAX_CODE_POINTS)
    .join("")
    .replace(/-+$/, "");
  if (slug) return slug;

  const digest = createHash("sha256").update(title.trim()).digest("hex").slice(0, 16);
  return `untitled-${digest}`;
}
