import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../dist/index.js";

test("built public package exposes presentation primitives", () => {
  for (const name of ["Board", "Button", "IconButton", "PageHeader", "SectionHeader",
    "Surface", "Dialog", "StatusNotice", "Toast"]) {
    assert.ok(core[name], name);
  }
  assert.equal(core.fitBoardSize(369, 380), 368);
});

test("packed public controls honor the standalone consumer contract", {
  skip: !process.env.TEMPO_PLAYWRIGHT && "Set TEMPO_PLAYWRIGHT to run against Chrome.",
  timeout: 120_000,
}, async t => {
  const { checkPackedConsumer } = await import("./standalone.browser.mjs");
  await checkPackedConsumer(t);
});

test("board exports the seven distinct arrow colors", () => {
  assert.deepEqual(core.boardArrowColors, {
    red: "#b45f50", green: "#4f8a59", yellow: "#d0a83f",
    blue: "#4e7ca8", maia: "#8a62a5", teal: "#087f83", slate: "#606874",
  });
});

test("every board set includes all matching public piece icons", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = (await Promise.all(["board", "chessground.cburnett"].map(name =>
    readFile("board/styles/" + name + ".css", "utf8")))).join("\n");
  for (const set of ["cburnett", "merida", "geometric", "staunton", "minimal", "arcade", "deco", "bubble", "imperial", "blade"]) {
    for (const color of ["white", "black"]) {
      for (const role of ["pawn", "knight", "bishop", "rook", "queen", "king"]) {
        assert.ok(css.includes('piece.' + role + '.' + color +
          ', .tempo-chess-icon[data-set="' + set + '"][data-piece="' + color + '-' + role + '"]'));
      }
    }
  }
});
