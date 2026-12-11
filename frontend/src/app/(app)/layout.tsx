import type { ReactNode } from "react";
import { AppShell } from "@/components/AppShell";

/** Ask and Library share one shell, so navigating between them keeps its state. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return <AppShell>{children}</AppShell>;
}
