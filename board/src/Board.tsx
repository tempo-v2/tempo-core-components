"use client";

import { createRenderer } from "./renderer.js";
import { forwardRef, useCallback, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { BoardController } from "./controller.js";
import { fitBoardSize } from "./position.js";
import type { BoardHandle, BoardProps, Square } from "./types.js";

const minimumResizeSize = 240;
const resizeGutter = 24;
const keyboardDirections: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};
const files = "abcdefgh";
const clampSquare = (index: number) => Math.max(0, Math.min(index, 7));

type ResizeDrag = {
  pointerId: number;
  target: HTMLDivElement;
  x: number;
  y: number;
  size: number;
  moved: boolean;
};

export const Board = forwardRef<BoardHandle, BoardProps>(function Board(props, ref) {
  const hostRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<BoardController | null>(null);
  const [size, setSize] = useState(0);
  const measuredSize = useRef(0);
  const availableSize = useRef(0);
  const preferredSize = useRef<number | null>(null);
  const resizeDrag = useRef<ResizeDrag | null>(null);
  const [canResize, setCanResize] = useState(false);
  const [cursor, setCursor] = useState<{ square: Square; description: string } | null>(null);
  const keyboardHelp = useId();
  const keyboardEnabled = Boolean(props.keyboardMoves && !props.readOnly && !props.locked);
  const white = props.orientation === "white";
  const firstSquare = white ? "a1" : "h8";

  function focusSquare(square: Square) {
    setCursor({ square, description: controllerRef.current?.describeSquare(square) ?? square });
  }

  function moveWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    props.onKeyDown?.(event);
    if (!keyboardEnabled || event.defaultPrevented || event.target !== event.currentTarget ||
        event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const direction = Object.hasOwn(keyboardDirections, event.key) ? keyboardDirections[event.key] : undefined;
    const square = cursor?.square ?? firstSquare;
    if (direction) {
      event.preventDefault();
      const orientation = white ? 1 : -1;
      const file = clampSquare(files.indexOf(square[0]) + direction[0] * orientation);
      const rank = clampSquare(Number(square[1]) - 1 + direction[1] * orientation);
      focusSquare(`${files[file]}${rank + 1}` as Square);
    } else if (event.key === "Enter" || event.key === " " || event.key === "Escape") {
      event.preventDefault();
      if (event.repeat) return;
      const target = event.key === "Escape" ? null : square;
      controllerRef.current?.selectSquare(target);
      focusSquare(square);
    }
  }

  const applySize = useCallback((nextSize: number) => {
    if (nextSize === measuredSize.current) return;
    measuredSize.current = nextSize;
    controllerRef.current?.geometryChanged();
    setSize(nextSize);
  }, []);

  const endResize = useCallback(() => {
    const drag = resizeDrag.current;
    resizeDrag.current = null;
    if (drag?.target.hasPointerCapture(drag.pointerId))
      drag.target.releasePointerCapture(drag.pointerId);
  }, []);

  function startResize(event: PointerEvent<HTMLDivElement>) {
    if (!canResize || !event.isPrimary || event.button !== 0 ||
        (event.pointerType !== "mouse" && event.pointerType !== "pen") || resizeDrag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeDrag.current = {
      pointerId: event.pointerId, target: event.currentTarget,
      x: event.clientX, y: event.clientY, size: measuredSize.current, moved: false,
    };
  }

  function moveResize(event: PointerEvent<HTMLDivElement>) {
    const drag = resizeDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    const delta = (dx + dy) / Math.SQRT2;
    const max = availableSize.current;
    const next = Math.max(Math.min(minimumResizeSize, max), fitBoardSize(drag.size + delta, max));
    preferredSize.current = next;
    applySize(next);
  }

  function finishResize(event: PointerEvent<HTMLDivElement>) {
    if (resizeDrag.current?.pointerId === event.pointerId) endResize();
  }

  useImperativeHandle(ref, () => ({
    focus: () => hostRef.current?.focus(),
    readInputSnapshot: () => controllerRef.current?.readInputSnapshot() ?? null,
    clearInput: () => controllerRef.current?.clearInput(),
    restoreDrawnShapes: () => controllerRef.current?.restoreDrawnShapes(),
    previewPromotion: (square, role) => controllerRef.current?.previewPromotion(square, role),
    clearInputBounds: () => controllerRef.current?.clearInputBounds(),
    selectSquare: square => controllerRef.current?.selectSquare(square),
  }), []);

  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const controller = new BoardController();
    controller.attach(createRenderer(surface, controller.initialConfiguration(props)));
    controllerRef.current = controller;
    const refresh = () => controller.clearInputBounds();
    surface.addEventListener("mousedown", refresh, true);
    surface.addEventListener("touchstart", refresh, { capture: true, passive: true });
    // A banner may translate the board during a held gesture without resizing it.
    document.addEventListener("mousemove", refresh, true);
    document.addEventListener("touchmove", refresh, { capture: true, passive: true });
    return () => {
      surface.removeEventListener("mousedown", refresh, true);
      surface.removeEventListener("touchstart", refresh, true);
      document.removeEventListener("mousemove", refresh, true);
      document.removeEventListener("touchmove", refresh, true);
      controller.destroy();
      controllerRef.current = null;
      surface.replaceChildren();
    };
  }, []);

  useLayoutEffect(() => { controllerRef.current?.update(props); });
  useLayoutEffect(() => {
    if (keyboardEnabled && document.activeElement === hostRef.current) {
      setCursor({ square: firstSquare, description: controllerRef.current?.describeSquare(firstSquare) ?? firstSquare });
    } else {
      setCursor(null);
    }
  }, [keyboardEnabled, firstSquare, props.fen, props.positionIdentity, props.positionRevision]);
  useLayoutEffect(() => { controllerRef.current?.clearInputBounds(); }, [size]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    const measure = () => {
      if (disposed) return;
      const width = host.getBoundingClientRect().width;
      const resizeLimit = fitBoardSize(width - resizeGutter, props.maxSize);
      const enabled = props.resizeMode === "drag" && resizeLimit > minimumResizeSize;
      const maximum = enabled ? resizeLimit : fitBoardSize(width, props.maxSize);
      availableSize.current = maximum;
      if (!enabled) endResize();
      setCanResize(enabled);
      applySize(enabled ? Math.min(preferredSize.current ?? maximum, maximum) : maximum);
      controllerRef.current?.clearInputBounds();
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(host);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    measure();
    return () => {
      disposed = true;
      endResize();
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [applySize, endResize, props.maxSize, props.resizeMode]);

  useLayoutEffect(() => {
    if (!props.layoutAnchor || typeof ResizeObserver === "undefined") return;
    let disposed = false;
    const refresh = () => { if (!disposed) controllerRef.current?.clearInputBounds(); };
    const observer = new ResizeObserver(refresh);
    observer.observe(props.layoutAnchor);
    refresh();
    return () => { disposed = true; observer.disconnect(); };
  }, [props.layoutAnchor]);

  const cursorFile = cursor ? files.indexOf(cursor.square[0]) : 0;
  const cursorRank = cursor ? Number(cursor.square[1]) - 1 : 0;
  const description = [props.ariaDescribedBy, keyboardEnabled ? keyboardHelp : null].filter(Boolean).join(" ");
  return <div ref={hostRef} role="group" aria-label={props.ariaLabel ?? "Interactive chessboard"}
    aria-describedby={description || undefined} aria-disabled={Boolean(props.locked || props.readOnly)}
    tabIndex={props.tabIndex ?? 0} onKeyDown={moveWithKeyboard}
    onFocus={event => {
      if (event.currentTarget.contains(event.relatedTarget)) return;
      if (keyboardEnabled) focusSquare(firstSquare);
      props.onInteraction?.({ type: "focus",
        positionIdentity: props.positionIdentity, positionRevision: props.positionRevision });
    }}
    onBlur={event => {
      if (event.currentTarget.contains(event.relatedTarget)) return;
      if (keyboardEnabled && cursor) controllerRef.current?.selectSquare(null);
      setCursor(null);
      props.onInteraction?.({ type: "blur",
        positionIdentity: props.positionIdentity, positionRevision: props.positionRevision });
    }}
    className={`tempo-board ${props.className ?? ""}`} style={props.style}
    data-position-identity={props.positionIdentity} data-position-revision={props.positionRevision}
    data-fen={props.fen} data-orientation={props.orientation} data-mode={props.mode}>
    <div className={`tempo-board-surface tempo-coordinates-${props.coordinates ?? "squares"} tempo-theme-${props.theme ?? "brown"} tempo-pieces-${props.pieceSet ?? "cburnett"}`}
      style={{ width: size, height: size, visibility: size ? "visible" : "hidden" }}>
      <div className="cg-wrap" ref={surfaceRef} onPointerDownCapture={() => {
        setCursor(null);
        props.onSurfacePointerDown?.();
      }} />
      {keyboardEnabled && cursor && <span aria-hidden="true" className="tempo-board-keyboard-square"
        style={{ left: (white ? cursorFile : 7 - cursorFile) * 12.5 + "%",
          top: (white ? 7 - cursorRank : cursorRank) * 12.5 + "%" }} />}
      {props.surfaceOverlay != null && <div className="tempo-board-surface-overlay">
        {props.surfaceOverlay}
      </div>}
      {canResize && (
        <div className="tempo-board-resize-handle" aria-hidden="true" title="Drag to resize board"
          onPointerDown={startResize} onPointerMove={moveResize} onPointerUp={finishResize}
          onPointerCancel={finishResize} onLostPointerCapture={finishResize} />
      )}
    </div>
    {props.keyboardMoves && <>
      <span className="tempo-board-visually-hidden" id={keyboardHelp}>
        Use arrow keys to find a square. Enter or Space selects it. Escape clears the selection.
      </span>
      <span className="tempo-board-visually-hidden" role="status">{keyboardEnabled && cursor?.description}</span>
    </>}
  </div>;
});
