import type { Api } from "@lichess-org/chessground/api";
import type { Config } from "@lichess-org/chessground/config";
import type { DrawShape } from "@lichess-org/chessground/draw";
import { cancel as cancelDrawing } from "@lichess-org/chessground/draw";
import type { BoardDiagnosticEvent, BoardHandle, BoardInputSnapshot, BoardProps, BoardShape, Square } from "./types.js";
import { copyDestinations, copyShapes, drawingShapes, rendererShapes, reportRejectedSelection, sameDestinations, sameShapes } from "./position.js";

const brushes = {
  green: { key: "g", color: "#4f8a59", opacity: 0.88, lineWidth: 10 },
  red: { key: "r", color: "#b45f50", opacity: 0.88, lineWidth: 10 },
  blue: { key: "b", color: "#4e7ca8", opacity: 0.88, lineWidth: 10 },
  yellow: { key: "y", color: "#d0a83f", opacity: 0.92, lineWidth: 11 },
  maia: { key: "m", color: "#8a62a5", opacity: 0.9, lineWidth: 10 },
};

function isSquare(value: string): value is Square { return /^[a-h][1-8]$/.test(value); }

/** Internal adapter. A fresh instance owns each mounted Chessground lifecycle. */
export class BoardController {
  private api?: Api;
  private props?: BoardProps;
  private generation = 0;
  private active = true;
  private autoShapes: BoardShape[] = [];
  private drawnShapes: BoardShape[] = [];
  private readonly reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  private stopWatchingMotion?: () => void;

  attach(api: Api): void {
    this.api = api;
    const motion = this.reducedMotion;
    if (!motion) return;
    if (typeof motion.addEventListener === "function" && typeof motion.removeEventListener === "function") {
      motion.addEventListener("change", this.updateAnimation);
      this.stopWatchingMotion = () => motion.removeEventListener("change", this.updateAnimation);
    } else if (typeof motion.addListener === "function" && typeof motion.removeListener === "function") {
      motion.addListener(this.updateAnimation);
      this.stopWatchingMotion = () => motion.removeListener(this.updateAnimation);
    }
  }

  private pieceAnimation(duration = 180): NonNullable<Config["animation"]> {
    return { enabled: !this.reducedMotion?.matches, duration };
  }

  private updateAnimation = (): void => {
    if (!this.api) return;
    const animation = this.pieceAnimation(this.props?.animationDurationMs);
    if (!animation.enabled) this.api.state.animation.current = undefined;
    this.api.set({ animation });
  };


  reportRejectedMove = (from: Square, to: Square): void => {
    const props = this.props;
    if (props?.mode !== "legal" || !this.canInteract()) return;
    props.onRejectedMove?.({ from, to, positionIdentity: props.positionIdentity,
      positionRevision: props.positionRevision });
  };

  private canInteract(): boolean {
    return this.active && Boolean(this.props) && !this.props?.locked && !this.props?.readOnly;
  }

  private canDraw(): boolean {
    return this.active && Boolean(this.props) && this.props?.drawingEnabled !== false &&
      (this.canInteract() || Boolean(this.props?.drawingWhileLocked));
  }

  lockedDrawingBrush = (): BoardProps["lockedDrawingBrush"] =>
    this.canDraw() && !this.canInteract() ? this.props?.lockedDrawingBrush : undefined;

  private events(): Config {
    const generation = this.generation;
    const current = () => generation === this.generation && this.canInteract() ? this.props : undefined;
    return {
      movable: { events: { after: (from, to) => {
        const props = current();
        if (!props || props.mode === "select" || !isSquare(from) || !isSquare(to)) return;
        const event = { from, to, positionIdentity: props.positionIdentity, positionRevision: props.positionRevision };
        if (props.mode === "free") props.onFreeMove?.(event);
        else props.onMove?.(event);
      } } },
      events: { select: square => {
        const props = current();
        if (props && props.mode !== "legal" && isSquare(square)) props.onSelect?.({ square,
          positionIdentity: props.positionIdentity, positionRevision: props.positionRevision });
      } },
      drawable: { onChange: (shapes: DrawShape[]) => {
        const props = generation === this.generation && this.canDraw() ? this.props : undefined;
        if (props) props.onDrawingChange?.({
          shapes: drawingShapes(shapes as BoardShape[]), positionIdentity: props.positionIdentity,
          positionRevision: props.positionRevision,
        });
      } },
    };
  }

  update(next: BoardProps, forceReset = false): void {
    if (!this.active || !this.api) return;
    const previous = this.props;
    const modeChanged = previous !== undefined && previous.mode !== next.mode;
    const positionChanged = !previous || previous.fen !== next.fen ||
      previous.positionIdentity !== next.positionIdentity || previous.positionRevision !== next.positionRevision ||
      previous.orientation !== next.orientation || previous.turn !== next.turn || modeChanged;
    const retaining = Boolean(next.locked && next.retainMoveOnLock);
    const wasRetaining = Boolean(previous?.locked && previous.retainMoveOnLock);
    const invalidated = forceReset || !previous || positionChanged || retaining !== wasRetaining ||
      Boolean(previous.locked) !== Boolean(next.locked) || Boolean(previous.readOnly) !== Boolean(next.readOnly) ||
      (previous.drawingEnabled !== false) !== (next.drawingEnabled !== false) ||
      Boolean(previous.drawingWhileLocked) !== Boolean(next.drawingWhileLocked) ||
      previous.lockedDrawingBrush !== next.lockedDrawingBrush ||
      !sameDestinations(previous.destinations, next.destinations);
    // Snapshot all mutable input data. Future callback-only updates use the latest committed handlers.
    this.props = { ...next, destinations: copyDestinations(next.destinations),
      lastMove: next.lastMove ? [...next.lastMove] : undefined,
      shapes: copyShapes(next.shapes), drawnShapes: copyShapes(next.drawnShapes) };
    if (previous && previous.animationDurationMs !== next.animationDurationMs)
      this.updateAnimation();
    const config: Config = {};
    if (invalidated) {
      this.generation += 1;
      this.api.cancelMove();
      this.diagnostic("cancel-move");
      // cancelMove only cancels piece input in Chessground 10.1.1. A held drawing
      // otherwise finishes through the replacement onChange handler.
      cancelDrawing(this.api.state);
      // Chessground moves pieces before its delayed callback; cancellation alone cannot restore them.
      if (forceReset || positionChanged || !retaining) {
        Object.assign(config, { fen: next.fen, orientation: next.orientation, turnColor: next.turn,
          check: next.check, lastMove: next.lastMove ? [...next.lastMove] : undefined });
      }
      const enabled = this.canInteract();
      Object.assign(config, this.events());
      config.movable = { ...config.movable, free: next.mode === "free",
        color: !enabled || next.mode === "select" ? undefined : next.mode === "free" ? "both" : next.turn,
        dests: copyDestinations(next.destinations), showDests: next.showDestinations !== false };
      config.draggable = { enabled: enabled && next.mode !== "select", showGhost: true };
      config.selectable = { enabled };
      config.drawable = { ...config.drawable, enabled: this.canDraw() };
    } else {
      if (previous.check !== next.check) config.check = next.check;
      if (previous.lastMove?.[0] !== next.lastMove?.[0] || previous.lastMove?.[1] !== next.lastMove?.[1])
        config.lastMove = next.lastMove ? [...next.lastMove] : undefined;
      if (previous.showDestinations !== next.showDestinations)
        config.movable = { showDests: next.showDestinations !== false };
    }
    if (modeChanged) this.clearInputBounds();
    const edges = next.coordinates === "edges" || next.coordinates === "inset";
    const coordinatesChanged = edges !== (previous?.coordinates === "edges" || previous?.coordinates === "inset");
    if (coordinatesChanged) {
      config.coordinatesOnSquares = !edges;
      config.ranksPosition = edges ? "left" : "right";
    }
    if (Object.keys(config).length) {
      if (config.fen && wasRetaining && previous?.fen === next.fen) {
        const animation = this.api.state.animation;
        const enabled = animation.enabled;
        animation.current = undefined;
        animation.enabled = false;
        this.api.set(config);
        animation.enabled = enabled;
      } else {
        this.api.set(config);
      }
      this.diagnostic("set", Object.keys(config));
    }
    if (coordinatesChanged && previous) this.api.redrawAll();
    const autoShapes = next.shapes ?? [];
    const drawnShapes = next.drawnShapes ?? [];
    if (invalidated || !sameShapes(this.autoShapes, autoShapes)) {
      this.autoShapes = copyShapes(autoShapes);
      this.api.setAutoShapes(rendererShapes(autoShapes) as DrawShape[]);
      this.diagnostic("annotations");
    }
    if (invalidated || !sameShapes(this.drawnShapes, drawnShapes)) {
      this.drawnShapes = copyShapes(drawnShapes);
      this.api.setShapes(rendererShapes(drawnShapes) as DrawShape[]);
      this.diagnostic("annotations");
    }
  }

  initialConfiguration(props: BoardProps): Config {
    const edges = props.coordinates === "edges" || props.coordinates === "inset";
    return { viewOnly: false, disableContextMenu: true, coordinates: true,
      fen: props.fen, orientation: props.orientation, turnColor: props.turn, check: props.check,
      lastMove: props.lastMove ? [...props.lastMove] : undefined,
      coordinatesOnSquares: !edges, ranksPosition: edges ? "left" : "right",
      animation: this.pieceAnimation(props.animationDurationMs),
      premovable: { enabled: false }, predroppable: { enabled: false }, autoCastle: true,
      drawable: { brushes, visible: true, enabled: false },
      movable: { color: undefined }, draggable: { enabled: false }, selectable: { enabled: false },
    };
  }

  readInputSnapshot(): BoardInputSnapshot | null {
    if (!this.active || !this.api) return null;
    const state = this.api.state, drag = state.draggable.current;
    if (!drag || !isSquare(drag.orig)) return null;
    const bounds = state.dom.bounds();
    const element = typeof drag.element === "function" ? undefined : drag.element;
    const match = element?.style.transform.match(/^translate\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px\s*\)$/);
    return { started: drag.started, origin: drag.orig, originalPointer: [drag.origPos[0], drag.origPos[1]],
      orientation: state.orientation, bounds: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height },
      animation: { enabled: state.animation.enabled, durationMs: state.animation.duration },
      piecePosition: match ? [Number(match[1]), Number(match[2])] : null };
  }
  private diagnostic(kind: BoardDiagnosticEvent["kind"], changed: readonly string[] = []): void {
    if (!this.active || !this.props) return;
    this.props.onDiagnosticEvent?.({ kind, changed: [...changed], positionIdentity: this.props.positionIdentity,
      positionRevision: this.props.positionRevision });
  }
  geometryChanged(): void { this.diagnostic("redraw"); }
  clearInput(): void { if (this.props) this.update(this.props, true); }
  previewPromotion: BoardHandle["previewPromotion"] = (square, role) => {
    const state = this.api?.state;
    if (!state || state.lastMove?.[1] !== square) return;
    const piece = state.pieces.get(square);
    if (piece?.role === "pawn") {
      state.pieces.set(square, { ...piece, role });
      state.dom.redraw();
    }
  };
  clearInputBounds(): void { this.api?.state.dom.bounds.clear(); }
  describeSquare(square: Square): string {
    const piece = this.api?.state.pieces.get(square);
    return piece ? `${square}, ${piece.color} ${piece.role}` : `${square}, empty`;
  }
  selectSquare(square: Square | null): void {
    if (!this.canInteract() || !this.api) return;
    const state = this.api.state;
    reportRejectedSelection(state, square ?? undefined, this.reportRejectedMove);
    this.api.selectSquare(square);
  }
  destroy(): void {
    if (!this.active) return;
    this.active = false;
    this.stopWatchingMotion?.();
    this.stopWatchingMotion = undefined;
    this.generation += 1;
    if (this.api) {
      this.api.cancelMove();
      cancelDrawing(this.api.state);
    }
    this.api?.destroy();
    this.api = undefined;
    this.props = undefined;
  }
}
