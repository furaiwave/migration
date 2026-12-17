import {
  ArrowRightLeft,
  ArrowUpRight,
  Files,
  House,
  SquareTerminal,
  FileCode2,
  Braces,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import type { WorkspacePage } from "@/lib/workspaceNavigation";

interface Destination {
  readonly page: WorkspacePage;
  readonly icon: LucideIcon;
  readonly label: string;
}

/** Pages grouped by what the user came to do: move data, or work with it. */
export const navigationGroups: readonly {
  readonly label: string | null;
  readonly items: readonly Destination[];
}[] = [
  { label: null, items: [{ page: "home", icon: House, label: "Home" }] },
  {
    label: "Migration",
    items: [
      { page: "files", icon: Files, label: "Table files" },
      { page: "transfer", icon: ArrowRightLeft, label: "Between databases" },
      { page: "upgrade", icon: ArrowUpRight, label: "Version upgrade" },
    ],
  },
  {
    label: "Tools",
    items: [
      { page: "editor", icon: SquareTerminal, label: "SQL editor" },
      { page: "dump", icon: FileCode2, label: "SQL dump" },
      { page: "graphql", icon: Braces, label: "GraphQL" },
      { page: "tools", icon: ShieldCheck, label: "Data tools" },
    ],
  },
];

export function pageLabel(page: WorkspacePage): string {
  for (const group of navigationGroups)
    for (const item of group.items) if (item.page === page) return item.label;
  return "Home";
}
