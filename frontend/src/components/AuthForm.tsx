"use client";

import { LIMITS } from "@/lib/contract";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { Button, Field, Icon, type IconName, Logo, Notice } from "@/components/ui";

/**
 * Sign in and sign up.
 *
 * The left half shows the product rather than describing it: a question, an
 * answer, and the passage its citation points to, with the same lapis link the
 * app draws when you click a citation. Field errors come from the API's own
 * validation, so the form never disagrees with the server.
 */
export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const { status, signIn, signUp } = useSession();
  const router = useRouter();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (status === "authenticated") router.replace("/chat");
  }, [status, router]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      if (mode === "signup") await signUp(email, password);
      else await signIn(email, password);
    } catch (caught) {
      if (caught instanceof ApiError) {
        setFieldErrors(caught.fieldErrors);
        // A field error is shown by its field; the banner is for the rest.
        if (Object.keys(caught.fieldErrors).length === 0) setError(caught.message);
      } else {
        setError("Something went wrong. Try again.");
      }
      setBusy(false);
    }
  };

  const isSignup = mode === "signup";

  return (
    <div className="grid min-h-dvh lg:grid-cols-[1.1fr_1fr]">
      <aside className="relative hidden overflow-hidden border-r border-line lg:flex lg:flex-col lg:justify-between lg:px-14 lg:py-12">
        <Logo />

        <div className="max-w-[30rem]">
          <h1 className="animate-rise text-3xl font-semibold tracking-[-0.035em] text-ink">
            Answers you can verify.
          </h1>
          <p className="mt-4 max-w-[38ch] animate-rise text-lg text-ink-2 [animation-delay:60ms]">
            Ask your contracts, policies and reports anything. Every claim links to the passage
            behind it.
          </p>
          <Specimen />
        </div>

        <ul className="grid grid-cols-3 gap-6">
          {PROMISES.map((promise) => (
            <li key={promise.title}>
              <Icon name={promise.icon} className="text-ink-2" />
              <p className="mt-2.5 text-sm font-semibold text-ink">{promise.title}</p>
              <p className="mt-0.5 text-xs text-ink-2">{promise.body}</p>
            </li>
          ))}
        </ul>
      </aside>

      <main id="main" className="flex items-center justify-center bg-surface px-6 py-12">
        <div className="w-full max-w-[24rem] animate-rise">
          <Logo className="mb-10 lg:hidden" />
          <h2 className="text-2xl font-semibold tracking-[-0.03em] text-ink">
            {isSignup ? "Create your account" : "Welcome back"}
          </h2>
          <p className="mt-2 text-sm text-ink-2">
            {isSignup ? "Start with a single document." : "Sign in to your library."}
          </p>

          <form onSubmit={submit} className="mt-8 flex flex-col gap-4" noValidate>
            {error ? <Notice>{error}</Notice> : null}

            <Field
              label="Email"
              type="email"
              name="email"
              autoComplete="email"
              placeholder="you@company.com"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              error={fieldErrors.email}
            />

            <Field
              label="Password"
              type="password"
              name="password"
              autoComplete={isSignup ? "new-password" : "current-password"}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              error={fieldErrors.password}
              {...(isSignup
                ? {
                    hint: `${LIMITS.password.min}+ characters. A short phrase works well.`,
                    minLength: LIMITS.password.min,
                  }
                : {})}
            />

            <Button type="submit" variant="primary" size="md" busy={busy} className="mt-2 h-11">
              {isSignup ? "Create account" : "Sign in"}
            </Button>
          </form>

          <p className="mt-8 text-sm text-ink-2">
            {isSignup ? "Have an account? " : "New to Docchat? "}
            <Link
              href={isSignup ? "/login" : "/signup"}
              className="font-medium text-ink underline decoration-line-strong underline-offset-4 transition-colors hover:decoration-ink"
            >
              {isSignup ? "Sign in" : "Create an account"}
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}

const PROMISES: Array<{ icon: IconName; title: string; body: string }> = [
  { icon: "shield", title: "Grounded", body: "No source, no answer. Never a guess." },
  { icon: "layers", title: "Current", body: "New versions replace old ones instantly." },
  { icon: "trash", title: "Private", body: "Delete a file and every trace goes with it." },
];

/**
 * The product in one exchange. The citation chip and the source card light
 * up together once, on load, the same way they do in the app.
 */
function Specimen() {
  return (
    <figure
      aria-label="Example: an answer and the passage it cites"
      className="mt-10 max-w-[28rem] animate-rise [animation-delay:140ms]"
    >
      <div className="rounded-lg border border-line bg-surface p-5 shadow-float">
        <p className="text-xs font-medium text-ink-3">Who approves equipment over 1,200 GBP?</p>
        <p className="mt-2 text-base leading-relaxed text-ink">
          Purchases above 1,200 GBP need sign-off from the department head
          <span className="ml-1 inline-flex h-[18px] min-w-[18px] translate-y-[-1px] items-center justify-center rounded-[5px] bg-lapis px-1 align-middle text-2xs font-semibold text-surface">
            1
          </span>
          .
        </p>
      </div>
      <div className="located relative mt-3 ml-6 flex gap-3 overflow-hidden rounded-lg border border-lapis-line bg-surface p-4 [animation-delay:600ms]">
        <span className="evidence-rule absolute inset-y-0 left-0 w-[3px] bg-lapis [animation-delay:600ms]" />
        <span className="grid size-[18px] shrink-0 place-items-center rounded-[5px] bg-lapis-soft text-2xs font-semibold text-lapis">
          1
        </span>
        <div className="min-w-0">
          <p className="flex flex-wrap gap-x-2 text-xs">
            <span className="font-semibold text-ink">Employee Handbook</span>
            <span className="text-ink-3">v3</span>
            <span className="text-ink-3">p. 14</span>
          </p>
          <p className="mt-1.5 text-sm text-ink-2">
            Equipment: limit 1,200 GBP. Approver: department head.
          </p>
        </div>
      </div>
    </figure>
  );
}
