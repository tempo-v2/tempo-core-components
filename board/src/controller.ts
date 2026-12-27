import type { BoardRendererApi } from "./renderer.js";
import type { Config } from "@lichess-org/chessground/config";
import type { DrawShape } from "@lichess-org/chessground/draw";
import type { BoardDiagnosticEvent, BoardHandle, BoardInputSnapshot, BoardProps, BoardShape, Square } from "./types.js";
import { copyDestinations, copyShapes, rendererShapes, sameDestinations, sameShapes } from "./position.js";

import { boardArrowColors } from "./palette.js";

const brushes = {
  green: { key: "g", color: boardArrowColors.green, opacity: 0.88, lineWidth: 10 },
  red: { key: "r", color: boardArrowColors.red, opacity: 0.88, lineWidth: 10 },
  blue: { key: "b", color: boardArrowColors.blue, opacity: 0.88, lineWidth: 10 },
  yellow: { key: "y", color: boardArrowColors.yellow, opacity: 0.92, lineWidth: 11 },
  maia: { key: "m", color: boardArrowColors.maia, opacity: 0.9, lineWidth: 10 },
  teal: { key: "t", color: boardArrowColors.teal, opacity: 0.9, lineWidth: 10 },
  slate: { key: "s", color: boardArrowColors.slate, opacity: 0.9, lineWidth: 10 },
};

/** Internal adapter. A fresh instance owns each mounted Chessground lifecycle. */
export class BoardController {
  private api?: BoardRendererApi;
  private props?: BoardProps;
  private active = true;
  private autoShapes: BoardShape[] = [];
  private drawnShapes: BoardShape[] = [];
  private readonly reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  private stopWatchingMotion?: () => void;

  attach(api: BoardRendererApi): void {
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
    this.api.setAnimation(animation);
  };


  private canInteract(): boolean {
    return this.active && Boolean(this.props) && !this.props?.locked && !this.props?.readOnly;
  }

  private canDraw(): boolean {
    return this.active && Boolean(this.props) && this.props?.drawingEnabled !== false &&
      (this.canInteract() || this.props?.drawingWhileLocked !== false);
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
      (previous.drawingWhileLocked !== false) !== (next.drawingWhileLocked !== false) ||
      previous.lockedDrawingBrush !== next.lockedDrawingBrush ||
      !sameDestinations(previous.destinations, next.destinations);
    // Snapshot all mutable input data. Future callback-only updates use the latest committed handlers.
    this.props = { ...next, destinations: copyDestinations(next.destinations),
      lastMove: next.lastMove ? [...next.lastMove] : undefined,
      shapes: copyShapes(next.shapes), drawnShapes: copyShapes(next.drawnShapes) };
    if (previous && previous.animationDurationMs !== next.animationDurationMs)
      this.updateAnimation();
    const config: Config = {};
    const canInteract = this.canInteract();
    const canDraw = this.canDraw();
    const eventConfig = this.api.setInputPolicy({
      identity: next.positionIdentity, revision: next.positionRevision, mode: next.mode,
      canInteract, canDraw, lockedBrush: canDraw && !canInteract ? next.lockedDrawingBrush : undefined,
      onMove: next.onMove, onFreeMove: next.onFreeMove, onRejectedMove: next.onRejectedMove,
      onSelect: next.onSelect, onDrawingChange: next.onDrawingChange,
    }, invalidated);
    if (invalidated) {
      this.api.cancelMove();
      this.diagnostic("cancel-move");
      // cancelMove only cancels piece input in Chessground 10.1.1. A held drawing
      // otherwise finishes through the replacement onChange handler.
      this.api.cancelDrawing();
      // Chessground moves pieces before its delayed callback; cancellation alone cannot restore them.
      if (forceReset || positionChanged || !retaining) {
        Object.assign(config, { fen: next.fen, orientation: next.orientation, turnColor: next.turn,
          check: next.check, lastMove: next.lastMove ? [...next.lastMove] : undefined });
      }
      const enabled = this.canInteract();
      Object.assign(config, eventConfig);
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
        this.api.setWithoutAnimation(config);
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
      this.restoreDrawnShapes();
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
    return this.active ? this.api?.inputSnapshot() ?? null : null;
  }
  private diagnostic(kind: BoardDiagnosticEvent["kind"], changed: readonly string[] = []): void {
    if (!this.active || !this.props) return;
    this.props.onDiagnosticEvent?.({ kind, changed: [...changed], positionIdentity: this.props.positionIdentity,
      positionRevision: this.props.positionRevision });
  }
  geometryChanged(): void { this.diagnostic("redraw"); }
  restoreDrawnShapes(): void {
    this.api?.setShapes(rendererShapes(this.drawnShapes) as DrawShape[]);
  }
  clearInput(): void { if (this.props) this.update(this.props, true); }
  previewPromotion: BoardHandle["previewPromotion"] = (square, role) => {
    this.api?.previewPromotion(square, role);
  };
  clearInputBounds(): void { this.api?.clearInputBounds(); }
  describeSquare(square: Square): string { return this.api?.describeSquare(square) ?? `${square}, empty`; }
  selectSquare(square: Square | null): void { this.api?.selectInputSquare(square); }
  destroy(): void {
    if (!this.active) return;
    this.active = false;
    this.stopWatchingMotion?.();
    this.stopWatchingMotion = undefined;
    if (this.api) {
      this.api.cancelMove();
      this.api.cancelDrawing();
    }
    this.api?.destroy();
    this.api = undefined;
    this.props = undefined;
  }
}
