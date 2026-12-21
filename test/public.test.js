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
