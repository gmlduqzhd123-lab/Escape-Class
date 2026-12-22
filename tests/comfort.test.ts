import test from "node:test";
import assert from "node:assert/strict";
import { createWakeLock } from "../src/ui/wakelock";
import { closingTimeMs } from "../src/game/learning";
import { createExperience } from "../src/game/learning";
import { createProgress, PRACTICE_CONFIG } from "../src/game/model";
import { objectContent } from "../src/ui/panels";
import type { ViewContext } from "../src/ui/views";

const settle = () => new Promise((r) => setTimeout(r, 0));
function fakeLock() {
  const log: string[] = [];
  return {
    log,
    source: {
      async request() {
        log.push("request");
        return {
          released: false,
          async release() {
            log.push("release");
          },
        };
      },
    },
  };
}
test("the screen stays on only while wanted, asking once", async () => {
  const { log, source } = fakeLock();
  const lock = createWakeLock(source);
  lock.set(true);
  lock.set(true);
  await settle();
  lock.set(true);
  assert.deepEqual(log, ["request"]);
  lock.set(false);
  assert.deepEqual(log, ["request", "release"]);
});
test("a lock that arrives after pausing is let go at once", async () => {
  const { log, source } = fakeLock();
  const lock = createWakeLock(source);
  lock.set(true);
  lock.set(false);
  await settle();
  assert.deepEqual(log, ["request", "release"]);
});
test("a missing or refusing browser is harmless", async () => {
  createWakeLock(undefined).set(true);
  createWakeLock({
    request: () => Promise.reject(new Error("low battery")),
  }).set(true);
  await settle();
});
test("the closing notice leaves five minutes of each lesson", () => {
  assert.deepEqual(
    ([15, 25, 40] as const).map((minutes) => closingTimeMs({ minutes }) / 6e4),
    [8, 17, 30],
  );
});

function fixture() {
  const state = createProgress(PRACTICE_CONFIG);
  const learning = createExperience();
  learning.options.grade = "standard";
  return { state, learning, device: "main" } as ViewContext;
}
const panel = (c: ViewContext, id: string) =>
  objectContent(c.state!, id, null, [], -1, false, c);
const wrongCount = (html: string) => html.split("is-wrong").length - 1;
test("a full but wrong memo row marks just the wrong places", () => {
  const c = fixture();
  c.state!.discoveredClueIds = ["P1-C1", "P1-C2", "P1-C3", "P1-C5"];
  c.state!.puzzles.p1.order = ["P1-C1", "P1-C2"];
  assert.equal(wrongCount(panel(c, "O02")), 0);
  c.state!.puzzles.p1.order = ["P1-C1", "P1-C2", "P1-C5"];
  const html = panel(c, "O02");
  assert.equal(wrongCount(html), 1);
  assert.match(html, /2번째 메모[^"]*맞지 않아요/);
});
test("a wrong lens code marks the window to reread, also with varied digits", () => {
  for (const variation of [false, true]) {
    const c = fixture();
    c.learning!.options.variation = variation;
    c.learning!.extras.seed = 3;
    c.state!.solvedPuzzleIds = ["P1"];
    c.state!.puzzles.p2.lensUsed = "shared-lens";
    c.state!.puzzles.p2.code = "71";
    assert.equal(wrongCount(panel(c, "O04")), 0);
    c.state!.puzzles.p2.code = "712";
    assert.equal(wrongCount(panel(c, "O04")), 1);
  }
});
test("the final map marks misplaced pieces only when all five are down", () => {
  const c = fixture();
  c.state!.solvedPuzzleIds = ["P1", "P2", "P3", "P4", "P5"];
  c.state!.puzzles.final.order = ["F2", "F1", "F3", "F4"];
  assert.equal(wrongCount(panel(c, "O12")), 0);
  c.state!.puzzles.final.order.push("F5");
  assert.equal(wrongCount(panel(c, "O12")), 2);
});
