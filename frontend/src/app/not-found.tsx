import Link from "next/link";
import { Logo } from "@/components/ui";

export default function NotFound() {
  return (
    <div className="grid min-h-dvh place-items-center px-5">
      <div className="flex max-w-[40ch] animate-rise flex-col items-center text-center">
        <Logo />
        <p className="tabular mt-10 text-3xl font-semibold tracking-[-0.03em] text-ink">404</p>
        <h1 className="mt-3 text-lg font-semibold text-ink">This page doesn&apos;t exist</h1>
        <p className="mt-1.5 text-sm text-ink-2">
          The link may be out of date. Your documents and conversations are where you left them.
        </p>
        <Link
          href="/chat"
          className="mt-6 inline-flex h-10 items-center rounded-md bg-ink px-4 text-sm font-medium text-surface transition-colors hover:bg-[#1c2539]"
        >
          Back to Docchat
        </Link>
      </div>
    </div>
  );
}
