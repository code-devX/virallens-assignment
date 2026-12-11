"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useSession } from "@/lib/session";
import { Spinner } from "@/components/ui";

/**
 * The entry point only routes. Where you land depends on whether the session
 * cookie is still good, which only the API can say, so this waits for that one
 * check rather than guessing and bouncing the user twice.
 */
export default function Home() {
  const { status } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (status === "authenticated") router.replace("/chat");
    else if (status === "anonymous") router.replace("/login");
  }, [status, router]);

  return (
    <div className="grid min-h-dvh place-items-center" aria-busy="true">
      <Spinner className="size-5 text-ink-3" />
    </div>
  );
}
