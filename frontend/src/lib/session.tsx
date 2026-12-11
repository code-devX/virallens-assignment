"use client";

import type { UserDto } from "./contract";
import { isUserEnvelope } from "./contract";
import { useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { api, ApiError, isUnauthenticated } from "./api";

/**
 * Who is signed in.
 *
 * The session lives in an httpOnly cookie, which JavaScript cannot read by
 * design, so the client asks the API once on load. Until that resolves the
 * state is `"loading"` rather than `null` — treating "we have not checked yet"
 * as "signed out" is what makes an app flash the sign-in page on every reload.
 */

type Status = "loading" | "authenticated" | "anonymous";

interface SessionValue {
  status: Status;
  user: UserDto | null;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>("loading");
  const [user, setUser] = useState<UserDto | null>(null);
  const router = useRouter();

  const refresh = useCallback(async () => {
    try {
      const { user: me } = await api.get("/api/auth/me", isUserEnvelope);
      setUser(me);
      setStatus("authenticated");
    } catch (error) {
      if (!isUnauthenticated(error) && !(error instanceof ApiError)) throw error;
      setUser(null);
      setStatus("anonymous");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const signIn = useCallback(
    async (email: string, password: string) => {
      const { user: me } = await api.post("/api/auth/login", isUserEnvelope, {
        email,
        password,
      });
      setUser(me);
      setStatus("authenticated");
      router.push("/chat");
    },
    [router],
  );

  const signUp = useCallback(
    async (email: string, password: string) => {
      const { user: me } = await api.post("/api/auth/signup", isUserEnvelope, {
        email,
        password,
      });
      setUser(me);
      setStatus("authenticated");
      router.push("/documents");
    },
    [router],
  );

  const signOut = useCallback(async () => {
    // Clear locally even if the call fails: the user asked to be signed out,
    // and the cookie is gone from the server's point of view either way.
    await api.command("/api/auth/logout").catch(() => {});
    setUser(null);
    setStatus("anonymous");
    router.push("/login");
  }, [router]);

  const value = useMemo<SessionValue>(
    () => ({ status, user, signIn, signUp, signOut, refresh }),
    [status, user, signIn, signUp, signOut, refresh],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside <SessionProvider>");
  return value;
}
