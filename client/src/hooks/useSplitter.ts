import { useCallback, useRef, type KeyboardEvent, type PointerEvent } from "react";

interface SplitterOptions {
  /** Current size of the first pane, in pixels. */
  size: number;
  min: number;
  max: number;
  axis: "x" | "y";
  onChange(size: number): void;
}

/**
 * Pointer and keyboard handling for a separator between two panes. Spread the result on
 * an element with role="separator"; dragging or the arrow keys resize the first pane.
 */
export function useSplitter({ size, min, max, axis, onChange }: SplitterOptions) {
  const drag = useRef<{ start: number; size: number } | null>(null);
  const clamp = useCallback((value: number) => Math.round(Math.min(max, Math.max(min, value))), [min, max]);
  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { start: axis === "x" ? event.clientX : event.clientY, size };
    document.body.dataset.resizing = axis;
  };
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const from = drag.current;
    if (!from) return;
    onChange(clamp(from.size + (axis === "x" ? event.clientX : event.clientY) - from.start));
  };
  const end = () => {
    drag.current = null;
    delete document.body.dataset.resizing;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const step = event.shiftKey ? 64 : 16;
    const keys: Record<string, number> = axis === "x"
      ? { ArrowLeft: -step, ArrowRight: step }
      : { ArrowUp: -step, ArrowDown: step };
    if (event.key in keys) onChange(clamp(size + keys[event.key]));
    else if (event.key === "Home") onChange(min);
    else if (event.key === "End") onChange(max);
    else return;
    event.preventDefault();
  };
  return {
    role: "separator" as const,
    tabIndex: 0,
    "aria-orientation": axis === "x" ? ("vertical" as const) : ("horizontal" as const),
    "aria-valuenow": Math.round(size),
    "aria-valuemin": min,
    "aria-valuemax": max,
    onPointerDown,
    onPointerMove,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
    onKeyDown,
  };
}
