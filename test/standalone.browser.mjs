import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const contentTypes = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };

async function checkButtonHints(page, url) {
  await page.goto(url);
  const tip = page.getByRole("tooltip");
  const info = page.getByRole("button", { name: "Info", exact: true });
  const activations = page.getByLabel("Info activations");
  await info.evaluate(button => {
    button.addEventListener("pointerenter", () => { window.infoEnteredAt = performance.now(); }, { once: true });
    button.nextElementSibling.addEventListener("beforetoggle", event => {
      if (event.newState === "open") window.infoOpenedAt = performance.now();
    });
  });
  await info.hover();
  assert.equal(await tip.count(), 0);
  await tip.waitFor();
  assert.equal(await tip.innerText(), "Info");
  assert.ok(await page.evaluate(() => window.infoOpenedAt - window.infoEnteredAt >= 495));
  await tip.hover();
  await page.waitForTimeout(160);
  assert.ok(await tip.isVisible(), "the pointer can reach the tooltip");
  assert.equal(await activations.innerText(), "0");
  await page.mouse.move(0, 0);
  await tip.waitFor({ state: "hidden" });

  const open = page.getByRole("button", { name: "Open", exact: true });
  await open.focus();
  await page.keyboard.press("Tab");
  assert.ok(await info.evaluate(button => document.activeElement === button));
  assert.ok(await tip.isVisible(), "keyboard focus shows the tooltip immediately");
  await page.keyboard.press("Escape");
  await tip.waitFor({ state: "hidden" });
  assert.ok(await info.evaluate(button => document.activeElement === button));
  await page.keyboard.press("Space");
  assert.equal(await activations.innerText(), "1");

  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await tip.waitFor();
  await info.evaluate(button => {
    document.body.style.minHeight = "250vh";
    window.scrollBy(0, button.getBoundingClientRect().bottom + 32);
  });
  assert.ok(await info.evaluate(button => button.getBoundingClientRect().bottom < 0));
  await tip.waitFor({ state: "hidden" });
  assert.ok(await info.evaluate(button => document.activeElement === button));

  await open.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Choose" });
  await dialog.evaluate(node => Object.assign(node.style, { width: "80px", padding: "4px", overflow: "hidden" }));
  const close = dialog.getByRole("button", { name: "Close" });
  await close.hover();
  await tip.waitFor();
  assert.equal(await tip.innerText(), "Close this dialog Esc");
  assert.equal(await close.getAttribute("aria-keyshortcuts"), "Escape");
  assert.equal(await close.getAttribute("aria-describedby"), await tip.getAttribute("id"));
  const placement = await tip.evaluate(node => {
    const { left, right, top, height } = node.getBoundingClientRect();
    const dialogBounds = node.closest("dialog").getBoundingClientRect();
    const x = left + 8 < dialogBounds.left ? left + 8 : right - 8;
    const hit = document.elementFromPoint(x, top + height / 2);
    return { outsideDialog: x < dialogBounds.left || x > dialogBounds.right, hitTooltip: node.contains(hit) };
  });
  assert.deepEqual(placement, { outsideDialog: true, hitTooltip: true });
  await page.keyboard.press("Escape");
  await tip.waitFor({ state: "hidden" });
  assert.ok(await dialog.isVisible());
  assert.ok(await close.evaluate(button => document.activeElement === button));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await open.evaluate(button => document.activeElement === button));

  // A top-right anchor must have room for the tooltip at a narrow width.
  await page.setViewportSize({ width: 320, height: 600 });
  await info.evaluate(button => Object.assign(button.style, { position: "fixed", right: "0", top: "0" }));
  await info.hover();
  await tip.waitFor();
  assert.ok(await tip.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight &&
      bounds.top >= node.previousElementSibling.getBoundingClientRect().bottom;
  }));
}

async function checkMotionPreference(browser, url) {
  for (const listener of ["modern", "legacy", "none", "absent"]) {
    const page = await browser.newPage();
    try {
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.addInitScript(listener => {
        if (listener === "absent") {
          globalThis.matchMedia = undefined;
          return;
        }
        const query = "(prefers-reduced-motion: reduce)";
        const native = globalThis.matchMedia.bind(globalThis);
        const subscriptions = new Map();
        let reduce = true;
        const calls = [];
        const add = (name, callback) => {
          calls.push(`add:${name}`);
          subscriptions.set(name, callback);
        };
        const remove = (name, callback) => {
          const matches = subscriptions.get(name) === callback;
          calls.push(`remove:${name}:${matches}`);
          if (matches) subscriptions.delete(name);
        };
        globalThis.matchMedia = value => value !== query ? native(value) : {
          get matches() { return reduce; },
          ...(listener === "modern" && {
            addEventListener: (event, callback) => add(`modern:${event}`, callback),
            removeEventListener: (event, callback) => remove(`modern:${event}`, callback),
          }),
          ...(listener !== "none" && {
            addListener: callback => add("legacy", callback),
            removeListener: callback => remove("legacy", callback),
          }),
        };
        globalThis.motionPreference = {
          calls,
          set(matches) {
            reduce = matches;
            subscriptions.forEach(callback => callback({ matches }));
          },
        };
      }, listener);
      await page.goto(new URL("motion.html", url).href);
      assert.deepEqual(errors, [], listener);
      await page.locator("cg-board").waitFor({ state: "visible", timeout: 5000 });
      const animates = moved => page.evaluate(async moved => {
        globalThis.renderMotionBoard(moved);
        for (let frame = 0; frame < 6; frame++) {
          await new Promise(requestAnimationFrame);
          if (document.querySelector("cg-board piece.anim")) return true;
        }
        return false;
      }, moved);
      assert.equal(await animates(true), listener === "absent", `${listener} initial preference`);
      const subscription = { modern: "modern:change", legacy: "legacy" }[listener];
      if (subscription) {
        await page.evaluate(() => globalThis.motionPreference.set(false));
        assert.equal(await animates(false), true, `${listener} enables animation`);
        await page.evaluate(() => globalThis.motionPreference.set(true));
        assert.equal(await animates(true), false, `${listener} disables animation`);
      }
      const calls = await page.evaluate(() => {
        globalThis.unmountMotionBoard();
        return globalThis.motionPreference?.calls ?? [];
      });
      assert.equal(await page.locator("cg-board").count(), 0, listener);
      assert.deepEqual(calls, subscription ? [`add:${subscription}`, `remove:${subscription}:true`] : [], listener);
      assert.deepEqual(errors, [], listener);
    } finally {
      await page.close();
    }
  }
}

// Sample painted pixels outside the shaft, inside the expected arrowhead.
// SVG attributes alone passed with invisible arrowheads in WebKit.
async function checkArrowPixels(page) {
  await page.evaluate(() => globalThis.renderOutlinedBoards());
  const boards = page.locator(".tempo-board");
  for (const [index, orientation] of ["white", "black"].entries()) {
    const board = boards.nth(index);
    const layer = board.locator(".cg-shapes");
    await layer.locator("g").first().waitFor({ state: "attached" });
    const painted = await layer.screenshot();
    await layer.evaluate(svg => svg.style.visibility = "hidden");
    const bounds = await layer.boundingBox();
    const background = await page.screenshot({ clip: bounds });
    await layer.evaluate(svg => svg.style.visibility = "");
    const differences = await page.evaluate(async ({ painted, background, orientation }) => {
      async function pixels(base64) {
        const image = new Image();
        image.src = "data:image/png;base64," + base64;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width; canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      }
      const above = await pixels(painted), below = await pixels(background);
      function square(key) {
        const file = key.charCodeAt(0) - 97, rank = Number(key[1]) - 1;
        return orientation === "white" ? [file + .5, 7.5 - rank] : [7.5 - file, rank + .5];
      }
      return [["e2","e4"],["d6","f4"],["b6","b4"],["g1","f3"],["a1","c1"]].map(([orig, dest]) => {
        const [x1,y1] = square(orig), [x2,y2] = square(dest);
        const length = Math.hypot(x2-x1,y2-y1), ux = (x2-x1)/length, uy = (y2-y1)/length;
        const x = Math.floor((x2 - ux*.35 - uy*.20) * above.width/8);
        const y = Math.floor((y2 - uy*.35 + ux*.20) * above.height/8);
        const offset = 4*(y*above.width+x);
        return [orig+dest, Math.max(...[0,1,2].map(channel => Math.abs(above.data[offset+channel]-below.data[offset+channel])))];
      });
    }, { painted: painted.toString("base64"), background: background.toString("base64"), orientation });
    for (const [move, difference] of differences)
      assert.ok(difference > 15, `${orientation} ${move}: visible arrowhead outside shaft (${difference})`);
  }
  const outlines = await page.locator(".tempo-board .cg-shapes g path[filter]").evaluateAll(paths =>
    paths.map(path => {
      const reference = path.getAttribute("filter");
      const filter = path.closest("svg").querySelector("filter[id='" + reference?.slice(5, -1) + "']");
      return { reference, radius: filter?.querySelector("feMorphology")?.getAttribute("radius"),
        color: filter?.querySelector("feFlood")?.getAttribute("flood-color") };
    }));
  assert.equal(outlines.length, 10);
  assert.equal(new Set(outlines.map(outline => outline.reference)).size, 2, "each board has its own arrow filter");
  assert.ok(outlines.every(outline => outline.radius === ".02" && outline.color === "black"),
    "each mounted arrow resolves its board-local black outline");
  assert.equal(await page.locator(".tempo-board svg g circle[filter]").count(), 0);
}

export async function checkPackedConsumer(t) {
  const { chromium, devices, webkit } = await import(process.env.TEMPO_PLAYWRIGHT);
  const temporary = mkdtempSync(join(tmpdir(), "tempo-core-packed-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const consumer = join(temporary, "consumer");
  cpSync(join(packageRoot, "examples/standalone"), consumer, { recursive: true });
  const npm = (args, cwd) => execFileSync("npm", args, { cwd, encoding: "utf8" });
  const [packed] = JSON.parse(npm(["pack", "--json", "--pack-destination", temporary], packageRoot));
  const tarball = join(temporary, packed.filename);
  const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  t.diagnostic(`Installed Core ${packed.version}, SHA-256 ${sha256}`);
  npm([
    "install", "--ignore-scripts", "--no-audit", "--no-fund",
    ...(process.env.TEMPO_NPM_OFFLINE ? ["--offline"] : []),
    tarball,
  ], consumer);
  npm(["run", "build"], consumer);
  writeFileSync(join(consumer, "motion.jsx"), `
    import React from "react";
    import { flushSync } from "react-dom";
    import { createRoot } from "react-dom/client";
    import { Board } from "@tempo-v2/core-components";
    const root = createRoot(document.getElementById("root"));
    globalThis.renderMotionBoard = moved => flushSync(() => root.render(<Board
      ariaLabel="Motion board" maxSize={320} mode="free" orientation="white" turn="white"
      positionIdentity="motion" positionRevision={Number(moved)}
      fen={moved ? "4k3/8/8/8/4P3/8/8/4K3 w - - 0 1" : "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"}
    />));
    globalThis.renderInsetBoard = orientation => flushSync(() => root.render(<Board
      ariaLabel="Inset board" maxSize={320} mode="free" orientation={orientation} turn="white"
      coordinates="inset" positionIdentity="inset" positionRevision={0}
      fen="4k3/8/8/8/8/8/8/4K3 w - - 0 1" />));
    globalThis.renderOutlinedBoards = () => flushSync(() => root.render(<>
      {["white", "black"].map(orientation => <Board key={orientation}
        ariaLabel={orientation + " arrows"} maxSize={240} mode="free" orientation={orientation} turn="white"
        positionIdentity={orientation} positionRevision={0}
        fen="4k3/8/8/8/8/8/8/4K3 w - - 0 1"
        shapes={[{ orig: "e2", dest: "e4", brush: "green" }, { orig: "d6", dest: "f4", brush: "green" },
          { orig: "b6", dest: "b4", brush: "green" }, { orig: "g1", dest: "f3", brush: "green" },
          { orig: "a1", dest: "c1", brush: "green" }, { orig: "d4", brush: "red" }]} />)}
    </>));
    globalThis.renderPaletteBoard = (orientation, dark) => {
      document.documentElement.style.colorScheme = dark ? "dark" : "light";
      document.documentElement.style.setProperty("--tempo-board-light", dark ? "#c0a58a" : "#f0d9b5");
      document.documentElement.style.setProperty("--tempo-board-dark", dark ? "#916b53" : "#b58863");
      flushSync(() => root.render(<Board ariaLabel="Palette board" maxSize={320}
        mode="free" orientation={orientation} turn="white"
        positionIdentity="palette" positionRevision={0}
        fen="4k3/8/8/8/8/8/8/4K3 w - - 0 1"
        shapes={["red", "green", "yellow", "blue", "maia", "teal", "slate"].map((brush, index) =>
          ({ orig: "abcdefg"[index] + "2", dest: "abcdefg"[index] + "5", brush,
            modifiers: { lineWidth: 20 - index * 2 } }))} />));
    };
    globalThis.renderChordBoards = (orientation = "white") => {
      globalThis.chordEvents = [];
      flushSync(() => root.render(<>
        <Board ariaLabel="Drag board" maxSize={240} mode="legal" orientation="white" turn="white"
          positionIdentity="drag" positionRevision={0} fen="4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"
          destinations={new Map([["e2", ["e4"]]])} onMove={move => chordEvents.push(move)}
          onDrawingChange={event => chordEvents.push(event)} />
        <Board ariaLabel="Drawing board" maxSize={240} mode="legal" orientation={orientation} turn="white"
          positionIdentity="draw" positionRevision={0} fen="4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"
          readOnly drawingEnabled drawingWhileLocked lockedDrawingBrush="blue" drawnShapes={[]}
          onDrawingChange={event => chordEvents.push(event)} />
      </>));
    };
    globalThis.renderSelectionBoard = (mode, drawingEnabled) => {
      globalThis.selections = [];
      globalThis.marks = [];
      flushSync(() => root.render(<Board ariaLabel="Selection board" maxSize={240} mode={mode}
        orientation="white" turn="white" positionIdentity={mode} positionRevision={0}
        fen="4k3/8/8/8/8/8/8/4K3 w - - 0 1" drawingEnabled={drawingEnabled}
        onSelect={event => selections.push(event.square)}
        onDrawingChange={event => marks.push(event.shapes.map(s => s.orig))} />));
    };
    globalThis.unmountMotionBoard = () => root.unmount();
    globalThis.renderMotionBoard(false);
  `);
  npm(["exec", "--", "esbuild", "motion.jsx", "--bundle", "--format=esm", "--outfile=public/motion.js"], consumer);

  const publicDirectory = join(consumer, "public");
  const files = new Map(readdirSync(publicDirectory).map(file => [
    file, readFileSync(join(publicDirectory, file)),
  ]));
  files.set("motion.html", Buffer.from(`<!doctype html><link rel="stylesheet" href="/main.css">
    <div id="root"></div><script type="module" src="/motion.js"></script>`));
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    const file = pathname === "/" ? "index.html" : pathname.slice(1);
    const bytes = files.get(file);
    if (!bytes) return response.writeHead(404).end();
    response.writeHead(200, { "content-type": contentTypes[extname(file)] ?? "application/octet-stream" });
    response.end(bytes);
  });
  t.after(() => server.close());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const safari = await webkit.launch();
  t.after(() => safari.close());
  const safariHints = await safari.newPage();
  safariHints.on("pageerror", error => pageErrors.push(error.message));
  await safariHints.goto(new URL("motion.html", url).href);
  await checkArrowPixels(safariHints);
  for (const engine of [browser, safari]) {
    const mobile = await engine.newPage({ ...devices["iPhone 15"] });
    await mobile.goto(new URL("motion.html", url).href);
    await mobile.evaluate(() => renderChordBoards("white"));
    const surface = mobile.locator("cg-board").first();
    await surface.evaluate(board => {
      const root = board.closest(".tempo-board");
      root.style.setProperty("--tempo-board-texture", "linear-gradient(black, white)");
    });
    const background = await surface.evaluate(board => getComputedStyle(board).backgroundImage);
    assert.match(background, /^linear-gradient.*conic-gradient/, "texture above squares");
    assert.match(await mobile.locator("cg-board").nth(1).evaluate(board =>
      getComputedStyle(board).backgroundImage), /^none, conic-gradient/, "adjacent board stays plain");
    for (const orientation of ["white", "black"]) {
      const changes = await mobile.evaluate(async orientation => {
        renderChordBoards(orientation);
        const [, board] = document.querySelectorAll("cg-board");
        const { x, y, width } = board.getBoundingClientRect();
        const point = (identifier, file, rank) => ({
          identifier, clientX: x + file * width / 8, clientY: y + rank * width / 8,
        });
        const hold = point(0, .5, .5), pen = point(1, 4.5, 6.5);
        const end = point(1, 4.5, 4.5), third = point(2, 1.5, 3.5);
        function fire(type, changed, ...touches) {
          const event = new Event("touch" + type, { bubbles: true, cancelable: true });
          Object.assign(event, { touches, changedTouches: [changed], targetTouches: touches });
          board.dispatchEvent(event);
        }
        const start = () => fire("start", hold, hold);
        const down = () => fire("start", pen, pen, hold);
        start(); fire("end", hold);
        start(); down(); fire("end", hold, pen); fire("end", pen);
        start(); down(); fire("cancel", pen, hold); fire("end", hold);
        start(); down(); fire("start", third, hold, pen, third);
        fire("end", third, hold, pen); fire("end", pen, hold); fire("end", hold);
        start(); down(); fire("move", end, hold, end);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (!board.closest(".tempo-board").querySelector(".cg-shapes g path[filter]")) throw Error("Missing preview");
        fire("end", end, hold);
        down(); fire("end", pen, hold);
        down(); fire("end", pen, hold);
        down(); fire("end", end, hold);
        fire("end", hold);
        return chordEvents.map(event => event.shapes.map(s => [s.orig, s.dest ?? null]));
      }, orientation);
      const arrow = orientation === "white" ? ["e2", "e4"] : ["d7", "d5"];
      assert.deepEqual(changes, [[arrow], [arrow, [arrow[0], null]], [arrow], []]);
    }
    // Trusted touch input exercises Chessground selection. Holding a legal
    // destination must not play it, even if the original piece was tapped.
    if (engine === browser) {
      await mobile.evaluate(() => renderChordBoards());
      const session = await mobile.context().newCDPSession(mobile);
      const surface = mobile.locator("cg-board").first();
      const { x, y, width } = await surface.boundingBox();
      const point = (id, file, rank) => ({ id, x: x + file * width / 8, y: y + rank * width / 8 });
      const send = (type, ...touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
      const piece = point(1, 4.5, 6.5), dest = point(1, 4.5, 4.5);
      const pen = point(2, .5, 7.5), end = point(2, .5, 5.5);
      await send("touchStart", piece);
      await send("touchEnd");
      await send("touchStart", dest);
      await send("touchStart", dest, pen);
      await send("touchMove", dest, end);
      await send("touchEnd", end);
      await send("touchEnd");

      assert.deepEqual(await mobile.evaluate(() => chordEvents.map(e => e.shapes?.map(s => [s.orig, s.dest]))),
        [[["a1", "a3"]]]);
      await send("touchStart", dest);
      await send("touchEnd");
      await mobile.waitForFunction(() => chordEvents.some(e => e.from === "e2" && e.to === "e4"));
      // A square far from every piece normally relies on a compatibility
      // mouse event. The two-finger handler suppresses that browser fallback.
      for (const mode of ["select", "free"]) for (const drawingEnabled of [false, undefined]) {
        await mobile.evaluate(args => renderSelectionBoard(...args), [mode, drawingEnabled]);
        const box = await surface.boundingBox();
        const empty = { id: 1, x: box.x + box.width * 1.5 / 8, y: box.y + box.height * 3.5 / 8 };
        await send("touchStart", empty);
        await send("touchEnd");
        await mobile.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.deepEqual(await mobile.evaluate(() => selections), ["b5"], mode + " single empty-square tap");
        if (drawingEnabled === false) continue;
        const mark = { ...empty, id: 2, x: empty.x + box.width / 2 };
        await send("touchStart", empty);
        await send("touchStart", empty, mark);
        await send("touchEnd", mark);
        await send("touchEnd");
        await mobile.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.deepEqual(await mobile.evaluate(() => [selections, marks]), [["b5"], [["f5"]]]);
      }
    }
    await mobile.close();
  }
  await checkMotionPreference(browser, url);
  // Inset ranks must align to the squares for both orientations. This checks
  // the computed cascade, including the packaged Chessground stylesheet.
  await page.goto(new URL("motion.html", url).href);
  for (const orientation of ["white", "black"]) {
    await page.evaluate(orientation => globalThis.renderInsetBoard(orientation), orientation);
    const ranks = page.locator(".tempo-coordinates-inset coords.ranks coord");
    assert.equal(await ranks.count(), 8);
    assert.deepEqual(await ranks.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).transform)),
      Array(8).fill("none"), `inset rank transforms (${orientation})`);
  }
  await checkArrowPixels(page);
  for (const dark of [false, true]) {
    for (const orientation of ["white", "black"]) {
      await page.evaluate(([orientation, dark]) => globalThis.renderPaletteBoard(orientation, dark), [orientation, dark]);
      const paths = page.locator(".cg-shapes g path[filter]");
      await paths.first().waitFor();
      assert.deepEqual(await paths.evaluateAll(nodes => nodes.map(node => node.getAttribute("fill"))),
        ["#b45f50", "#4f8a59", "#d0a83f", "#4e7ca8", "#8a62a5", "#087f83", "#606874"]);
      assert.equal(await paths.count(), 7);
      await page.locator("cg-board").screenshot();
    }
  }
  await page.evaluate(() => globalThis.renderChordBoards());
  const chordBoards = page.locator("cg-board");
  const chordPosition = async (index, rank) => {
    const { x, y, width, height } = await chordBoards.nth(index).boundingBox();
    return [x + 4.5 * width / 8, y + (8.5 - rank) * height / 8];
  };
  await page.mouse.move(...await chordPosition(0, 2));
  await page.mouse.down();
  await page.mouse.move(...await chordPosition(0, 4));
  await page.mouse.move(...await chordPosition(1, 2));
  await page.mouse.down({ button: "right" });
  await page.mouse.move(...await chordPosition(1, 4));
  await page.mouse.up({ button: "right" });
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => globalThis.chordEvents), [], "cross-board right down cancels without drawing");
  // An embedding page may prevent the browser default to preserve focus.
  // That unrelated prevention must not disable normal board annotations.
  await page.evaluate(() => document.getElementById("root").addEventListener("mousedown", event => {
    if (event.button === 2) event.preventDefault();
  }, true));
  await page.mouse.move(1, 1);
  await page.mouse.down();
  await page.mouse.move(...await chordPosition(1, 2));
  await page.mouse.down({ button: "right" });
  await page.mouse.move(...await chordPosition(1, 4));
  await page.mouse.up({ button: "right" });
  await page.mouse.up();
  await page.waitForFunction(() => globalThis.chordEvents.length === 1);
  assert.equal(await page.evaluate(() => globalThis.chordEvents[0].shapes[0].dest), "e4");

  await page.goto(url);

  const board = page.locator("cg-board");
  await board.waitFor({ state: "visible" });
  const button = name => page.getByRole("button", { name, exact: true });
  const updateDuringInput = name => button(name).evaluate(element => element.click());
  const events = async () => JSON.parse(await page.locator("output").textContent());
  const position = async square => {
    const { x, y, width, height } = await board.boundingBox();
    return [
      x + (square.charCodeAt(0) - "a".charCodeAt(0) + 0.5) * width / 8,
      y + (8.5 - Number(square[1])) * height / 8,
    ];
  };
  const hold = async square => {
    const [x, y] = await position(square);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 10, y - 10);
  };
  const release = async square => {
    await page.mouse.move(...await position(square), { steps: 4 });
    await page.mouse.up();
  };
  const drag = async (from, to) => {
    await hold(from);
    await release(to);
  };
  const expectCount = count => page.waitForFunction(expected =>
    JSON.parse(document.querySelector("output").textContent).length === expected, count,
  );
  async function expectPiece(role, square) {
    const [x, y] = await position(square);
    await page.waitForFunction(({ role, x, y }) =>
      [...document.querySelectorAll(`cg-board piece.white.${role}`)].some(piece => {
        const rectangle = piece.getBoundingClientRect();
        return Math.abs(rectangle.x + rectangle.width / 2 - x) < 6 &&
          Math.abs(rectangle.y + rectangle.height / 2 - y) < 6;
      }), { role, x, y },
    );
  }

  const handle = page.locator(".tempo-board-resize-handle");
  const expectSize = width => page.waitForFunction(width => {
    const bounds = document.querySelector("cg-board")?.getBoundingClientRect();
    return bounds?.width === width && bounds.height === width;
  }, width);
  const startResize = async () => {
    const { x, y, width, height } = await handle.boundingBox();
    const point = [x + width / 2, y + height / 2];
    await page.mouse.move(...point);
    await page.mouse.down();
    return point;
  };
  const resize = async delta => {
    const [x, y] = await startResize();
    await page.mouse.move(x + delta, y + delta / 2, { steps: 4 });
    await page.mouse.up();
  };
  await expectSize(320);
  await handle.click();
  await expectSize(320);
  await resize(-300);
  await expectSize(240);
  const [cornerX, cornerY] = await position("h1");
  assert(await board.evaluate((element, [x, y]) => element.contains(document.elementFromPoint(x, y)), [cornerX, cornerY]));
  await resize(40);
  await expectSize(280);
  await resize(400);
  await expectSize(320);
  await resize(-45);
  await expectSize(272);

  await handle.evaluate(element => {
    element.addEventListener("pointerdown", event => {
      element.dataset.pointerId = event.pointerId;
    }, { once: true });
  });
  const [x, y] = await startResize();
  await handle.evaluate(element => {
    element.dispatchEvent(new PointerEvent("pointercancel", {
      bubbles: true, pointerId: Number(element.dataset.pointerId),
    }));
  });
  await page.mouse.move(x - 70, y - 35);
  await page.mouse.up();
  await expectSize(272);
  assert.deepEqual(await events(), []);
  assert.equal(await page.locator("output").getAttribute("data-surface-pointer-arguments"), null);

  const [toggleX, toggleY] = await startResize();
  await updateDuringInput("Toggle board resizing");
  await handle.waitFor({ state: "hidden" });
  await expectSize(320);
  await page.mouse.move(toggleX - 60, toggleY - 30);
  await page.mouse.up();
  await button("Toggle board resizing").click();
  await handle.waitFor();
  await expectSize(272);

  // Use trusted mouse input, including a right down outside the board.
  await page.evaluate(() => {
    globalThis.cancelContextMenus = [];
    document.addEventListener("contextmenu", event => globalThis.cancelContextMenus.push(event.defaultPrevented));
  });
  for (const outside of [false, true]) for (const first of ["left", "right"]) {
    await hold("e2");
    await page.mouse.move(...await position("e4"));
    if (outside) {
      const { x, y } = await board.boundingBox();
      await page.mouse.move(x + 10, y - 10);
    }
    const priorMenus = await page.evaluate(() => globalThis.cancelContextMenus.length);
    await page.mouse.down({ button: "right" });
    // Some platforms suppress contextmenu at mousedown itself. In that case
    // verify the explicit listener with a browser-dispatched context event.
    await page.evaluate(prior => {
      if (globalThis.cancelContextMenus.length === prior) {
        document.body.dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }));
      }
    }, priorMenus);
    assert.ok(await page.evaluate(prior => globalThis.cancelContextMenus.length > prior, priorMenus));
    await expectPiece("pawn", "e2");
    await page.mouse.move(...await position("e4"));
    await page.mouse.up({ button: first });
    await page.mouse.up({ button: first === "left" ? "right" : "left" });
    await expectPiece("pawn", "e2");
    assert.deepEqual(await events(), []);
  }
  assert.ok((await page.evaluate(() => globalThis.cancelContextMenus)).every(Boolean), "canceling right clicks suppress native menus");

  await hold("e2");
  assert.equal(await page.locator("output").getAttribute("data-surface-pointer-arguments"), "0");
  await updateDuringInput("Use equivalent destinations");
  await release("e4");
  await expectCount(1);
  await expectPiece("pawn", "e4");
  await button("Restore supplied position").click();
  await expectPiece("pawn", "e2");

  await hold("e2");
  await updateDuringInput("Change position identity");
  await release("e4");
  await expectPiece("pawn", "e2");
  await hold("e2");
  await updateDuringInput("Advance position revision");
  await release("e4");
  await expectPiece("pawn", "e2");

  for (const label of ["Lock board", "Read only"]) {
    await button(label).click();
    await drag("e2", "e4");
    await button("Select e2 and e4").click();
    await expectPiece("pawn", "e2");
    await button(label).click();
  }
  await button("Select e2 and e4").click();
  await expectCount(2);

  await button("Load promotion position").click();
  await expectPiece("pawn", "a7");
  await drag("a7", "a8");
  await expectCount(3);
  await expectPiece("pawn", "a8");
  await button("Preview knight promotion").click();
  await expectPiece("knight", "a8");
  assert.deepEqual(await events(), [
    { from: "e2", to: "e4", positionIdentity: "start", positionRevision: 0 },
    { from: "e2", to: "e4", positionIdentity: "new-position", positionRevision: 1 },
    { from: "a7", to: "a8", positionIdentity: "promotion", positionRevision: 0 },
  ]);

  const retained = await browser.newPage();
  await retained.addInitScript(() => {
    window.startupFrames = [];
    const observe = () => {
      const board = document.querySelector("cg-board");
      if (board && window.startupFrames.length < 16) {
        window.startupFrames.push({
          pieces: board.querySelectorAll("piece").length,
          animated: board.querySelectorAll("piece.anim").length,
        });
      }
      requestAnimationFrame(observe);
    };
    requestAnimationFrame(observe);
  });
  await retained.goto(url + "?retained");
  await retained.waitForFunction(() => (window.startupFrames?.length ?? 0) >= 8);
  assert.ok((await retained.evaluate(() => window.startupFrames)).every(frame =>
    frame.pieces === 3 && frame.animated === 0), "A retained board must start settled");

  const retainedBoard = retained.getByRole("group", { name: "Practice board" });
  await retained.keyboard.press("Tab");
  assert.ok(await retainedBoard.evaluate(element => element === document.activeElement));
  for (let i = 0; i < 7; i++) await retained.keyboard.press("ArrowRight");
  for (let i = 0; i < 6; i++) await retained.keyboard.press("ArrowUp");
  assert.equal(await retainedBoard.getByRole("status").textContent(), "a2, black pawn");
  await retainedBoard.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await retained.keyboard.press("ArrowUp");
  await retained.keyboard.press("Space");
  assert.equal(await retained.locator("output").textContent(), "[]");
  await retained.keyboard.press("ArrowDown");
  await retained.keyboard.press("Enter");
  await retained.keyboard.press("Escape");
  await retained.keyboard.press("ArrowUp");
  await retained.keyboard.press("Space");
  assert.equal(await retained.locator("output").textContent(), "[]");
  await retained.keyboard.press("ArrowDown");
  await retained.keyboard.press("Enter");
  await retained.keyboard.press("ArrowUp");
  await retained.keyboard.press("Space");
  await retained.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).length === 1);
  assert.deepEqual(JSON.parse(await retained.locator("output").textContent()),
    [{ from: "a2", to: "a1", positionIdentity: "start", positionRevision: 0 }]);
  await retained.close();

  const asset = page.getByRole("button", { name: "Info" }).locator("img");
  assert.ok(await asset.evaluate(image => image.complete && image.naturalWidth > 0));
  await button("Open").click();
  const dialog = page.getByRole("dialog", { name: "Choose" });
  await dialog.waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await button("Open").evaluate(element => document.activeElement === element));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const trigger = button("Show confirmation");
  const toast = page.locator(".ui-toast");
  const message = toast.getByText("Saved.", { exact: true });
  await toast.waitFor({ state: "attached" });
  assert.equal(await toast.getAttribute("role"), "status");
  assert.equal(await toast.getAttribute("aria-atomic"), "true");
  await trigger.click();
  await message.waitFor();
  assert.ok(await trigger.evaluate(element => document.activeElement === element));
  assert.equal(await message.evaluate(element => getComputedStyle(element).transitionDuration), "0.2s");

  const firstMessage = await message.elementHandle();
  const triggerElement = await trigger.elementHandle();
  await toast.evaluate((element, trigger) => {
    const events = [];
    window.toastEvents = events;
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === "attributes") {
          events.push({ kind: "fade", time: performance.now() });
          if (events.length === 1) trigger.click();
        } else if (record.addedNodes.length) {
          events.push({
            kind: "replace",
            time: performance.now(),
            opacity: getComputedStyle(record.addedNodes[0]).opacity,
          });
        } else {
          events.push({ kind: "dismiss", time: performance.now() });
        }
      }
    }).observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-fading"] });
  }, triggerElement);
  await page.waitForFunction(element => !element.isConnected, firstMessage);
  await message.waitFor({ state: "detached" });
  const toastEvents = await page.evaluate(() => window.toastEvents);
  assert.deepEqual(toastEvents.map(event => event.kind), ["fade", "dismiss", "replace", "fade", "dismiss"]);
  assert.equal(toastEvents[2].opacity, "1");
  assert.ok(toastEvents[3].time - toastEvents[2].time >= 3900);
  assert.ok(toastEvents[4].time - toastEvents[3].time >= 175);
  assert.equal(await toast.count(), 1);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await trigger.click();
  await message.waitFor();
  assert.equal(await message.evaluate(element => getComputedStyle(element).transitionDuration), "0s");
  await message.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.toastEvents.slice(-2).map(event => event.kind)),
    ["replace", "dismiss"]);
  await button("Show opening confirmation").click();
  await toast.getByText("Opening complete.", { exact: true }).waitFor({ state: "attached" });
  await toast.getByText("Opening complete.", { exact: true }).waitFor({ state: "detached" });
  const openingEvents = await page.evaluate(() => window.toastEvents.slice(-2));
  assert.deepEqual(openingEvents.map(event => event.kind), ["replace", "dismiss"]);
  assert.ok(openingEvents[1].time - openingEvents[0].time >= 4900);
  assert.deepEqual(pageErrors, []);

  const chromeHints = await browser.newPage();
  chromeHints.on("pageerror", error => pageErrors.push(error.message));
  await checkButtonHints(chromeHints, url);
  await checkButtonHints(safariHints, url);
  const phone = await safari.newPage({ ...devices["iPhone 15"], viewport: { width: 375, height: 600 } });
  phone.on("pageerror", error => pageErrors.push(error.message));
  await phone.goto(url);
  const info = phone.getByRole("button", { name: "Info", exact: true });
  const hitTarget = await info.boundingBox();
  assert.ok(hitTarget?.width >= 44 && hitTarget?.height >= 44);
  await info.tap();
  assert.equal(await phone.getByLabel("Info activations").innerText(), "1");
  await phone.waitForTimeout(550);
  assert.equal(await phone.getByRole("tooltip").count(), 0);
  assert.deepEqual(pageErrors, []);
}
