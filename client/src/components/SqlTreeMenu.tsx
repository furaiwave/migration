import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export interface TreeMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  /** Starts a group: a divider is drawn above the item. */
  separated?: boolean;
  run(): void;
}
interface Props {
  title: string;
  at: { x: number; y: number };
  items: readonly TreeMenuItem[];
  /** Gets focus back when the menu closes without running an item. */
  opener: HTMLElement | null;
  onClose(): void;
}

/** A context menu: arrow keys move, Enter runs, Escape or a click elsewhere closes it. */
export function SqlTreeMenu({ title, at, items, opener, onClose }: Props) {
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState(at);
  // Keep the whole menu inside the window.
  useLayoutEffect(() => {
    const box = menu.current?.getBoundingClientRect();
    if (!box) return;
    setPlace({
      x: Math.max(4, Math.min(at.x, window.innerWidth - box.width - 4)),
      y: Math.max(4, Math.min(at.y, window.innerHeight - box.height - 4)),
    });
  }, [at]);
  const buttons = () => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? []);
  useEffect(() => {
    buttons()[0]?.focus();
    const close = (event: Event) => {
      if (event.target instanceof Node && menu.current?.contains(event.target)) return;
      onClose();
    };
    const closeOnResize = () => onClose();
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("wheel", close, { capture: true, passive: true });
    window.addEventListener("resize", closeOnResize);
    window.addEventListener("blur", closeOnResize);
    return () => {
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("wheel", close, true);
      window.removeEventListener("resize", closeOnResize);
      window.removeEventListener("blur", closeOnResize);
    };
  }, [onClose]);
  const dismiss = () => {
    onClose();
    opener?.focus();
  };
  return (
    <div
      ref={menu}
      className="sql-tree-menu"
      role="menu"
      aria-label={title}
      style={{ left: place.x, top: place.y }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        const list = buttons();
        const index = list.indexOf(document.activeElement as HTMLButtonElement);
        const move = (to: number) => {
          event.preventDefault();
          list[(to + list.length) % list.length]?.focus();
        };
        if (event.key === "ArrowDown") move(index + 1);
        else if (event.key === "ArrowUp") move(index - 1);
        else if (event.key === "Home") move(0);
        else if (event.key === "End") move(list.length - 1);
        else if (event.key === "Escape" || event.key === "Tab") {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <div className="sql-tree-menu-title" aria-hidden="true">
        {title}
      </div>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          className={item.separated ? "is-separated" : undefined}
          disabled={item.disabled}
          onClick={() => {
            onClose();
            item.run();
          }}
        >
          {item.icon}
          <span>{item.label}</span>
        </button>
      ))}
    </div>
  );
}
