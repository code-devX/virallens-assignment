"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { useSession } from "@/lib/session";
import { useWorkspace, WorkspaceProvider } from "@/lib/workspace";
import { cx, formatWhen, Icon, IconButton, type IconName, Logo, Spinner, useDismiss } from "./ui";

/**
 * The signed-in frame: a sidebar that persists across Ask and Library, and the
 * page beside it. Below the large breakpoint the sidebar becomes a drawer.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const { status } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (status === "anonymous") router.replace("/login");
  }, [status, router]);

  if (status !== "authenticated") {
    return (
      <div className="grid min-h-dvh place-items-center">
        <Spinner className="size-5 text-ink-3" />
      </div>
    );
  }

  return (
    <WorkspaceProvider>
      <Frame>{children}</Frame>
    </WorkspaceProvider>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const pathname = usePathname();

  // Navigating closes the drawer.
  useEffect(() => setDrawerOpen(false), [pathname]);

  return (
    <div className="flex h-dvh">
      <div className="hidden w-[16.5rem] shrink-0 lg:block">
        <Sidebar />
      </div>

      {drawerOpen ? (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div
            className="absolute inset-0 animate-fade bg-ink/25 backdrop-blur-[2px]"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <div className="absolute inset-y-0 left-0 w-[17rem] animate-drawer shadow-pop">
            <Sidebar onClose={() => setDrawerOpen(false)} />
          </div>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-surface px-3 lg:hidden">
          <IconButton icon="menu" label="Open menu" onClick={() => setDrawerOpen(true)} />
          <Logo />
        </header>
        <main id="main" className="min-h-0 flex-1">
          {children}
        </main>
      </div>
    </div>
  );
}

const NAV: Array<{ href: string; label: string; icon: IconName }> = [
  { href: "/chat", label: "Ask", icon: "ask" },
  { href: "/documents", label: "Library", icon: "library" },
  { href: "/guide", label: "Guide", icon: "guide" },
];

function Sidebar({ onClose }: { onClose?: () => void }) {
  const { user, signOut } = useSession();
  const {
    documents,
    conversations,
    activeConversationId,
    requestConversation,
    removeConversation,
  } = useWorkspace();
  const pathname = usePathname();
  const router = useRouter();

  const open = (id: string | null) => {
    requestConversation(id);
    if (pathname !== "/chat") router.push("/chat");
    onClose?.();
  };

  return (
    <aside aria-label="Navigation" className="flex h-full flex-col border-r border-line bg-canvas">
      <div className="flex h-14 shrink-0 items-center justify-between px-4">
        <Link href="/chat" aria-label="Docchat home">
          <Logo />
        </Link>
        {onClose ? <IconButton icon="close" label="Close menu" onClick={onClose} /> : null}
      </div>

      <div className="px-3 pt-2">
        <button
          type="button"
          onClick={() => open(null)}
          className="flex h-10 w-full items-center gap-2.5 rounded-md border border-line bg-surface px-3 text-sm font-medium text-ink shadow-[0_1px_2px_rgb(14_21_37/0.05)] transition-[border-color,transform] duration-150 hover:border-line-strong active:scale-[0.99]"
        >
          <Icon name="plus" className="size-4 text-ink-2" />
          New question
        </button>
      </div>

      <nav aria-label="Main" className="mt-4 flex flex-col gap-0.5 px-3">
        {NAV.map((item) => {
          const current = pathname === item.href;
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={current ? "page" : undefined}
              className={cx(
                "flex h-9 items-center gap-2.5 rounded-sm px-2.5 text-sm transition-colors duration-150",
                current
                  ? "bg-surface font-medium text-ink shadow-[0_0_0_1px_var(--color-line)]"
                  : "text-ink-2 hover:bg-sunken hover:text-ink",
              )}
            >
              <Icon name={item.icon} className={current ? "text-ink" : "text-ink-3"} />
              {item.label}
              {item.href === "/documents" && documents.length > 0 ? (
                <span className="tabular ml-auto text-xs text-ink-3">{documents.length}</span>
              ) : null}
            </Link>
          );
        })}
      </nav>

      <div className="mt-6 flex min-h-0 flex-1 flex-col">
        <p className="px-5 pb-1.5 text-xs font-medium text-ink-3">Recent</p>
        <ul className="scroll-quiet min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          {conversations.length === 0 ? (
            <li className="px-2.5 py-1.5 text-xs text-ink-3">Your questions will appear here.</li>
          ) : (
            conversations.map((conversation) => (
              <ConversationItem
                key={conversation.id}
                title={conversation.title}
                updatedAt={conversation.updatedAt}
                active={pathname === "/chat" && conversation.id === activeConversationId}
                onOpen={() => open(conversation.id)}
                onDelete={() => void removeConversation(conversation.id)}
              />
            ))
          )}
        </ul>
      </div>

      <AccountMenu email={user?.email ?? ""} onSignOut={() => void signOut()} />
    </aside>
  );
}

function ConversationItem({
  title,
  updatedAt,
  active,
  onOpen,
  onDelete,
}: {
  title: string;
  updatedAt: string;
  active: boolean;
  onOpen: () => void;
  onDelete: () => void;
}) {
  return (
    <li className="group relative">
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? "true" : undefined}
        className={cx(
          "flex w-full flex-col rounded-sm px-2.5 py-2 pr-9 text-left transition-colors duration-150",
          active ? "bg-surface shadow-[0_0_0_1px_var(--color-line)]" : "hover:bg-sunken",
        )}
      >
        <span className={cx("truncate text-sm", active ? "font-medium text-ink" : "text-ink-2")}>
          {title}
        </span>
        <span className="text-2xs text-ink-3">{formatWhen(updatedAt)}</span>
      </button>
      <IconButton
        icon="trash"
        label="Delete conversation"
        onClick={onDelete}
        className="absolute top-1.5 right-1 size-7 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 [&_svg]:size-4"
      />
    </li>
  );
}

function AccountMenu({ email, onSignOut }: { email: string; onSignOut: () => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(open, root, () => setOpen(false));

  return (
    <div ref={root} className="relative border-t border-line p-3">
      {open ? (
        <div
          role="menu"
          className="absolute right-3 bottom-[calc(100%-4px)] left-3 animate-pop rounded-md border border-line bg-surface p-1 shadow-pop"
        >
          <button
            type="button"
            role="menuitem"
            onClick={onSignOut}
            className="flex h-9 w-full items-center gap-2.5 rounded-sm px-2.5 text-sm text-ink-2 transition-colors hover:bg-sunken hover:text-ink"
          >
            <Icon name="logout" className="size-4" />
            Sign out
          </button>
        </div>
      ) : null}
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2.5 rounded-sm px-2 py-1.5 text-left transition-colors hover:bg-sunken"
      >
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-ink text-2xs font-semibold text-surface uppercase">
          {email.slice(0, 1)}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-ink-2">{email}</span>
        <Icon name="chevron" className={cx("size-4 text-ink-3 transition-transform", open && "rotate-180")} />
      </button>
    </div>
  );
}
