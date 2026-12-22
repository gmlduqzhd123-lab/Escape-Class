import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
const base = process.env.APP_URL || "http://127.0.0.1:4173/classroom-escape/";
// APP_URL=file:///…/index.html checks the copy opened by double-click.
const fileMode = base.startsWith("file:");
const evidence = resolve(process.env.EVIDENCE_DIR || "work/browser-current");
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({
  executablePath:
    process.env.EDGE_PATH ||
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  headless: true,
});
const report = {
  base,
  engine: "Installed Microsoft Edge, Playwright headless",
  startedAt: new Date().toISOString(),
  checks: [],
  consoleErrors: [],
  requests: [],
  screenshots: [],
};
const pass = (name, details = "") => {
  report.checks.push({ name, status: "PASS", details });
  console.log("PASS " + name);
};
let currentPage;
function track(page) {
  currentPage = page;
  page.on("pageerror", (e) => report.consoleErrors.push(e.message));
  page.on("request", (r) =>
    report.requests.push({ url: r.url(), method: r.method() }),
  );
}
async function shot(page, name) {
  const path = resolve(evidence, name + ".png");
  await page.screenshot({ path, fullPage: true });
  report.screenshots.push(path);
}
const saved = (page) =>
  page.evaluate(() => {
    const key = Object.keys(localStorage).find(
      (k) => k.startsWith("classroom-escape:") && k.endsWith(":progress:v1"),
    );
    return key ? JSON.parse(localStorage.getItem(key)) : null;
  });
async function layout(page, name, targets = true) {
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
    name + " horizontal overflow",
  );
  if (targets)
    // A re-render can swap buttons mid-measure (detached ones read 0x0), so re-measure until settled.
    await expect(async () => {
      const small = await page
        .locator(
          "button:visible, main > a:visible, .back-link:visible, .site-footer a:visible, main select:visible",
        )
        .evaluateAll((els) =>
          els
            .map((el) => ({
              label: el.textContent.trim().slice(0, 45),
              width: el.getBoundingClientRect().width,
              height: el.getBoundingClientRect().height,
            }))
            .filter((r) => r.width < 43.9 || r.height < 43.9),
        );
      assert.deepEqual(small, [], name + " target size");
    }).toPass({ timeout: 5000 });
  if (await page.locator(".escape-play").count()) {
    // Investigation views scroll as one page since 1.6, so only the explore view pins its tools.
    const pinned = !(await page.locator(".escape-play.device-fill").count());
    assert.doesNotMatch(
      await page.locator(".escape-play").innerText(),
      /\b(?:O\d{2}|P[1-5](?:-C[1-5])?|F[1-5]|R[0-2])\b/,
      name + " internal IDs",
    );
    // The 3D explore view keeps tools in the bottom dock; device views keep the pocket tray.
    if (pinned) {
      const tray = await page
        .locator(".pocket-tray, .explore-dock")
        .first()
        .boundingBox();
      assert.ok(
        tray.y >= 0 && tray.y + tray.height <= page.viewportSize().height,
        name + " inventory visible",
      );
    }
  }
}
// Standard accessibility audit (axe-core, WCAG 2 A/AA rules) on the screen shown now.
const axeSource = await readFile(
  resolve("node_modules/axe-core/axe.min.js"),
  "utf8",
);
const axeFindings = [];
async function axeCheck(page, name) {
  if (!(await page.evaluate(() => "axe" in window)))
    // The app's CSP rightly blocks injected <script>; evaluate runs through CDP instead.
    await page.evaluate(axeSource);
  const found = await page.evaluate(async () => {
    const result = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] },
    });
    return result.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => ({
        id: v.id,
        impact: v.impact,
        help: v.help,
        nodes: v.nodes.slice(0, 3).map((n) => n.target.join(" ")),
      }));
  });
  for (const v of found) axeFindings.push({ screen: name, ...v });
  if (process.env.AXE_REPORT) return;
  assert.deepEqual(found, [], name + " accessibility");
}
// The result screen folds the class-board card and result file under one summary.
async function openSend(page) {
  const send = page.locator('details[data-disclosure="result-send"]');
  if (!(await send.evaluate((d) => d.open)))
    await send.locator("summary").click();
}
function driver(page, keyboard) {
  const room = () => page.locator("#classroom-scene, .adventure-room").first();
  const act = async (action, value, scope = page) => {
    const el = scope
      .locator(
        `button[data-action="${action}"]${value === undefined ? "" : `[data-value="${value}"]`}`,
      )
      // Layouts can keep a hidden duplicate (e.g. the HUD pause in landscape), so act on what is shown.
      .filter({ visible: true })
      .first();
    await expect(el).toBeEnabled();
    if (keyboard) {
      await el.focus();
      await page.keyboard.press("Enter");
    } else await el.click();
  };
  const inspect = async (id) => {
    if (await page.locator('[data-action="close-panel"]').count())
      await act("close-panel");
    await room().waitFor();
    // The 3D explore dock moved the object list into the game menu.
    if (
      !(await page
        .locator('button[data-action="modal"][data-value="objects"]')
        .count())
    )
      await act("modal", "game-menu");
    await act("modal", "objects");
    await act("inspect", id, page.getByRole("dialog"));
    // In 3D the same accessible object list walks to the target before opening it.
    await page.locator(`.zoom-device[data-device="${id}:main"]`).waitFor();
  };
  const reward = async (next = true) => {
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByRole("dialog")).toContainText(/見|조각|지도/);
    await act(next ? "follow-clue" : "reward-room");
    if (next) await page.locator("#panel-title").waitFor();
    else await room().waitFor();
  };
  // Starting a game enters fullscreen and mounts the 3D room asynchronously;
  // taps during that transition can land on a moving layout. Wait until the
  // room and the immersion state have settled before the next step.
  const settled = async () => {
    await room().waitFor();
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const scene = document.getElementById("classroom-scene");
            const ready =
              !scene || !!scene.querySelector(".classroom-3d-canvas");
            return ready && !document.querySelector(".scene-loading");
          }),
        { timeout: 15000 },
      )
      .toBe(true);
    const size = () => page.evaluate(() => `${innerWidth}x${innerHeight}`);
    let last = "";
    await expect
      .poll(async () => {
        const now = await size();
        const same = now === last;
        last = now;
        return same;
      })
      .toBe(true);
  };
  return { act, inspect, reward, room, settled };
}
const path = [10, 5, 0, 1, 2, 7, 12, 17, 22, 23, 24, 19, 14];
// New games default to the guided difficulty since 1.6; this scenario covers official rules.
// Setup screens can re-render right after opening (e.g. a storage warning), so each step retries until it lands.
async function officialRules(page, d) {
  const official = page.locator(
    'button[data-action="lesson"][data-value="official"]',
  );
  await expect(async () => {
    const disclosure = page.locator(
      'details[data-disclosure="lesson-settings"]',
    );
    if (await disclosure.count())
      await disclosure.evaluate((el) => {
        el.open = true;
      });
    await expect(official).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30000 });
  await d.act("lesson", "official");
}
async function toStory(page, d, heading = "우정 열쇠가 사라졌어요!") {
  const intro = page.getByRole("heading", { name: heading });
  await expect(async () => {
    if (!(await intro.isVisible())) await d.act("setup-next");
    await expect(intro).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30000 });
}
async function start(page, d, school) {
  await page.goto(base);
  await page
    .getByRole("heading", { name: "사라진 우정 열쇠", exact: true })
    .waitFor();
  await d.act("new");
  if (school) await d.act("choose-school", school);
  // Grade and lesson length are answerable without opening anything.
  await expect(
    page
      .locator('button[data-action="lesson"][data-value="grade:standard"]')
      .first(),
  ).toBeVisible();
  await expect(
    page
      .locator('button[data-action="lesson"][data-value="minutes:25"]')
      .first(),
  ).toBeVisible();
  await officialRules(page, d);
  await toStory(page, d);
  const before = await saved(page).catch(() => null);
  await page.waitForTimeout(350);
  if (before) assert.equal((await saved(page)).elapsedMs, before.elapsedMs);
  await d.act("start");
  await d.settled();
}
async function play(
  page,
  { keyboard = false, bonusAll = false, prefix = "mobile" } = {},
) {
  const d = driver(page, keyboard),
    { act, inspect, reward } = d;
  await layout(page, prefix + " room");
  await axeCheck(page, prefix + " room");
  assert.equal(await page.locator(".object-list").count(), 0);
  await shot(page, prefix + "-01-room");
  await inspect("O04");
  await expect(page.locator(".physical-lock")).toBeVisible();
  await inspect("O11");
  assert.equal((await saved(page)).finalKeyObtained, false);
  pass(prefix + " prerequisites and key hidden before assembled map");
  await inspect("O03");
  await inspect("O02");
  await layout(page, prefix + " memo");
  await axeCheck(page, prefix + " memo");
  await act("modal", "hint");
  await expect(page.getByRole("dialog")).toContainText("반쪽 메모 힌트");
  await axeCheck(page, prefix + " hint dialog");
  // A modal makes the page outside it inert, so the live region must sit inside it.
  await expect(page.locator("dialog[open] #announcer")).toHaveCount(1);
  await act("next-hint", "P1");
  await act("close-modal");
  // Wrong order can be taken out and placed again, without a submit button.
  assert.equal(await page.locator(".flip-card").count(), 0);
  await act("memo-pick", "P1-C2");
  await act("memo-remove", "0");
  for (const id of ["P1-C1", "P1-C3", "P1-C5"]) await act("memo-pick", id);
  assert.deepEqual((await saved(page)).solvedPuzzleIds, ["P1"]);
  await shot(page, prefix + "-02-reward");
  // The piece celebrates even with "움직임 줄이기" on (the default), as a gentle
  // glow; a system reduced-motion preference turns it off entirely.
  const { animationName, systemReduce } = await page
    .locator(".reward-piece")
    .evaluate((el) => ({
      animationName: getComputedStyle(el).animationName,
      systemReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
    }));
  assert.match(animationName, systemReduce ? /^none$/ : /warm-glow/);
  await reward(false);
  assert.deepEqual((await saved(page)).solvedPuzzleIds, ["P1"]);
  await inspect("O04");
  await expect(page.locator(".physical-lock")).toHaveCount(0);
  await inspect("O02");
  await act("device", "bonus");
  assert.equal(await page.locator(".memo-board").count(), 0);
  await act("modal", "hint");
  await expect(page.getByRole("dialog")).toContainText("초대장 힌트");
  await act("next-hint", "B3");
  await act("close-modal");
  for (const n of ["3", "1", "2"]) await act("invite-add", n);
  assert.equal((await saved(page)).foundBonusIds.includes("B3"), false);
  for (let i = 2; i >= 0; i--) await act("invite-remove", String(i));
  for (const n of ["1", "2", "3"]) await act("invite-add", n);
  assert.equal((await saved(page)).foundBonusIds.includes("B3"), true);
  pass(
    prefix +
      " physical memo auto-complete, reward, unlocked cipher and separate bonus hints",
  );
  await inspect("O10");
  await act("bonus", "B1:별");
  await act("bonus", "B1:하트");
  await inspect("O06");
  await act("take", "shared-lens");
  if (bonusAll) {
    await act("device", "bonus");
    await act("bonus", "B2:함께 쓰기");
  }
  await expect(page.locator(".pocket-item.equipped")).toBeVisible();
  await inspect("O01");
  assert.equal((await saved(page)).inventory.includes("shared-lens"), true);
  await expect(page.locator(".pocket-item.equipped")).toBeVisible();
  await inspect("O04");
  assert.equal((await saved(page)).puzzles.p2.lensUsed, "shared-lens");
  assert.equal(
    await page.locator('[data-action="code"][data-value="7"]').isDisabled(),
    true,
  );
  for (let i = 0; i < 3; i++) await act("lens-rotate");
  // The code shows which lens window the next digit belongs to.
  await expect(page.locator(".code-slot.is-next")).toContainText("창 1");
  await act("code", "1");
  await expect(page.locator(".code-slot.is-next")).toContainText("창 2");
  for (const n of ["1", "1"]) await act("code", n);
  // The wrong-code message must survive the re-render that follows it.
  await expect(page.locator("#announcer")).not.toBeEmpty();
  assert.equal((await saved(page)).solvedPuzzleIds.length, 1);
  assert.equal(
    await page
      .locator(".zoom-device")
      .evaluate((el) => el.scrollHeight > el.clientHeight + 2),
    false,
    prefix + " no nested scroll",
  );
  await layout(page, prefix + " lens");
  await shot(page, prefix + "-03-lens");
  for (const n of ["7", "1", "3"]) await act("code", n);
  assert.equal((await saved(page)).solvedPuzzleIds.length, 2);
  await reward();
  pass(
    prefix +
      " select tool then target, wrong target retained, lens alignment and automatic keypad",
  );
  // The incomplete route can be corrected and persists through a paused reload.
  await act("path-step", "11");
  await act("path-undo");
  await expect(
    page.locator('[data-action="path-step"][data-value="0"]'),
  ).toBeDisabled();
  await act("path-step", "11");
  await act("path-step", "10");
  assert.deepEqual((await saved(page)).puzzles.p3.path, [10]);
  for (const cell of [11, 12, 13, 14]) await act("path-step", String(cell));
  await act("ball-run");
  assert.equal((await saved(page)).solvedPuzzleIds.length, 2);
  assert.equal((await saved(page)).puzzles.p3.path.at(-1), 14);
  await act("path-reset");
  await act("path-step", "5");
  await page.reload();
  await expect(page.getByRole("dialog")).toContainText("잠깐, 쉬어 가요");
  assert.deepEqual((await saved(page)).puzzles.p3.path, [10, 5]);
  await act("resume");
  // The first resume after a launch (here a reload) re-enters fullscreen.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          Boolean(document.fullscreenElement) ||
          document
            .getElementById("app")
            ?.classList.contains("immersive-fallback"),
      ),
    )
    .toBe(true);
  await inspect("O07");
  for (const cell of path.slice(2)) await act("path-step", String(cell));
  await layout(page, prefix + " ball");
  await shot(page, prefix + "-04-route");
  await act("ball-run");
  await expect(page.getByRole("dialog")).toContainText("함께하기 조각");
  assert.equal((await saved(page)).solvedPuzzleIds.length, 3);
  await reward();
  pass(
    prefix +
      " adjacent-cell route, wrong route, undo/reset, partial reload and four friends",
  );
  for (const id of ["photo-1", "photo-2"]) await act("switch", id);
  assert.equal((await saved(page)).solvedPuzzleIds.length, 3);
  await act("switch", "help-1");
  await layout(page, prefix + " network");
  await shot(page, prefix + "-05-network");
  await act("switch", keyboard ? "help-3" : "help-2");
  assert.equal((await saved(page)).solvedPuzzleIds.length, 4);
  await reward();
  pass(
    prefix +
      " actual wire controls require stopping photos and reaching an adult",
  );
  assert.equal(await page.locator(".sentence-cards").count(), 0);
  await act("move", "복도");
  await act("move", "담임 자리");
  await expect(page.locator(".npc-dialog")).toContainText("지금 자리에 없어요");
  await act("move", "복도");
  await act("move", keyboard ? "상담실" : "교무실");
  assert.equal(await page.locator('[data-action="sentence-add"]').count(), 0);
  await act("sentence-start");
  await layout(page, prefix + " map");
  await shot(page, prefix + "-06-map");
  await act("sentence-add", keyboard ? "R2" : "R1");
  assert.equal((await saved(page)).solvedPuzzleIds.length, 5);
  await reward();
  pass(
    prefix +
      " spatial map, absent adult alternative and contextual conversation auto-complete",
  );
  if (bonusAll) {
    await act("device", "bonus");
    await page.locator("#bonus-code").fill("31");
    await act("close-panel");
    await inspect("O12");
    await act("device", "bonus");
    assert.equal(await page.locator("#bonus-code").inputValue(), "31");
    await page.locator("#bonus-code").fill("312");
    await page.locator('form[data-form="bonus4"] button').click();
    assert.equal((await saved(page)).foundBonusIds.length, 4);
    await act("device", "main");
    pass(
      prefix +
        " symbol lock partial input survives reopening and all four bonus clues",
    );
  }
  // One click seats each piece upright; an occupied home removes it.
  await act("fragment-pick", "F2");
  await act("fragment-remove", "0");
  for (const id of ["F1", "F2", "F3", "F4"]) await act("fragment-pick", id);
  await layout(page, prefix + " final");
  await shot(page, prefix + "-07-pieces");
  await act("fragment-pick", "F5");
  assert.equal((await saved(page)).finalCombined, true);
  assert.equal((await saved(page)).finalKeyObtained, false);
  assert.equal((await saved(page)).phase, "finalReady");
  await reward();
  assert.equal((await saved(page)).finalKeyObtained, true);
  await act("key-exit");
  await expect(page.getByRole("dialog")).toContainText(
    "추가 단서는 선택 활동이에요.",
  );
  await act("escape-confirm");
  await page.getByRole("heading", { name: "함께 열었어요!" }).waitFor();
  assert.equal((await saved(page)).frozenScore, bonusAll ? 100 : 90);
  // Individual reflection now sits in an optional disclosure below the group pact.
  await expect(async () => {
    await page
      .locator("details[data-disclosure='reflection']")
      .evaluate((el) => {
        el.open = true;
      });
    await expect(
      page.locator('button[data-action="reflect"][data-value="3"]'),
    ).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 30000 });
  await act("reflect", "3");
  await shot(page, prefix + "-08-result");
  await axeCheck(page, prefix + " result");
  const ended = await saved(page);
  await page.waitForTimeout(450);
  assert.equal((await saved(page)).elapsedMs, ended.elapsedMs);
  await page.reload();
  await page.getByRole("heading", { name: "함께 열었어요!" }).waitFor();
  pass(
    prefix +
      " one-click upright assembly, hidden key, direct key exit and frozen score",
  );
  return d;
}
try {
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "no-preference",
    acceptDownloads: true,
  });
  const page = await ctx.newPage();
  track(page);
  const d = driver(page, true);
  await start(page, d);
  // First steps: a one-line coach until the first clue, and five hollow pieces.
  await expect(page.locator(".explore-coach")).toBeVisible();
  await expect(page.locator(".explore-pieces .piece-pip")).toHaveCount(5);
  await expect(page.locator(".explore-pieces .piece-pip.found")).toHaveCount(0);
  await play(page, { keyboard: true, bonusAll: true, prefix: "desktop" });
  await expect(
    page.locator('details[data-disclosure="result-send"]'),
  ).not.toHaveAttribute("open", "");
  await openSend(page);
  await expect(page.locator('[data-action="export"]')).toBeDisabled();
  pass(
    "practice export stays disabled; complete mandatory flow uses keyboard without dragging",
  );
  // Class board: the group saves a numbered card; the teacher opens cards together.
  await expect(page.locator('[data-action="group-card"]')).toBeDisabled();
  await d.act("group-number", "2");
  const cardDownload = page.waitForEvent("download");
  await d.act("group-card");
  const cardPath = await (await cardDownload).path();
  const card = JSON.parse(await readFile(cardPath, "utf8"));
  assert.equal(card.group, 2);
  assert.equal(card.escaped, true);
  assert.deepEqual(Object.keys(card).sort(), [
    "bonus",
    "episodeId",
    "escaped",
    "group",
    "hints",
    "minutes",
    "recordType",
    "schemaVersion",
    "solved",
  ]);
  await page.goto(base + "#/class-board");
  await page.getByRole("heading", { name: "우리 반 결과판" }).waitFor();
  await page.locator("#group-files").setInputFiles([
    {
      name: "모둠-2-기록.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(card)),
    },
    {
      name: "other.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ ...card, group: 5, hints: 0 })),
    },
    {
      name: "broken.json",
      mimeType: "application/json",
      buffer: Buffer.from("{"),
    },
  ]);
  await expect(page.locator(".board-table tbody tr")).toHaveCount(2);
  await expect(page.locator(".board-progress .done")).toHaveCount(10);
  await expect(page.locator(".board-summary")).toContainText("2모둠 중 2모둠");
  await expect(page.locator(".error-list")).toContainText("broken.json");
  await layout(page, "class board");
  await axeCheck(page, "class board");
  await page.goto(base + "#/result");
  pass("group card on the result screen and the teacher's class board");
  await page.emulateMedia({ media: "print" });
  assert.equal(await page.locator(".site-header").isVisible(), false);
  await shot(page, "desktop-09-print");
  await page.emulateMedia({ media: "screen" });
  for (const width of [360, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(base + "#/");
    await layout(page, "home " + width);
    await axeCheck(page, "home " + width);
    // Start screens also stay out of Chrome's "Touch to Search".
    assert.equal(
      await page.evaluate(
        () =>
          getComputedStyle(document.querySelector(".hero-description"))
            .userSelect,
      ),
      "none",
    );
    await shot(page, "home-" + width);
  }
  // Phones play in landscape; portrait shows the rotate prompt instead of the room.
  await page.setViewportSize({ width: 740, height: 360 });
  await d.act("new");
  await d.act("new-confirmed");
  await toStory(page, d);
  await d.act("start");
  await d.settled();
  await d.inspect("O02");
  // Fullscreen and its fill-screen fallback consume Escape themselves. Leave
  // immersion through the UI before testing the investigation-panel shortcut.
  const immersed = () =>
    page.evaluate(
      () =>
        Boolean(document.fullscreenElement) ||
        document
          .getElementById("app")
          ?.classList.contains("immersive-fallback"),
    );
  if (await immersed()) {
    await d.act("fullscreen");
    await expect.poll(immersed).toBe(false);
  }
  await page.keyboard.press("Escape");
  await expect(d.room()).toBeVisible();
  // Focus returns to the inspected object, the 3D room, or (while the room is still
  // mounting, as on fast CI runners) the room's "next object" goal button, the
  // app's documented fallback.
  const focusAfterEscape = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      return {
        ok:
          el?.getAttribute("data-focus") === "inspect:O02" ||
          Boolean(el?.closest("#classroom-scene")) ||
          Boolean(el?.matches(".explore-goal")),
        // Reported on failure so a CI-only miss shows where focus went.
        where: `${el?.tagName} ${el?.className} ${el?.getAttribute("data-focus")} · modal=${document.querySelector("#game-dialog")?.getAttribute("data-kind") ?? "none"} · ${location.hash}`,
      };
    });
  await expect
    .poll(async () => {
      const f = await focusAfterEscape();
      return f.ok || f.where;
    })
    .toBe(true);
  await page.locator(".skip-link").focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "main");
  assert.equal(new URL(page.url()).hash, "#/play");
  await d.act("modal", "game-menu");
  await d.act("modal", "objects", page.getByRole("dialog"));
  assert.equal(await page.locator(".object-picker button").count(), 12);
  await d.act("inspect", "O03", page.getByRole("dialog"));
  await expect(page.locator(".paper-note")).toBeVisible();
  await d.act("modal", "settings");
  assert.equal(await page.locator('[data-setting="sound"]').isChecked(), false);
  // New games start with reduced motion on since 1.6.1.
  assert.equal(
    await page.locator('[data-setting="reduced"]').isChecked(),
    true,
  );
  await d.act("close-modal");
  await d.act("pause");
  const paused = await saved(page);
  await page.waitForTimeout(650);
  assert.equal((await saved(page)).elapsedMs, paused.elapsedMs);
  await d.act("resume");
  pass(
    "360/768/1440 layout; Escape focus, skip link, optional object list, motion settings and pause",
  );
  {
    // Pinch, wheel and buttons zoom the 3D camera between 1x and 2x; moving resets it.
    const zctx = await browser.newContext({
      viewport: { width: 740, height: 360 },
      hasTouch: true,
    });
    const zp = await zctx.newPage();
    track(zp);
    const zd = driver(zp, false);
    await start(zp, zd);
    const stage = zp.locator(".classroom-3d-stage");
    const zoomLevel = async () => Number(await stage.getAttribute("data-zoom"));
    await expect(stage).toHaveAttribute("data-zoom", "1.00");
    // Taps on game text must not open Chrome's "Touch to Search" sheet.
    assert.deepEqual(
      await zp.evaluate(() =>
        [
          ".skip-link",
          ".explore-goal",
          '[data-scene-control="zoom-out"]',
          ".classroom-3d-stage",
        ].map(
          (sel) => getComputedStyle(document.querySelector(sel)).userSelect,
        ),
      ),
      ["none", "none", "none", "none"],
    );
    const box = await zp.locator(".classroom-3d-canvas").boundingBox();
    const cx = box.x + box.width / 2,
      cy = box.y + box.height / 2;
    const cdp = await zctx.newCDPSession(zp);
    const touch = (type, spread) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints:
          type === "touchEnd"
            ? []
            : [
                { x: cx - spread, y: cy, id: 1 },
                { x: cx + spread, y: cy, id: 2 },
              ],
      });
    await touch("touchStart", 40);
    for (const spread of [55, 70, 90]) await touch("touchMove", spread);
    await touch("touchEnd", 0);
    // Spreading 80px → 180px asks for 2.25x, which the scene clamps to 2x.
    await expect(stage).toHaveAttribute("data-zoom", "2.00");
    await expect(zp.locator('[data-scene-control="zoom-in"]')).toBeDisabled();
    await zp.locator('[data-scene-control="zoom-out"]').click();
    await expect(stage).toHaveAttribute("data-zoom", "1.60");
    await zp.locator('[data-scene-control="zoom-in"]').click();
    await expect(stage).toHaveAttribute("data-zoom", "2.00");
    await expect(zp.locator('[data-scene-control="zoom-in"]')).toBeDisabled();
    await zp.mouse.move(cx, cy);
    await zp.mouse.wheel(0, 2000);
    await expect(stage).toHaveAttribute("data-zoom", "1.00");
    await zp.mouse.wheel(0, -200);
    await expect.poll(zoomLevel).toBeGreaterThan(1);
    await zd.act("modal", "navigation");
    await zd.act("go-place", "front");
    await expect(stage).toHaveAttribute("data-zoom", "1.00");
    // Arriving re-enables the scene controls, but 1x keeps "축소" disabled.
    await expect(zp.locator('[data-scene-control="zoom-out"]')).toBeDisabled();
    await expect(zp.locator('[data-scene-control="zoom-in"]')).toBeEnabled();
    assert.deepEqual(report.consoleErrors, []);
    await zctx.close();
    currentPage = page;
    pass(
      "3D camera zoom by pinch, wheel and buttons stays within 1x-2x and resets on moving",
    );
  }
  // The other episodes, with the default easy lesson (guided help, no cooperation gate).
  for (const ep of [
    {
      id: "library",
      heading: "함께읽기 책갈피가 사라졌어요!",
      board: "독서 게시판",
      room: "도서관",
    },
    {
      id: "gym",
      heading: "응원 깃발이 사라졌어요!",
      board: "차례 게시판",
      room: "체육관",
    },
    {
      id: "cafeteria",
      heading: "나눔 숟가락이 사라졌어요!",
      board: "감사 게시판",
      room: "급식실",
    },
    {
      id: "lab",
      heading: "배려 마우스가 사라졌어요!",
      board: "친구 게시판",
      room: "컴퓨터실",
    },
  ]) {
    const ectx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const ep_ = await ectx.newPage();
    track(ep_);
    const ed = driver(ep_, false);
    await ep_.goto(base);
    await ep_
      .getByRole("heading", { name: "사라진 우정 열쇠", exact: true })
      .waitFor();
    await ed.act("new");
    // The easy lesson is the default, so only the story is changed.
    await expect(
      ep_.locator('button[data-action="lesson"][data-value="grade:guided"]'),
    ).toHaveAttribute("aria-pressed", "true");
    const choice = ep_.locator(
      `button[data-action="lesson"][data-value="episode:${ep.id}"]`,
    );
    await expect(async () => {
      await ep_
        .locator('details[data-disclosure="lesson-settings"]')
        .evaluate((el) => {
          el.open = true;
        });
      await expect(choice).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 30000 });
    await ed.act("lesson", `episode:${ep.id}`);
    await expect(choice).toHaveAttribute("aria-pressed", "true");
    await toStory(ep_, ed, ep.heading);
    await ed.act("start");
    await ed.settled();
    await layout(ep_, ep.id + " room");
    await expect(
      ep_.getByRole("heading", { name: `${ep.room}을 살펴봐요` }),
    ).toBeVisible();
    await expect(ep_.locator("#main")).not.toContainText("교실");
    await ed.inspect("O03");
    await ed.inspect("O02");
    await expect(ep_.locator("#panel-title")).toHaveText(ep.board);
    // Easy mode lays the first memo and says so; two more picks finish it.
    await expect(ep_.locator(".zoom-device")).toContainText(
      "첫 메모를 놓았어요",
    );
    assert.deepEqual((await saved(ep_)).puzzles.p1.order, ["P1-C1"]);
    for (const id of ["P1-C3", "P1-C5"]) await ed.act("memo-pick", id);
    assert.deepEqual((await saved(ep_)).solvedPuzzleIds, ["P1"]);
    await ed.reward(false);
    await shot(ep_, ep.id + "-01-3d");
    // Easy mode aligns the lens, so the code goes in straight away.
    await ed.inspect("O06");
    await ed.act("take", "shared-lens");
    await ed.inspect("O04");
    await expect(ep_.locator(".zoom-device")).toContainText("렌즈의 위를 맞춰");
    // Each episode maps the digits differently; read them through the lens.
    const digits = await ep_.locator(".window-reading strong").allInnerTexts();
    assert.equal(digits.length, 3);
    for (const n of digits) await ed.act("code", n.trim());
    assert.deepEqual((await saved(ep_)).solvedPuzzleIds, ["P1", "P2"]);
    await ed.reward(false);
    await layout(ep_, ep.id + " after lens");
    // Read-aloud is an opt-in setting; when on, panels and dialogs get a button
    // that hands the on-screen sentences (not button labels) to the speech engine.
    if (ep.id === "library") {
      await ep_.evaluate(() => {
        window.__spoken = [];
        window.__cancelled = 0;
        speechSynthesis.speak = (u) => window.__spoken.push(u.text);
        speechSynthesis.cancel = () => window.__cancelled++;
      });
      await ed.inspect("O03");
      await expect(ep_.locator('[data-action="read-aloud"]')).toHaveCount(0);
      await ed.act("modal", "settings");
      await ep_.locator('[data-setting="read-aloud"]').check();
      await expect(
        ep_.locator('#game-dialog [data-action="read-aloud"]'),
      ).toBeVisible();
      await ed.act("close-modal");
      await ed.act("read-aloud", "panel");
      const spoken = await ep_.evaluate(() => window.__spoken.at(-1));
      assert.match(spoken, /반납함 옆 쪽지/);
      assert.doesNotMatch(spoken, /읽어 주기|돌아가기/);
      // Opening another object stops reading the previous one.
      const cancelled = await ep_.evaluate(() => window.__cancelled);
      await ed.inspect("O02");
      assert.ok((await ep_.evaluate(() => window.__cancelled)) > cancelled);
      await ep_.reload();
      await ed.act("resume");
      await ed.inspect("O03");
      await expect(
        ep_.locator('.zoom-top [data-action="read-aloud"]'),
      ).toBeVisible();
      await layout(ep_, ep.id + " read-aloud panel");
      await ed.act("modal", "settings");
      await ep_.locator('[data-setting="read-aloud"]').uncheck();
      // Plain-language mode rewrites the words on screen but not the controls.
      await ep_.locator('[data-setting="plain-words"]').check();
      await ed.act("close-modal");
      await expect(ep_.locator('[data-action="read-aloud"]')).toHaveCount(0);
      await expect(ep_.locator(".plain-tip")).toContainText("지금 할 일");
      await ed.act("close-panel");
      await ed.act("modal", "game-menu");
      await expect(ep_.getByRole("dialog")).toContainText("둘러보기 메뉴");
      await expect(ep_.getByRole("dialog")).not.toContainText("탐색 메뉴");
      await ed.act("modal", "team", ep_.getByRole("dialog"));
      await expect(ep_.getByRole("dialog")).toContainText("맡은 일");
      await ed.act("close-modal");
      await ed.inspect("O03");
      await ed.act("modal", "settings");
      await ep_.locator('[data-setting="plain-words"]').uncheck();
      await ed.act("close-modal");
      await expect(ep_.locator(".plain-tip")).toHaveCount(0);
      await ed.act("close-panel");
    }
    // Picture mode shows the episode's own drawing, not the classroom.
    await ed.act("modal", "game-menu");
    await ed.act("scene-mode", undefined, ep_.getByRole("dialog"));
    const picture = ep_.locator(".adventure-room img");
    await expect(picture).toHaveAttribute("src", new RegExp(`${ep.id}\\.svg$`));
    await expect
      .poll(() => picture.evaluate((img) => img.naturalWidth))
      .toBeGreaterThan(0);
    await expect(picture).toHaveAttribute("alt", new RegExp(ep.room));
    await shot(ep_, ep.id + "-02-picture");
    assert.equal((await saved(ep_)).difficultyId, "standard");
    await ectx.close();
    currentPage = page;
    pass(
      `${ep.id} episode wording, easy-mode memo and lens help, ${ep.id === "library" ? "opt-in read-aloud and plain words, " : ""}and its own picture-mode drawing`,
    );
  }
  {
    // Classroom laptop size: the puzzle starts near the top, the turn is always
    // named, and wrong tries are marked and followed by a calm offer of help.
    const cctx = await browser.newContext({
      viewport: { width: 1366, height: 650 },
    });
    await cctx.addInitScript(() => {
      window.__wake = [];
      Object.defineProperty(navigator, "wakeLock", {
        configurable: true,
        value: {
          async request() {
            window.__wake.push("on");
            return {
              released: false,
              release: async () => void window.__wake.push("off"),
            };
          },
        },
      });
    });
    const cp = await cctx.newPage();
    track(cp);
    const cd = driver(cp, false);
    await cp.goto(base);
    await cp
      .getByRole("heading", { name: "사라진 우정 열쇠", exact: true })
      .waitFor();
    await cd.act("new");
    await cd.act("lesson", "grade:standard");
    await expect(cp.locator('button[data-action="setup-next"]')).toBeInViewport(
      { ratio: 1 },
    );
    await toStory(cp, cd);
    await expect(cp.locator('button[data-action="start"]')).toBeInViewport({
      ratio: 1,
    });
    await cd.act("start");
    await cd.settled();
    await expect(cp.locator(".explore-hud .turn-chip")).toContainText("4번");
    await expect.poll(() => cp.evaluate(() => window.__wake.join())).toBe("on");
    for (const id of ["O01", "O03", "O04", "O05", "O10"]) await cd.inspect(id);
    await cd.inspect("O02");
    const top = await cp
      .locator(".memo-slots")
      .evaluate((el) => el.getBoundingClientRect().top);
    assert.ok(top < 330, `memo slots start at ${top}px of 650`);
    await expect(cp.locator(".device-scroll-cue")).toBeVisible();
    await layout(cp, "laptop panel");
    await axeCheck(cp, "laptop panel");
    // Three wrong rows in a row bring up the offer; "later" puts it away.
    const wrongRow = async () => {
      while (await cp.locator(".memo-slot:enabled").count())
        await cd.act("memo-remove", "0");
      const cards = cp.locator('[data-action="memo-pick"]');
      const ids = await cards.evaluateAll((all) =>
        all.map((el) => el.dataset.value),
      );
      for (const id of ["P1-C5", ...ids.filter((x) => x !== "P1-C5")].slice(
        0,
        3,
      ))
        await cd.act("memo-pick", id);
    };
    await wrongRow();
    assert.ok((await cp.locator(".memo-slot.is-wrong").count()) > 0);
    await shot(cp, "laptop-01-wrong");
    await wrongRow();
    await wrongRow();
    await expect(cp.locator(".hint-nudge")).toBeInViewport({ ratio: 1 });
    await axeCheck(cp, "laptop hint offer");
    await layout(cp, "laptop hint offer");
    await shot(cp, "laptop-02-hint-offer");
    await cd.act("hint-later");
    await expect(cp.locator(".hint-nudge")).toHaveCount(0);
    // Large text stays on after a reload and still fits.
    await cd.act("modal", "settings");
    await cp.locator('[data-setting="large-text"]').check();
    await layout(cp, "laptop large-text dialog");
    await cd.act("close-modal");
    await layout(cp, "laptop large-text panel");
    await shot(cp, "laptop-03-large-text");
    await cd.act("close-panel");
    await cd.settled();
    await layout(cp, "laptop large-text room");
    await shot(cp, "laptop-04-large-room");
    await cd.act("pause");
    await expect
      .poll(() => cp.evaluate(() => window.__wake.at(-1)))
      .toBe("off");
    // Just before the closing time of a 25-minute lesson.
    await cp.evaluate(() => {
      const name = Object.keys(localStorage).find((k) =>
        k.endsWith(":progress:v1"),
      );
      const value = JSON.parse(localStorage.getItem(name));
      value.elapsedMs = 17 * 60000 - 1500;
      sessionStorage.setItem("closing", JSON.stringify([name, value]));
    });
    await cctx.addInitScript(() => {
      const next = sessionStorage.getItem("closing");
      if (!next) return;
      sessionStorage.removeItem("closing");
      const [name, value] = JSON.parse(next);
      localStorage.setItem(name, JSON.stringify(value));
    });
    await cp.reload();
    await cd.act("resume");
    await expect(cp.locator("#toast")).toContainText("5분쯤 남았어요", {
      timeout: 8000,
    });
    await expect(cp.locator("#app")).toHaveClass(/large-text/);
    await cctx.close();
    currentPage = page;
    pass(
      "laptop panel starts high; turn chip, wrong marks, hint offer, large text, wake lock and closing notice work",
    );
  }
  {
    // A teacher's lesson file can rename objects; the game, the object list and
    // the 3D labels all use the new name while the puzzle logic stays the same.
    const actx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const ap_ = await actx.newPage();
    track(ap_);
    const ad = driver(ap_, false);
    await ap_.goto(base + "#/lesson-editor");
    await ap_.getByRole("heading", { name: "수업 이야기 편집" }).waitFor();
    await ap_.locator("#author-object-O02").fill("우리 반 게시판");
    await ad.act("author-apply");
    await ap_.locator('button[data-action="setup-next"]').first().waitFor();
    // With a lesson file, the story screen is headed by the file's title.
    await toStory(ap_, ad, "사라진 우정 열쇠");
    await ad.act("start");
    await ad.settled();
    await expect(
      ap_.locator('.classroom-object-label[data-scene-object="O02"]'),
    ).toContainText("우리 반 게시판");
    await expect(ap_.locator(".explore-goal")).toContainText("우리 반 게시판");
    await ad.inspect("O02");
    await expect(ap_.locator("#panel-title")).toHaveText("우리 반 게시판");
    // Mid-lesson, a group saves a progress card from the device check page.
    await ap_.goto(base + "#/progress");
    await ap_.getByRole("heading", { name: "이 기기의 진행 확인" }).waitFor();
    await ad.act("group-number", "4");
    const progressDownload = ap_.waitForEvent("download");
    await ad.act("group-card");
    const progress = JSON.parse(
      await readFile(await (await progressDownload).path(), "utf8"),
    );
    assert.equal(progress.group, 4);
    assert.equal(progress.escaped, false);
    await actx.close();
    currentPage = page;
    pass(
      "lesson files rename objects on screen and in the 3D room; mid-lesson progress card",
    );
  }
  // The menu no longer offers the rankings; the page itself stays reachable.
  await expect(page.locator('a[href="#/rankings"]')).toHaveCount(0);
  await page.goto(base + "#/rankings");
  await page
    .getByRole("heading", { name: "아직 공식 기록이 없어요" })
    .waitFor();
  assert.equal(await page.locator("tbody tr").count(), 0);
  await page.goto(base + "#/tools/results");
  await expect(page.locator("#result-files")).toBeDisabled();
  await expect(
    page.locator('[data-action="aggregate-download"]'),
  ).toBeDisabled();
  pass("empty official data and no-round aggregation gates retained");
  // Real error recovery, without mutating any deployed data.
  const blocked = await browser.newContext();
  await blocked.addInitScript(() =>
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    }),
  );
  const bp = await blocked.newPage();
  track(bp);
  const bd = driver(bp, false);
  await start(bp, bd);
  await bd.inspect("O03");
  await expect(bp.locator(".paper-note")).toBeVisible();
  await blocked.close();
  pass("blocked storage still allows activity");
  // The double-click copy answers its own data and asset fetches from
  // file-data.js, so these network-failure and official-data checks only
  // apply to the served game.
  if (!fileMode) {
    const broken = await browser.newContext();
    await broken.route("**/data/schools.json", (r) =>
      r.fulfill({ status: 503, body: "unavailable" }),
    );
    await broken.route("**/data/rankings.json", (r) =>
      r.fulfill({ status: 503, body: "unavailable" }),
    );
    const fp = await broken.newPage();
    track(fp);
    await start(fp, driver(fp, false));
    await broken.close();
    pass("missing school/ranking data allows practice");
    const assets = await browser.newContext();
    await assets.route("**/assets/classroom.svg", (r) =>
      r.fulfill({ status: 503, body: "unavailable" }),
    );
    const ap = await assets.newPage();
    track(ap);
    await ap.goto(base);
    await ap
      .getByRole("heading", { name: "교실을 준비하지 못했어요" })
      .waitFor();
    await assets.unroute("**/assets/classroom.svg");
    await driver(ap, false).act("retry");
    await ap
      .getByRole("heading", { name: "사라진 우정 열쇠", exact: true })
      .waitFor();
    await assets.close();
    pass("required asset failure has working retry");
    // Browser-only official fixtures: no fictional schools/results are deployed.
    const official = await browser.newContext({
      viewport: { width: 360, height: 900 },
      reducedMotion: "reduce",
      acceptDownloads: true,
    });
    const fixtureConfig = {
      schemaVersion: 1,
      episodeId: "ep01",
      difficultyId: "standard",
      contentVersion: "ep01-1.0.0",
      activeRound: {
        roundId: "fixture-round",
        label: "검증 전용 회차",
        acceptingResults: true,
      },
    };
    const schools = [{ schoolId: "FIXTURE-1", name: "검증 전용 학교" }];
    let config = fixtureConfig;
    const empty = {
      schemaVersion: 1,
      episodeId: "ep01",
      roundId: "fixture-round",
      difficultyId: "standard",
      contentVersion: "ep01-1.0.0",
      updatedAt: null,
      records: [],
    };
    let dataDown = false,
      dataSlow = false;
    const wait = () =>
      dataSlow ? new Promise((done) => setTimeout(done, 1500)) : null;
    await official.route("**/data/game-config.json", async (r) => {
      await wait();
      return dataDown ? r.abort() : r.fulfill({ json: config });
    });
    await official.route("**/data/schools.json", async (r) => {
      await wait();
      return dataDown ? r.abort() : r.fulfill({ json: schools });
    });
    await official.route("**/data/rankings.json", (r) =>
      r.fulfill({ json: empty }),
    );
    const op = await official.newPage();
    track(op);
    const od = driver(op, false);
    const result = {
      schemaVersion: 1,
      recordType: "classroom-escape-result",
      episodeId: "ep01",
      roundId: "fixture-round",
      difficultyId: "standard",
      contentVersion: "ep01-1.0.0",
      schoolId: "FIXTURE-1",
      solvedPuzzleIds: ["P1", "P2", "P3", "P4", "P5"],
      foundBonusIds: ["B1", "B3"],
      escaped: true,
    };
    await op.goto(base + "#/tools/results");
    await expect(op.locator("#result-files")).toBeEnabled();
    const file = (name, json) => ({
      name,
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(json)),
    });
    await op
      .locator("#result-files")
      .setInputFiles([
        file("90.json", result),
        file("same.json", result),
        file("95.json", { ...result, foundBonusIds: ["B1", "B2", "B3"] }),
        file("invalid.json", { ...result, studentName: "must reject" }),
      ]);
    await op.locator(".conflict").waitFor();
    await expect(
      op.locator('[data-action="aggregate-download"]'),
    ).toBeDisabled();
    await od.act("conflict", "0:replace");
    let ev = op.waitForEvent("download");
    await od.act("aggregate-download");
    let json = JSON.parse(await readFile(await (await ev).path(), "utf8"));
    assert.equal(json.records[0].score, 95);
    assert.deepEqual(Object.keys(json.records[0]).sort(), [
      "bonusCount",
      "escaped",
      "schoolId",
      "score",
    ]);
    assert.equal(json.records.length, 1);
    await expect(op.locator(".error-list")).not.toBeEmpty();
    pass(
      "official fixture file validation, duplicate/conflict handling and safe local ranking download",
    );
    // A network blip when the game starts must not drop the chosen school or round.
    await op.goto(base);
    await od.act("new");
    await od.act("choose-school", "FIXTURE-1");
    // The default (guided) lesson is practice; the notice says so until official rules are chosen.
    await expect(
      op.locator(".school-options + .notice, .notice").first(),
    ).toContainText("연습 모드");
    await officialRules(op, od);
    await expect(op.locator(".notice").first()).toContainText(
      "공식 규칙으로 시작해요",
    );
    dataDown = true;
    await toStory(op, od);
    dataDown = false;
    const blipped = await saved(op);
    assert.equal(blipped.schoolId, "FIXTURE-1");
    assert.equal(blipped.roundId, "fixture-round");
    await op.evaluate(() => localStorage.clear());
    pass(
      "data refresh failure at game start keeps the chosen school and round",
    );
    // Leaving the setup screen during a slow refresh must not be pulled back into the game.
    await op.goto(base);
    await od.act("new");
    dataSlow = true;
    await od.act("setup-next");
    await expect(
      op.locator('button[data-action="setup-next"]').first(),
    ).toBeDisabled();
    await op.goto(base + "#/teacher");
    await op.waitForTimeout(2500);
    dataSlow = false;
    assert.equal(new URL(op.url()).hash, "#/teacher");
    assert.equal(await saved(op), null);
    pass(
      "a slow setup refresh locks its button and respects leaving the screen",
    );
    await op.setViewportSize({ width: 740, height: 360 });
    await start(op, od, "FIXTURE-1");
    await play(op, { prefix: "mobile" });
    await openSend(op);
    await expect(op.locator('[data-action="export"]')).toBeEnabled();
    ev = op.waitForEvent("download");
    await od.act("export");
    json = JSON.parse(await readFile(await (await ev).path(), "utf8"));
    assert.deepEqual(json, result);
    pass(
      "official fixture full phone-landscape UI play and exact 90-point result download",
    );
    config = {
      ...fixtureConfig,
      activeRound: {
        ...fixtureConfig.activeRound,
        roundId: "next-fixture-round",
      },
    };
    await od.act("refresh-config");
    await expect(op.locator('[data-action="export"]')).toBeDisabled();
    config = {
      ...fixtureConfig,
      activeRound: { ...fixtureConfig.activeRound, acceptingResults: false },
    };
    await op.goto(base + "#/tools/results");
    await od.act("refresh-config");
    await expect(
      op.locator('[data-action="aggregate-download"]'),
    ).toBeDisabled();
    await official.close();
    pass(
      "changed round blocks old result export; closed round blocks aggregation",
    );
  }
  currentPage = page;
  await page.setViewportSize({ width: 768, height: 1024 });
  // Headless Chromium blocks on the print dialog; the pages are checked as text instead.
  await page.addInitScript(() => {
    window.print = () => {};
  });
  await page.goto(base + "#/teacher");
  await page
    .getByRole("heading", { name: "서로의 생각이 열쇠가 되는 40분" })
    .waitFor();
  await layout(page, "teacher tablet");
  await axeCheck(page, "teacher tablet");
  await shot(page, "teacher-tablet");
  // Printed materials per episode: the pack (flow, roles, pledges, reflections),
  // role cards and the lesson length all follow the chosen story, and the only
  // "교실" left in library/gym is the app's name.
  const printed = async () => {
    const frame = page.frameLocator("#lesson-print");
    await expect(frame.locator("h1").first()).toBeVisible();
    const text = await frame.locator("body").innerText();
    await page.evaluate(() =>
      document.getElementById("lesson-print")?.remove(),
    );
    return text;
  };
  const lessonChoice = async (value) => {
    await d.act("lesson", value);
    // Toggles (variation:true/false) flip their value once pressed; others stay.
    const [name, v] = value.split(":");
    const after = ["true", "false"].includes(v)
      ? `${name}:${v === "true" ? "false" : "true"}`
      : value;
    await expect(
      page.locator(`button[data-action="lesson"][data-value="${after}"]`),
    ).toHaveAttribute("aria-pressed", v === "false" ? "false" : "true");
  };
  for (const ep of [
    { id: "classroom", room: "교실", minutes: 40 },
    { id: "library", room: "도서관", minutes: 15 },
    { id: "gym", room: "체육관", minutes: 25 },
  ]) {
    await lessonChoice(`episode:${ep.id}`);
    await lessonChoice(`minutes:${ep.minutes}`);
    await d.act("print-materials");
    const pack = await printed();
    assert.match(pack, new RegExp(`${ep.minutes}분 수업 흐름`), ep.id);
    assert.match(pack, new RegExp(`가상 ${ep.room} 활동`), ep.id);
    assert.equal(/정리 ·/.test(pack), ep.minutes !== 15, ep.id + " wrap-up");
    const leaks = pack
      .split("\n")
      .filter((l) => /교실/.test(l) && !/^교실 탈출 · 수업 자료/.test(l));
    if (ep.id !== "classroom") assert.deepEqual(leaks, [], ep.id + " wording");
    if (ep.id === "gym") assert.doesNotMatch(pack, /사진/);
    await d.act("print-roles");
    assert.match(await printed(), /역할 카드|친구/);
  }
  // With varied codes, cards printed before the game fix the code the next game uses.
  await lessonChoice("episode:classroom");
  await lessonChoice("variation:true");
  const legend = (t) => t.match(/별=\d+ · 하트=\d+ · 원=\d+/)?.[0];
  await d.act("print-roles");
  const first = legend(await printed());
  await d.act("print-roles");
  assert.equal(legend(await printed()), first, "printed code stays fixed");
  assert.ok(first, "role card shows the symbol legend");
  await d.act("new");
  // The earlier playthrough is still saved, so starting over asks first.
  await d.act("new-confirmed");
  await toStory(page, d);
  await d.act("start");
  await d.settled();
  // Cards printed inside the running game come from that game's own code.
  // On fast runners the 3D room is still mounting, and a tap during the mount is
  // dropped by the re-render; open the menu until the dialog is really there.
  await expect(async () => {
    await d.act("modal", "game-menu");
    await expect(page.getByRole("dialog")).toContainText("탐색 메뉴", {
      timeout: 1500,
    });
  }).toPass({ timeout: 20000 });
  await d.act("modal", "team", page.getByRole("dialog"));
  await d
    .act("print-roles", undefined, page.getByRole("dialog"))
    .catch(() => d.act("print-roles"));
  assert.equal(legend(await printed()), first, "game uses the printed code");
  await d.act("close-modal").catch(() => {});
  await page.goto(base + "#/teacher");
  await page
    .getByRole("heading", { name: "서로의 생각이 열쇠가 되는 40분" })
    .waitFor();
  await lessonChoice("variation:false");
  pass(
    "printed pack and role cards follow the episode and lesson length; pre-printed codes match the next game",
  );
  await page.evaluate(() => localStorage.setItem("other-app-record", "keep"));
  await d.act("erase-confirm");
  await d.act("erase");
  await page
    .getByRole("heading", { name: "사라진 우정 열쇠", exact: true })
    .waitFor();
  assert.equal(
    await page.evaluate(() => localStorage.getItem("other-app-record")),
    "keep",
  );
  assert.equal(await saved(page), null);
  pass("teacher guidance and activity erase preserve unrelated data");
  assert.equal(
    report.requests.some(
      (r) =>
        new URL(r.url).origin !== new URL(base).origin || r.method !== "GET",
    ),
    false,
  );
  pass(
    "entire game, official export and aggregation use only same-origin static GETs",
  );
  assert.deepEqual(report.consoleErrors, []);
  pass("no browser runtime errors");
  await ctx.close();
} catch (error) {
  report.checks.push({
    name: "browser run",
    status: "FAIL",
    details: error.stack,
  });
  console.error(error);
  if (currentPage && !currentPage.isClosed())
    await shot(currentPage, "failure");
  process.exitCode = 1;
} finally {
  report.completedAt = new Date().toISOString();
  report.axe = axeFindings;
  if (process.env.AXE_REPORT)
    await writeFile(
      resolve(evidence, "axe.json"),
      JSON.stringify(axeFindings, null, 2),
    );
  await writeFile(
    resolve(evidence, "browser-results.json"),
    JSON.stringify(report, null, 2),
  );
  await browser.close();
}
