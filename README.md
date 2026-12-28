# Tempo Core Components

Reusable React presentation, with no Tempo session or backend dependency. `Board`, `fitBoardSize`, `Button`, `IconButton`, `PageHeader`, `SectionHeader`, `Surface`, `Dialog`, `StatusNotice`, and `Toast` are public exports. Use `Board` for a position with caller-supplied legal destinations and opaque identity/revision. Use Button/IconButton for actions, headers and Surface for page structure, Dialog for scoped modal choices, and StatusNotice for in-page feedback. Board styles and assets are public at `@tempo-v2/core-components/styles.css` and `@tempo-v2/core-components/assets/*`. React is a peer. Wrap consumers in `.tempo-core` for the scoped donor control and header styling. See `examples/standalone` for a packed-artifact consumer.

Pass `tooltip` to a `Button` for a short action description. `IconButton`
requires an accessible `label` and uses it as the default tooltip. Pass
`shortcut={{ key: "ArrowLeft", label: "←" }}` when the caller binds that key
in the current view. The button displays the hint and exposes the binding
through `aria-keyshortcuts`. The caller owns key handling.

Mount one `Toast` for brief confirmations. Pass `notification={null}` when idle and a fresh `{ id, message }` for each confirmation. The hold defaults to 4,000 ms. An optional `holdMs` sets the hold for that event. Keep `onDismiss` stable and clear the current notification only if its ID matches the callback. Use inline feedback for information the user may need after the toast disappears.

Build with `npm install` then `npm run build`. The Board is extracted from Tempo `packages/board-ui` at `48769570a41011d5d01b47cf5e1c6e74c7aeec40`. Its GPL license, third-party notices and piece assets remain in `board/`; this package is GPL-3.0-or-later. It bundles Chessground, subject to those notices. Controls use the semantics of Tempo's BaseButton and presentation conventions from legacy main `366cc346976570cb7ab7de518957d2cd9eee46e1`.

The build copies the pinned Chessground dependency's corresponding source and license into `dist/corresponding-sources` because the public JavaScript bundles that dependency. Board and Core sources and the build inputs are also included in the package.

Board consumers can set the CSS custom properties `--tempo-board-light` and
`--tempo-board-dark` on the Board root to customize the brown board colors.
Set `--tempo-board-texture` to a CSS image on the same root to blend a
grayscale finish across the board under pieces and overlays. It defaults to none.
Arrow outlines and coordinate rendering are owned by the Board. Use
`coordinates="inset"` for edge labels inside the board.

Board interaction ownership: the renderer alone owns Chessground state, held
input, and the generation fence for delayed input events. The controller passes
current input policy and handlers as values and uses addressed renderer commands
and detached input snapshots. The renderer never reads controller lifecycle or
private state. Replacing a position, locking, or disposing the board fences old
move and drawing callbacks; changing a callback alone updates the handler without
restarting the held position. A matching touch cancellation abandons any held
piece or drawing and cannot complete it on a later release. Document movement
and release events affect only the input session that started on that board.
On drawable boards, hold one finger anywhere and tap or drag with another
to toggle a circle or arrow. The first touch becomes a tap on release or a
piece drag on movement. Adding another finger during a committed drag cancels
it. Cross-board touches, third fingers and focus loss cancel the gesture.
Drawing defaults on even when moves are locked. Set drawingEnabled to false
to disable marks or drawingWhileLocked to false to suppress them while locked.
Uncontrolled marks belong to the current position. As with mouse input,
other mouse buttons cannot finish an existing mouse gesture. A matched release
uses its final coordinates against current board bounds and finishes even if
target event propagation stops. If a mouse release is missed, observing that
the initiating button is no longer held or a new down for that button cancels
the abandoned gesture. Right mouse down cancels a held left-button piece drag,
including outside the originating board. The canceling right press cannot start
a drawing or open a native context menu; later releases cannot submit the move.
Other held buttons remain independent.

Board accepts pieceSet values cburnett (default), merida, geometric, staunton,
minimal, arcade, deco, bubble, imperial and blade. All sets after merida are
original Tempo SVGs. For matching promotion
icons, give a sized span class tempo-chess-icon, data-set equal to the piece
set and data-piece equal to the color and role (for example white-queen).
Use background-size: contain and background-repeat: no-repeat.
