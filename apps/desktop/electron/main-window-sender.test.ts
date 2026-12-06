import assert from "node:assert/strict";
import { it } from "node:test";
import { requireMainWindowTopFrame } from "./main-window-sender.js";

const top = { processId: 4, routingId: 1, parent: null };
const main = { id: 1, mainFrame: top };

it("accepts only the main window's top-level frame (U1-reload)", () => {
  assert.doesNotThrow(() => requireMainWindowTopFrame({ sender: main, senderFrame: { ...top } }, main));
  const other = { id: 2, mainFrame: top };
  assert.throws(() => requireMainWindowTopFrame({ sender: other, senderFrame: top }, main), /main window/);
  assert.throws(() => requireMainWindowTopFrame({ sender: main, senderFrame: { processId: 4, routingId: 7, parent: top } }, main), /main window/);
  assert.throws(() => requireMainWindowTopFrame({ sender: main, senderFrame: { processId: 4, routingId: 7, parent: null } }, main), /main window/);
  assert.throws(() => requireMainWindowTopFrame({ sender: main, senderFrame: null }, main), /main window/);
  assert.throws(() => requireMainWindowTopFrame({ sender: main, senderFrame: top }, undefined), /main window/);
});
