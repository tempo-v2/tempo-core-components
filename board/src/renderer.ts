// Package-owned lifecycle adapter for pinned Chessground 10.1.1. Its top-level
// factory does not retain ResizeObservers or cancel its deferred redraw. Keep
// upstream rules/rendering/input modules; own construction and disposal here.
// Derived from lichess-org/chessground (GPL-3.0-or-later); see notices/THIRD-PARTY.md.
import { start, type Api } from "@lichess-org/chessground/api";
import { configure, type Config } from "@lichess-org/chessground/config";
import { defaults, type State } from "@lichess-org/chessground/state";
import { renderWrap } from "@lichess-org/chessground/wrap";
import { render, renderResized, updateBounds } from "@lichess-org/chessground/render";
import { render as renderAutoPieces, renderResized as resizeAutoPieces } from "@lichess-org/chessground/autoPieces";
import { renderSvg } from "@lichess-org/chessground/svg";
import { isDraggable, canMove, getKeyAtDomPos, getSnappedKeyAtDomPos, whitePov } from "@lichess-org/chessground/board";
import * as drag from "@lichess-org/chessground/drag";
import * as draw from "@lichess-org/chessground/draw";
import { eventPosition, memo, isRightButton, createEl, setVisible } from "@lichess-org/chessground/util";
import type { MouchEvent } from "@lichess-org/chessground/types";
import type { BoardInputSnapshot, BoardMode, BoardProps, BoardShape, Square } from "./types.js";
import type { DrawShape } from "@lichess-org/chessground/draw";
import { drawingShapes, reportRejectedSelection } from "./position.js";

// Values and outward event handlers only; this adapter never reads Controller state.
export interface InputPolicy {
  readonly identity: string;
  readonly revision: number;
  readonly mode: BoardMode;
  readonly canInteract: boolean;
  readonly canDraw: boolean;
  readonly lockedBrush: BoardProps["lockedDrawingBrush"];
  readonly onMove: BoardProps["onMove"];
  readonly onFreeMove: BoardProps["onFreeMove"];
  readonly onRejectedMove: BoardProps["onRejectedMove"];
  readonly onSelect: BoardProps["onSelect"];
  readonly onDrawingChange: BoardProps["onDrawingChange"];
}
export type BoardRendererApi = Pick<Api, "set" | "cancelMove" | "redrawAll" | "setShapes" | "setAutoShapes" | "destroy"> & {
  setInputPolicy(policy: InputPolicy, invalidated: boolean): Config | undefined;
  cancelDrawing(): void;
  setAnimation(animation: NonNullable<Config["animation"]>): void;
  setWithoutAnimation(config: Config): void;
  inputSnapshot(): BoardInputSnapshot | null;
  previewPromotion: (square: Square, role: "queen" | "rook" | "bishop" | "knight") => void;
  clearInputBounds(): void;
  describeSquare(square: Square): string;
  selectInputSquare(square: Square | null): void;
};
const isSquare = (value: string): value is Square => /^[a-h][1-8]$/.test(value);

// Chessground supplies oriented endpoints, shortening, width and marker geometry.
// Paint the shaft and head as one filled silhouette: WebKit drops SVG markers
// when a filter is applied to their line. Both subpaths have the same winding.
function renderArrowSilhouette(line: Element, layer: SVGElement): SVGPathElement {
  const markerId = line.getAttribute("marker-end")!.slice(5, -1);
  const marker = layer.querySelector(`marker[id="${markerId}"]`)!;
  const number = (name: string) => Number(line.getAttribute(name));
  const x1 = number("x1"), y1 = number("y1"), x2 = number("x2"), y2 = number("y2");
  const width = number("stroke-width"), radius = width / 2;
  const length = Math.hypot(x2 - x1, y2 - y1);
  const ux = (x2 - x1) / length, uy = (y2 - y1) / length;
  const point = (x: number, y: number, along: number, across: number) =>
    `${x + ux * along - uy * across} ${y + uy * along + ux * across}`;
  const ref = Number(marker.getAttribute("refX"));
  // Match the pinned marker's M0,0 V4 L3,2 Z geometry and round linecaps.
  const shaft = `M ${point(x1, y1, 0, radius)} L ${point(x2, y2, 0, radius)} A ${radius} ${radius} 0 0 0 ${point(x2, y2, 0, -radius)} L ${point(x1, y1, 0, -radius)} A ${radius} ${radius} 0 0 0 ${point(x1, y1, 0, radius)} Z`;
  const head = `M ${point(x2, y2, -ref * width, 2 * width)} L ${point(x2, y2, (3 - ref) * width, 0)} L ${point(x2, y2, -ref * width, -2 * width)} Z`;
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", shaft + " " + head);
  path.setAttribute("fill", line.getAttribute("stroke")!);
  path.setAttribute("opacity", line.getAttribute("opacity")!);
  line.replaceWith(path);
  return path;
}

let nextOutlineId = 0;
// Document capture and the target board see the same MouseEvent. Share only
// the identity of a consumed press, never another renderer's held state.
const canceledDragPresses = new WeakSet<Event>();

export function createRenderer(element: HTMLElement, config: Config): BoardRendererApi {
  const outlineId = `tempo-arrow-outline-${++nextOutlineId}`;
  const state = defaults() as State;
  configure(state, config);
  let alive = true;
  let policy: InputPolicy | undefined;
  let eventGeneration = 0;
  // A first touch may be a modifier even on a selected legal destination.
  // Defer Chessground selection (which can immediately play a move) until
  // release or a deliberate piece drag. No timer or synthetic mouse events.
  let pendingTouch: { origin: Square; press: MouchEvent } | undefined;
  let modifierId: number | undefined;
  let activeTouchId: number | undefined;
  let activeInput: "touch" | "mouse" | undefined;
  let activeMouseButton: number | undefined;
  let activeMouseStart: Event | undefined;
  let canceledRightContext = false;
  const clearActiveInput = () => {
    pendingTouch = undefined;
    activeTouchId = undefined;
    activeInput = undefined;
    activeMouseButton = undefined;
    activeMouseStart = undefined;
  };
  const abandonInput = () => { modifierId = undefined; clearActiveInput(); drag.cancel(state); draw.cancel(state); };
  const reportRejectedMove = (from: Square, to: Square) => {
    const current = policy;
    if (alive && current?.canInteract && current.mode === "legal")
      current.onRejectedMove?.({ from, to, positionIdentity: current.identity, positionRevision: current.revision });
  };
  const startPieceInput = (input: MouchEvent) => {
    if ((input.isTrusted || state.trustAllEvents) && (input.buttons ?? 0) <= 1 && (input.touches?.length ?? 0) <= 1) {
      const position = eventPosition(input);
      const square = position && getKeyAtDomPos(position, whitePov(state), state.dom.bounds());
      if (square !== "a0") reportRejectedSelection(state, square, reportRejectedMove);
    }
    drag.start(state, input);
  };
  const lockedDrawingBrush = () => policy?.lockedBrush;
  let frame: number | undefined;
  let unbindBoard = () => {};
  let unbindDocument = () => {};
  const currentDrawing = () => state.drawable.current;
  const resize = () => {
    if (!alive) return;
    state.dom.bounds.clear();
    updateBounds(state);
    renderResized(state);
    if (state.dom.elements.autoPieces) resizeAutoPieces(state);
  };
  // The wrap is stable across orientation redraws. One observer owns its entire
  // lifetime and always reads the current DOM; retained notifications are fenced.
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(resize);
  const redrawAll = () => {
    if (!alive) return;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    unbindBoard();
    const elements = renderWrap(element, state);
    // One filter per mounted Board: expand the source alpha by a small amount
    // in board coordinates, then paint black behind the original line and
    // marker. A unique id keeps independently mounted boards isolated.
    for (const [svg, suffix] of [[elements.shapes, "above"], [elements.shapesBelow, "below"]] as const) {
      const defs = svg?.querySelector("defs");
      if (!defs) continue;
      const ns = "http://www.w3.org/2000/svg";
      const make = (name: string, attrs: Record<string, string>) => {
        const node = document.createElementNS(ns, name);
        for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
        return node;
      };
      const filter = make("filter", { id: `${outlineId}-${suffix}`, filterUnits: "userSpaceOnUse", primitiveUnits: "userSpaceOnUse",
        x: "-5", y: "-5", width: "10", height: "10" });
      filter.appendChild(make("feMorphology", { in: "SourceAlpha", operator: "dilate", radius: ".02", result: "spread" }));
      filter.appendChild(make("feFlood", { "flood-color": "black", result: "black" }));
      filter.appendChild(make("feComposite", { in: "black", in2: "spread", operator: "in", result: "outline" }));
      const merge = make("feMerge", {});
      merge.appendChild(make("feMergeNode", { in: "outline" }));
      merge.appendChild(make("feMergeNode", { in: "SourceGraphic" }));
      filter.appendChild(merge);
      defs.appendChild(filter);
    }
    // Permissions may start disabled. Ghost structure must still exist before
    // later set() calls enable dragging, including after orientation changes.
    if (!elements.ghost) {
      elements.ghost = createEl("piece", "ghost");
      setVisible(elements.ghost, false);
      elements.container.appendChild(elements.ghost);
    }
    const redrawNow = (skipSvg?: boolean) => {
      if (!alive || state.dom.elements !== elements) return;
      render(state);
      if (elements.autoPieces) renderAutoPieces(state, elements.autoPieces);
      if (!skipSvg && elements.shapes) {
        const previousSvgHash = state.drawable.prevSvgHash;
        renderSvg(state, elements);
        if (state.drawable.prevSvgHash !== previousSvgHash) for (const [layer, suffix] of [[elements.shapes, "above"], [elements.shapesBelow, "below"]] as const) {
          // Convert newly rendered marker lines only. Retained shape groups
          // keep their completed silhouette until Chessground replaces them.
          if (!layer) continue;
          for (const line of layer.querySelectorAll("g line[marker-end]")) {
            const glow = line.parentElement?.getAttribute("filter") === "url(#cg-filter-blur)";
            const path = renderArrowSilhouette(line, layer);
            if (!glow) path.setAttribute("filter", `url(#${outlineId}-${suffix})`);
          }
        }
        // Encoding changes the renderer's string length. Use the literal length
        // for the pinned label's typography while retaining its geometry.
        for (const text of element.querySelectorAll(".cg-custom-svgs text, .cg-custom-below text")) {
          const scale = 0.75 ** (text.textContent?.length ?? 0);
          text.setAttribute("font-size", String(0.4 * scale));
          text.setAttribute("y", String(0.13 * scale));
        }
      }
    };
    state.dom = { elements, bounds: memo(() => elements.board.getBoundingClientRect()), redrawNow,
      redraw: () => {
        if (!alive || state.dom.elements !== elements || frame !== undefined) return;
        frame = requestAnimationFrame(() => { frame = undefined; redrawNow(); });
      }, unbind: () => { unbindBoard(); unbindDocument(); observer?.disconnect(); } };
    state.drawable.prevSvgHash = "";
    updateBounds(state);
    redrawNow();
    // Bind only package-supported piece/drawing input. The package owns its
    // observer and document listeners so both can be disposed together.
    const onStart = (event: Event) => {
      if (!alive || state.dom.elements !== elements) return;
      const input = event as MouchEvent;
      // A right-button chord belongs to cancellation of the held left drag.
      // Never start a drawing on the target board from that chord.
      if (!input.touches && input.button === 2 && canceledDragPresses.has(event)) return;
      // Other buttons and touches cannot retire a held input. A second down
      // for its own mouse button proves the earlier release was missed.
      if (activeInput && (state.draggable.current || state.drawable.current)) {
        if (activeInput === "mouse" && !input.touches && input.button === activeMouseButton) abandonInput();
        else return;
      }
      activeTouchId = undefined;
      activeInput = undefined;
      activeMouseButton = undefined;
      activeMouseStart = undefined;
      const brush = lockedDrawingBrush();
      if (policy?.canDraw && input.touches && (brush || !input.shiftKey)) {
        event.preventDefault();
        if (input.touches.length === 1) {
          modifierId = input.touches[0].identifier;
          if (policy.canInteract) {
            // Capture the origin during dispatch. Retargeting and later
            // movement must not change the starting square or drag target.
            const { clientX, clientY } = input.touches[0];
            state.dom.bounds.clear();
            const origin = getKeyAtDomPos([clientX, clientY], whitePov(state), state.dom.bounds());
            if (!origin || !isSquare(origin)) return;
            const press = { clientX, clientY, target: input.target, isTrusted: input.isTrusted,
              ctrlKey: input.ctrlKey, touches: input.touches, cancelable: input.cancelable,
              preventDefault() {} } as MouchEvent;
            pendingTouch = { origin, press };
          }
          return;
        }
        pendingTouch = undefined;
        const pen = input.changedTouches?.[0];
        if (modifierId === undefined || input.touches.length !== 2 || !pen ||
            pen.identifier === modifierId || !Array.from(input.touches).some(t => t.identifier === modifierId)) return;
        state.dom.bounds.clear();
        const orig = getKeyAtDomPos([pen.clientX, pen.clientY], whitePov(state), state.dom.bounds());
        if (!orig) return;
        activeInput = "touch";
        activeTouchId = pen.identifier;
        state.drawable.current = { orig, pos: [pen.clientX, pen.clientY], brush: brush ?? "green", snapToValidMove: false };
        draw.processDraw(state);
        return;
      }
      if (modifierId !== undefined || (brush && !isRightButton(input))) return;
      if (state.draggable.current) drag.cancel(state);
      else if (state.drawable.current) draw.cancel(state);
      else if (input.shiftKey || isRightButton(input)) {
        if (state.drawable.enabled) {
          draw.start(state, input);
          const drawing = currentDrawing();
          if (brush && drawing) {
            drawing.brush = brush;
            drawing.snapToValidMove = false;
          }
        }
      } else if (!state.viewOnly) {
        startPieceInput(input);
      }
      // Remember only a touch that actually began a drawing or piece drag.
      // A cancellation for another finger or board must not cancel this input.
      if (state.draggable.current || state.drawable.current) {
        if (input.touches?.length === 1) {
          activeInput = "touch";
          activeTouchId = input.touches[0].identifier;
        } else if (!input.touches) {
          activeInput = "mouse";
          activeMouseButton = input.button ?? 0;
          activeMouseStart = event;
        }
      }
    };
    const onContextMenu = (event: Event) => { if (alive) event.preventDefault(); };
    elements.board.addEventListener("contextmenu", onContextMenu);
    elements.board.addEventListener("mousedown", onStart, { passive: false });
    elements.board.addEventListener("touchstart", onStart, { passive: false });
    unbindBoard = () => {
      elements.board.removeEventListener("contextmenu", onContextMenu);
      elements.board.removeEventListener("mousedown", onStart);
      elements.board.removeEventListener("touchstart", onStart);
    };
  };
  redrawAll();
  // Route document input by the gesture that actually started on this board.
  // Never stop propagation: independently mounted boards each own a listener.
  const matchesInput = (event: Event): boolean => {
    const input = event as MouchEvent;
    if (event.type.startsWith("touch"))
      return activeInput === "touch" && activeTouchId !== undefined &&
        Array.from(input.changedTouches ?? []).some(touch => touch.identifier === activeTouchId);
    return activeInput === "mouse" && (event.type !== "mouseup" || input.button === activeMouseButton);
  };
  const resolveSingleTouch = (point: Touch, released: boolean) => {
    if (!pendingTouch) return;
    const { origin, press } = pendingTouch;
    const start = eventPosition(press);
    if (!start) return abandonInput();
    if (!released && Math.hypot(point.clientX - start[0], point.clientY - start[1]) < state.draggable.distance) return;
    state.dom.bounds.clear();
    const orig = getKeyAtDomPos(start, whitePov(state), state.dom.bounds());
    // A layout shift must not turn a deferred tap into a different move.
    if (orig !== origin) {
      pendingTouch = undefined;
      return;
    }
    if (!isDraggable(state, orig) || (state.selected && canMove(state, state.selected, orig))) {
      // Sliding off a destination cancels its tap even if no touchmove
      // arrived. A held finger can still modify a subsequent pen touch.
      if (orig !== getKeyAtDomPos([point.clientX, point.clientY], whitePov(state), state.dom.bounds())) {
        pendingTouch = undefined;
        return;
      }
      if (!released) return;
    }
    pendingTouch = undefined;
    activeTouchId = modifierId;
    modifierId = undefined;
    activeInput = "touch";
    startPieceInput(press);
    if (!state.draggable.current) clearActiveInput();
  };
  // Finish in capture phase even when the release target stops propagation.
  const onRelease = (event: Event) => {
    if (alive && modifierId !== undefined && event.type === "touchend") {
      const release = event as TouchEvent;
      const point = Array.from(release.changedTouches).find(t => t.identifier === modifierId);
      if (point) {
        if (!release.touches.length) resolveSingleTouch(point, true);
        if (modifierId !== undefined) return abandonInput();
      }
    }
    if (!alive || !matchesInput(event)) return;
    // A board can move without a resize or pointer event. Resolve this release
    // against its current geometry, not the last drag-frame bounds.
    state.dom.bounds.clear();
    const input = event as MouchEvent;
    const changed = event.type === "touchend"
      ? Array.from(input.changedTouches ?? []).find(touch => touch.identifier === activeTouchId)
      : undefined;
    const position: [number, number] | undefined = changed
      ? [changed.clientX, changed.clientY] : eventPosition(input);
    const drawing = currentDrawing();
    const current = state.draggable.current;
    if (drawing && position) {
      drawing.pos = position;
      const direct = getKeyAtDomPos(position, whitePov(state), state.dom.bounds());
      if (!direct) drawing.snapToValidMove = false;
      const mouseSq = drawing.snapToValidMove
        ? getSnappedKeyAtDomPos(drawing.orig, position, whitePov(state), state.dom.bounds()) : direct;
      drawing.mouseSq = mouseSq;
      drawing.dest = mouseSq !== drawing.orig ? mouseSq : undefined;
    }
    if (current && position) {
      current.pos = position;
      const dx = position[0] - current.origPos[0], dy = position[1] - current.origPos[1];
      if (!current.started && dx * dx + dy * dy >= state.draggable.distance ** 2) current.started = true;
    }
    const sameTouchTarget = event.type !== "touchend" || !current || current.newPiece || current.originTarget === event.target;
    const to = current && getKeyAtDomPos(position ?? current.pos, whitePov(state), state.dom.bounds());
    const rejected = current && sameTouchTarget && current.started && !current.newPiece && !drawing &&
      state.movable.color === state.turnColor && current.piece.color === state.turnColor &&
      to && to !== "a0" && current.orig !== "a0" && to !== current.orig && !canMove(state, current.orig, to)
      ? { from: current.orig, to } : undefined;
    clearActiveInput();
    if (rejected) reportRejectedMove(rejected.from, rejected.to);
    if (!alive) return;
    if (state.drawable.current) { if (state.drawable.enabled) draw.end(state); }
    else if (!state.viewOnly) drag.end(state, input);
  };
  const onTouchCancel = (event: Event) => {
    if (!alive || (!matchesInput(event) && !Array.from((event as TouchEvent).changedTouches)
        .some(t => t.identifier === modifierId))) return;
    abandonInput();
  };
  // Chessground ignores movement with two global touches and would otherwise
  // release at the last single-touch square. Retire that ambiguous gesture.
  const onAdditionalTouchStart = (event: Event) => {
    const input = event as MouchEvent;
    if (alive && modifierId !== undefined) {
      if ((input.touches?.length ?? 0) > 2 || !state.dom.elements.board.contains(event.target as Node)) abandonInput();
      return;
    }
    if (!alive || activeInput !== "touch" || activeTouchId === undefined) return;
    if (Array.from(input.changedTouches ?? []).some(touch => touch.identifier !== activeTouchId)) abandonInput();
  };
  const onBlur = () => { canceledRightContext = false; if (alive) abandonInput(); };
  // A renewed down may land outside this board; fence its old gesture without
  // stopping the new event. Right down cancels a held left-piece gesture.
  const onMouseStart = (event: Event) => {
    const input = event as MouchEvent;
    canceledRightContext = false;
    if (!alive || activeInput !== "mouse" || event === activeMouseStart) return;
    if (activeMouseButton === 0 && state.draggable.current && input.button === 2) {
      // A right-only button mask also proves a previous left release was lost.
      // Retire that stale drag but allow the new independent right gesture.
      if ((input.buttons ?? 0) & 1) {
        canceledRightContext = true;
        canceledDragPresses.add(event);
        event.preventDefault();
      }
      abandonInput();
      return;
    }
    if (input.button === activeMouseButton) abandonInput();
  };
  const onCanceledContextMenu = (event: Event) => {
    if (!alive || !canceledRightContext || (event as MouseEvent).button !== 2) return;
    canceledRightContext = false;
    event.preventDefault();
  };
  const onMove = (event: Event) => {
    if (alive && pendingTouch && event.type === "touchmove") {
      const point = Array.from((event as TouchEvent).changedTouches).find(t => t.identifier === modifierId);
      if (point) resolveSingleTouch(point, false);
    }
    if (!alive || !matchesInput(event)) return;
    const input = event as MouchEvent;
    // DOM button indexes and `buttons` masks have a different middle/right order.
    const mask = activeMouseButton === undefined ? undefined : [1, 4, 2, 8, 16][activeMouseButton];
    if (activeInput === "mouse" && mask !== undefined && typeof input.buttons === "number" && !(input.buttons & mask)) {
      abandonInput();
      return;
    }
    if (modifierId !== undefined && state.drawable.current) {
      const pen = Array.from(input.changedTouches ?? []).find(t => t.identifier === activeTouchId);
      if (pen) state.drawable.current.pos = [pen.clientX, pen.clientY];
      return;
    }
    if (state.drawable.current) { if (state.drawable.enabled) draw.move(state, input); }
    else if (!state.viewOnly) drag.move(state, input);
  };
  const onScroll = () => state.dom.bounds.clear();
  // This mirrors Chessground's document binding, with session routing added.
  // Coordinate refresh is retained for browsers without ResizeObserver.
  const needsResizeEvent = !("ResizeObserver" in window);
  if (needsResizeEvent) document.body.addEventListener("chessground.resize", resize);
  document.addEventListener("mouseup", onRelease, true);
  document.addEventListener("touchend", onRelease, true);
  document.addEventListener("touchcancel", onTouchCancel, true);
  document.addEventListener("touchstart", onAdditionalTouchStart, true);
  document.addEventListener("mousedown", onMouseStart, true);
  document.addEventListener("contextmenu", onCanceledContextMenu, true);
  window.addEventListener("blur", onBlur);
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("touchmove", onMove, true);
  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  window.addEventListener("resize", onScroll, { passive: true });
  unbindDocument = () => {
    if (needsResizeEvent) document.body.removeEventListener("chessground.resize", resize);
    document.removeEventListener("mouseup", onRelease, true);
    document.removeEventListener("touchend", onRelease, true);
    document.removeEventListener("touchcancel", onTouchCancel, true);
    document.removeEventListener("touchstart", onAdditionalTouchStart, true);
    document.removeEventListener("mousedown", onMouseStart, true);
    document.removeEventListener("contextmenu", onCanceledContextMenu, true);
    canceledRightContext = false;
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("touchmove", onMove, true);
    document.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onScroll);
    clearActiveInput();
  };
  observer?.observe(element);
  const api = start(state, redrawAll);
  const invalidateShapes = () => {
    // Upstream hashes omit label.fill and use a lossy text hash. Rebuild only
    // annotation children on explicit shape updates; pieces/held input survive.
    state.drawable.prevSvgHash = "";
    for (const layer of [state.dom.elements.shapes, state.dom.elements.shapesBelow,
      state.dom.elements.custom, state.dom.elements.customBelow]) layer?.querySelector("g")?.replaceChildren();
  };
  return { set: api.set,
    cancelMove: () => { clearActiveInput(); api.cancelMove(); },
    redrawAll: api.redrawAll,
    setInputPolicy(next, invalidated) {
      policy = next;
      if (!invalidated) return undefined;
      const generation = ++eventGeneration;
      const current = () => alive && eventGeneration === generation ? policy : undefined;
      return {
        // Drawable boards prevent touchstart to arbitrate two fingers. Handle
        // isolated empty squares directly since no compatibility click follows.
        blockTouchScroll: next.canDraw,
        movable: { events: { after: (from, to) => {
          const p = current();
          if (!p?.canInteract || p.mode === "select" || !isSquare(from) || !isSquare(to)) return;
          const event = { from, to, positionIdentity: p.identity, positionRevision: p.revision };
          if (p.mode === "free") p.onFreeMove?.(event);
          else p.onMove?.(event);
        } } },
        events: { select: square => {
          const p = current();
          if (p?.canInteract && p.mode !== "legal" && isSquare(square))
            p.onSelect?.({ square, positionIdentity: p.identity, positionRevision: p.revision });
        } },
        drawable: { onChange: (shapes: DrawShape[]) => {
          const p = current();
          if (p?.canDraw) p.onDrawingChange?.({ shapes: drawingShapes(shapes as BoardShape[]),
            positionIdentity: p.identity, positionRevision: p.revision });
        } },
      };
    },
    cancelDrawing: () => { modifierId = undefined; clearActiveInput(); if (alive) draw.cancel(state); },
    setAnimation: animation => {
      if (!alive) return;
      if (!animation.enabled) state.animation.current = undefined;
      api.set({ animation });
    },
    setWithoutAnimation: config => {
      if (!alive) return;
      const animation = state.animation;
      const enabled = animation.enabled;
      animation.current = undefined;
      animation.enabled = false;
      try { api.set(config); } finally { animation.enabled = enabled; }
    },
    inputSnapshot: () => {
      const drag = state.draggable.current;
      if (!alive || !drag || !isSquare(drag.orig)) return null;
      const bounds = state.dom.bounds();
      const element = typeof drag.element === "function" ? undefined : drag.element;
      const match = element?.style.transform.match(/^translate\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px\s*\)$/);
      return { started: drag.started, origin: drag.orig, originalPointer: [drag.origPos[0], drag.origPos[1]],
        orientation: state.orientation, bounds: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height },
        animation: { enabled: state.animation.enabled, durationMs: state.animation.duration },
        piecePosition: match ? [Number(match[1]), Number(match[2])] : null };
    },
    previewPromotion: (square, role) => {
      if (!alive || state.lastMove?.[1] !== square) return;
      const piece = state.pieces.get(square);
      if (piece?.role === "pawn") { state.pieces.set(square, { ...piece, role }); state.dom.redraw(); }
    },
    clearInputBounds: () => { if (alive) state.dom.bounds.clear(); },
    describeSquare: square => {
      const piece = alive ? state.pieces.get(square) : undefined;
      return piece ? `${square}, ${piece.color} ${piece.role}` : `${square}, empty`;
    },
    selectInputSquare: square => {
      if (!alive || !policy?.canInteract) return;
      reportRejectedSelection(state, square ?? undefined, reportRejectedMove);
      api.selectSquare(square);
    },
    setShapes: shapes => { if (alive) { invalidateShapes(); api.setShapes(shapes); } },
    setAutoShapes: shapes => { if (alive) { invalidateShapes(); api.setAutoShapes(shapes); } },
    destroy: () => {
      if (!alive) return;
      api.cancelMove();
      draw.cancel(state);
      alive = false;
      eventGeneration += 1;
      policy = undefined;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      api.destroy();
    },
  };
}
