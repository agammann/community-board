import { spawn } from "node:child_process";
import path from "node:path";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { localRelay, isolateRelays } from "./test-support/relay.mjs";
import { chromium } from "playwright";
import {
  secret,
  hex,
  getPublicKey,
  makePost,
  parseBoard,
} from "../lib/nostr-board.ts";
import { finalizeEvent, verifyEvent } from "nostr-tools/pure";
const out = path.resolve("test-results/browser");
await mkdir(out, { recursive: true });
const processLog = [];
let base, server, relay, browser, context, page;
const report = {
  started: new Date().toISOString(),
  method:
    "Built production app under real local workerd. Actual signed events, WebSocket subscriptions and relay acknowledgments on isolated loopback relay; only relay destinations redirected, no public posts.",
  checks: {},
  errors: [],
  consoleErrors: [],
  layouts: [],
};
const devicePassphrase = "private-browser-test-passphrase";
const guards = [];
async function guardContext(context, relayUrl) {
  const blocked = { http: 0, ws: 0 };
  const appOrigin = new URL(base).origin;
  const relayOrigin = new URL(relayUrl).origin;
  guards.push(blocked);
  await context.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin === appOrigin) await route.continue();
    else { blocked.http++; await route.abort(); }
  });
  await context.routeWebSocket("**/*", (ws) => {
    if (new URL(ws.url()).origin === relayOrigin) ws.connectToServer();
    else { blocked.ws++; ws.close(); }
  });
  const guardPage = await context.newPage();
  await guardPage.goto("https://example.invalid/").catch(() => {});
  await guardPage.close();
  const guardWsPage = await context.newPage();
  await guardWsPage.setContent("<!doctype html><title>guard</title>");
  await guardWsPage.evaluate(() => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("WebSocket guard timed out")), 5000);
    const ws = new WebSocket("wss://example.invalid/");
    ws.onclose = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => {};
  }));
  await guardWsPage.close();
  assert.deepEqual(blocked, { http: 1, ws: 1 });
  await isolateRelays(context, relayUrl);
}
const save = () =>
  writeFile(out + "/report.json", JSON.stringify(report, null, 2));
const close = () =>
  page
    .getByRole("dialog")
    .getByRole("button", { name: "Close", exact: true })
    .click();
async function unlockBoard(target, passphrase = devicePassphrase, mode = "Unlock this board’s identity") {
  const dialog = target.getByRole("dialog", { name: mode });
  await dialog.waitFor();
  await dialog.getByLabel("Device passphrase").fill(passphrase);
  if (mode !== "Unlock this board’s identity")
    await dialog.getByLabel("Confirm passphrase").fill(passphrase);
  await dialog.getByRole("button", { name: mode === "Unlock this board’s identity" ? "Unlock identity" : "Protect identity" }).click();
  await dialog.waitFor({ state: "hidden" });
}
const openThread = (title) =>
  page
    .locator(".post-card")
    .filter({ has: page.getByRole("heading", { name: title, exact: true }) })
    .locator(".post-content")
    .click();
async function createPost(
  target,
  title,
  body,
  category = "General",
  nickname = "Alex",
) {
  await target
    .getByRole("button", { name: "Write a post", exact: true })
    .click();
  await target.locator("#post-title").fill(title);
  await target.locator("#post-body").fill(body);
  await target.locator("#post-nickname").fill(nickname);
  await target
    .getByRole("dialog")
    .getByRole("button", { name: category, exact: true })
    .click();
  relay.holdAcknowledgments(true);
  try {
    await target.getByRole("button", { name: "Post to board", exact: true }).click();
    await target.getByRole("button", { name: /Posting/ }).waitFor();
    for (const field of ["#post-title", "#post-body", "#post-nickname"])
      assert(await target.locator(field).isDisabled(), field + " is editable while posting");
    assert(await target.getByRole("dialog").getByRole("button", { name: category, exact: true }).isDisabled());
  } finally {
    relay.holdAcknowledgments(false);
  }
  await target.getByRole("dialog").waitFor({ state: "hidden" });
  await target.getByRole("heading", { name: title, exact: true }).waitFor();
}
try {
  server = spawn(
    process.execPath,
    [
      "--import",
      "./scripts/sites-env.mjs",
      "./node_modules/wrangler/bin/wrangler.js",
      "dev",
      "--config",
      "dist/server/wrangler.json",
      "--local",
      "--persist-to",
      ".wrangler/state",
      "--ip",
      "127.0.0.1",
      "--port",
      "0",
      "--inspector-port",
      "0",
    ],
    {
      cwd: process.cwd(),
      windowsHide: true,
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        CLOUDFLARE_CF_FETCH_ENABLED: "false",
      },
    },
  );
  server.stdout.on("data", (d) => processLog.push(d.toString()));
  server.stderr.on("data", (d) => processLog.push(d.toString()));
  base = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      clearInterval(poll);
      reject(Error("Local Worker startup timed out"));
    }, 30000);
    const poll = setInterval(() => {
      const match = processLog.join("").match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timeout);
        clearInterval(poll);
        resolve(match[0]);
      }
    }, 50);
    server.once("error", (error) => {
      clearTimeout(timeout);
      clearInterval(poll);
      reject(error);
    });
    server.once("exit", (code) => {
      clearTimeout(timeout);
      clearInterval(poll);
      reject(Error("Local Worker exited: " + code + " " + processLog.join("")));
    });
  });
  relay = await localRelay();
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  delete env.DEBUG;
  delete env.DEBUG_FILE;
  browser = await chromium.launch({
    headless: true,
    args: ["--disable-background-networking"],
    env,
    ...(process.env.COMMUNITY_BOARD_BROWSER_EXECUTABLE
      ? { executablePath: process.env.COMMUNITY_BOARD_BROWSER_EXECUTABLE }
      : {}),
  });
  report.browser = browser.version();
  context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true,
    serviceWorkers: "block",
  });
  await guardContext(context, relay.url);
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  page.on("console", (message) => {
    if (message.type() === "error") report.consoleErrors.push(message.text());
  });
  await page.goto(base);
  await page.waitForLoadState("networkidle");
  assert.equal(await page.title(), "Community Board");
  const sample = page.getByRole("region", { name: "The weekend crew" });
  const preview = page.getByRole("link", { name: "View read-only sample" });
  await preview.press("Enter");
  assert.equal(new URL(page.url()).hash, "#sample-board");
  assert.ok(await sample.evaluate((node) => node.matches(":focus")));
  await page.keyboard.press("Tab");
  assert.equal(await sample.locator("summary:focus").innerText(), "1 reply");
  await sample.getByText(/Read-only sample/).waitFor();
  await sample.getByText(/Save recovery file/).waitFor();
  await sample.getByRole("heading", { name: "Recover your board identity" }).waitFor();
  assert.match(await sample.innerText(), /only your identity on that board.*doesn’t back up posts or replies/);
  assert.match(await sample.innerText(), /Anyone can read.*posts and replies on public Nostr relays.*without the board link/);
  await page.keyboard.press("Enter");
  await sample.getByText(/I’ll bring two/).waitFor();
  assert.equal(await sample.locator("button, input, textarea, a").count(), 0);
  assert.equal(await page.locator("#board-name").inputValue(), "");
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  assert.equal(relay.metrics.connections, 0);
  report.checks.readOnlySample = true;

  const saved = { id: "a".repeat(64), name: "Saved board" };
  const storedRecent = JSON.stringify([
    null,
    { id: saved.id, name: {} },
    saved,
    { id: "bad", name: "Invalid" },
  ]);
  await page.evaluate((raw) => localStorage.setItem("cb_recent", raw), storedRecent);
  await page.reload();
  await page.getByLabel("Board name", { exact: true }).waitFor();
  const recent = page.locator(".recent a");
  await recent.waitFor();
  assert.equal(await recent.innerText(), saved.name);
  assert.equal(await recent.getAttribute("href"), `/b/${saved.id}`);
  assert.equal(await page.evaluate(() => localStorage.getItem("cb_recent")), storedRecent);
  await page.evaluate(() => localStorage.removeItem("cb_recent"));
  report.checks.recentBoards = true;

  await page
    .getByLabel("Board name", { exact: true })
    .fill("Private October QA");
  await page.getByLabel("Device passphrase").fill(devicePassphrase);
  await page.getByLabel("Confirm passphrase").fill(devicePassphrase);
  await page.getByRole("button", { name: "Create board", exact: true }).click();
  await page.waitForURL(/\/b\/[a-f0-9]{64}$/);
  await unlockBoard(page);
  await page
    .getByRole("heading", { name: "Private October QA", exact: true })
    .waitFor();
  report.checks.createBoard = true;
  assert.equal(await page.evaluate((id) => localStorage.getItem(`cb_key_${id}`), page.url().split("/").at(-1)), null);
  await page.reload();
  const returnDialog = page.getByRole("dialog", { name: "Unlock this board’s identity" });
  await returnDialog.getByLabel("Device passphrase").fill("wrong-test-passphrase");
  await returnDialog.getByRole("button", { name: "Unlock identity" }).click();
  await returnDialog.getByRole("alert").waitFor();
  assert.match(await returnDialog.getByRole("alert").innerText(), /incorrect/);
  await unlockBoard(page);
  await page.getByText("You created this board", { exact: true }).waitFor();
  report.checks.wrongPassphraseThenOwnerIdentityOnReturn = true;
  await createPost(
    page,
    "Picnic plans",
    "Who can bring a picnic blanket?",
    "Question",
  );
  await createPost(page, "Study group", "A study space is available.", "Offer");
  report.checks.postCategories = true;
  const boardURL = page.url(),
    boardId = boardURL.split("/").at(-1),
    board = parseBoard(relay.events.get(boardId));
  await openThread("Picnic plans");
  await page.locator("#reply").fill("I will bring the picnic blanket.");
  await close();
  await openThread("Study group");
  assert.equal(await page.locator("#reply").inputValue(), "");
  await page.locator("#reply").fill("I can join on Tuesday.");
  await close();
  await openThread("Picnic plans");
  assert.equal(
    await page.locator("#reply").inputValue(),
    "I will bring the picnic blanket.",
  );
  await page.getByRole("button", { name: "Post reply", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector("#reply").value === "",
  );
  await close();
  await openThread("Study group");
  assert.equal(
    await page.locator("#reply").inputValue(),
    "I can join on Tuesday.",
  );
  report.checks.separateDraftsAndSuccessfulClear = true;
  await save();
  relay.setWrites(false);
  await page.getByRole("button", { name: "Post reply", exact: true }).click();
  await page.getByRole("dialog").getByRole("alert").waitFor();
  assert.match(
    await page.getByRole("dialog").getByRole("alert").innerText(),
    /No relay accepted/,
  );
  assert.equal(
    await page.locator("#reply").inputValue(),
    "I can join on Tuesday.",
  );
  relay.setWrites(true);
  await page.getByRole("button", { name: "Post reply", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector("#reply").value === "",
  );
  report.checks.rejectedWriteRetainsDraftThenRetrySucceeds = true;
  await page.locator("#reply").fill("First sent thought.");
  relay.holdAcknowledgments(true);
  const accepted = relay.metrics.accepted;
  await page.getByRole("button", { name: "Post reply", exact: true }).click();
  for (let i = 0; relay.metrics.accepted === accepted && i < 20; i++)
    await page.waitForTimeout(50);
  assert(relay.metrics.accepted > accepted);
  await page.locator("#reply").fill("A new thought while sending.");
  relay.holdAcknowledgments(false);
  await page.getByRole("button", { name: "Post reply", exact: true }).waitFor();
  assert.equal(
    await page.locator("#reply").inputValue(),
    "A new thought while sending.",
  );
  report.checks.delayedAckPreservesEdits = true;
  await page.screenshot({
    path: out + "/retained-thread-draft.png",
    fullPage: false,
  });
  await close();
  await page.getByRole("button", { name: "Question", exact: true }).click();
  assert.equal(await page.locator(".post-card").count(), 1);
  await page
    .getByRole("heading", { name: "Picnic plans", exact: true })
    .waitFor();
  await page.getByRole("button", { name: /All posts/ }).click();
  assert.equal(await page.locator(".post-card").count(), 2);
  report.checks.categoryFilter = true;
  const guestContext = await browser.newContext({ serviceWorkers: "block" });
  await guardContext(guestContext, relay.url);
  const guest = await guestContext.newPage();
  guest.setDefaultTimeout(20000);
  await guest.goto(boardURL);
  await unlockBoard(guest, devicePassphrase, "Create your identity");
  await guest
    .getByRole("heading", { name: "Picnic plans", exact: true })
    .waitFor();
  await createPost(
    guest,
    "Guest arrival",
    "This arrived from a second browser identity.",
    "General",
    "Sam",
  );
  await page
    .getByRole("heading", { name: "Guest arrival", exact: true })
    .waitFor();
  report.checks.secondIdentityLivePost = true;
  await page.getByRole("button", { name: "Share board", exact: true }).click();
  assert.equal(await page.locator("#share-link").inputValue(), boardURL);
  assert(!new URL(await page.locator("#share-link").inputValue()).hash);
  await close();
  report.checks.shareLinkHasNoRecoveryKey = true;
  await page.getByRole("button", { name: "Manage this device" }).click();
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save recovery file" }).click();
  const download = await downloaded;
  await download.saveAs(out + "/private-generated-recovery.json");
  await close();
  await guest.getByRole("button", { name: "Manage this device" }).click();
  await guest.locator('input[type="file"]').setInputFiles({
    name: "invalid.json",
    mimeType: "application/json",
    buffer: Buffer.from("{}"),
  });
  await guest.getByRole("dialog").getByRole("alert").waitFor();
  assert.match(
    await guest.getByRole("dialog").getByRole("alert").innerText(),
    /missing a board link/,
  );
  await guest
    .locator('input[type="file"]')
    .setInputFiles(out + "/private-generated-recovery.json");
  await guest.getByRole("dialog").waitFor({ state: "hidden" });
  await guest.getByText("You created this board", { exact: true }).waitFor();
  await guest.reload();
  await unlockBoard(guest);
  await guest.getByText("You created this board", { exact: true }).waitFor();
  report.checks.recoveryExportValidationRestoreReload = true;
  await guest.reload();
  const forgotDialog = guest.getByRole("dialog", { name: "Unlock this board’s identity" });
  await forgotDialog.getByRole("button", { name: "Forgot passphrase? Use a recovery file" }).click();
  const resetDialog = guest.getByRole("dialog", { name: "Restore this board’s identity" });
  const resetPassphrase = "new-private-test-passphrase";
  await resetDialog.getByLabel("Device passphrase").fill(resetPassphrase);
  await resetDialog.getByLabel("Confirm passphrase").fill(resetPassphrase);
  await resetDialog.getByLabel("Recovery file").setInputFiles(out + "/private-generated-recovery.json");
  await resetDialog.getByRole("checkbox").check();
  await resetDialog.getByRole("button", { name: "Restore identity" }).click();
  await resetDialog.waitFor({ state: "hidden" });
  await guest.getByText("You created this board", { exact: true }).waitFor();
  await guest.reload();
  await unlockBoard(guest, resetPassphrase);
  await guest.getByText("You created this board", { exact: true }).waitFor();
  report.checks.recoveryFileResetsForgottenPassphrase = true;
  const fixtureKey = secret();
  for (let i = 0; i < 210; i++) {
    const fixture = makePost(board, "Older private fixture " + i, fixtureKey, {
      title: "Older " + i,
    });
    relay.insert(
      finalizeEvent(
        {
          kind: fixture.kind,
          tags: fixture.tags,
          content: fixture.content,
          created_at: Math.floor(Date.now() / 1000) - 100 - i,
        },
        fixtureKey,
      ),
    );
  }
  const historyContext = await browser.newContext({ serviceWorkers: "block" });
  await guardContext(historyContext, relay.url);
  const history = await historyContext.newPage();
  history.setDefaultTimeout(20000);
  await history.goto(boardURL);
  await unlockBoard(history, devicePassphrase, "Create your identity");
  await history
    .getByRole("button", { name: "Load older posts", exact: true })
    .waitFor();
  const firstPage = await history.locator(".post-card").count();
  assert(firstPage < 213);
  await history
    .getByRole("button", { name: "Load older posts", exact: true })
    .click();
  await history.waitForFunction(
    () => document.querySelectorAll(".post-card").length === 213,
  );
  report.checks.olderPagination = {
    initialRoots: firstPage,
    loadedRoots: await history.locator(".post-card").count(),
  };
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    const layout = await page.evaluate(() => ({
      width: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    report.layouts.push(layout);
    assert(layout.scrollWidth <= layout.width);
    await page.screenshot({
      path: out + "/board-" + width + ".png",
      fullPage: true,
    });
  }
  const fragmentContext = await browser.newContext({ serviceWorkers: "block" });
  await guardContext(fragmentContext, relay.url);
  const fragmentPage = await fragmentContext.newPage();
  fragmentPage.setDefaultTimeout(20000);
  await fragmentPage.goto(boardURL);
  await unlockBoard(fragmentPage, devicePassphrase, "Create your identity");
  await fragmentPage
    .getByRole("heading", { name: "Private October QA", exact: true })
    .waitFor();
  const savedVault = await fragmentPage.evaluate((id) => localStorage.getItem(`cb_vault_${id}`), boardId);
  assert(savedVault);
  assert.equal(await fragmentPage.evaluate((id) => localStorage.getItem(`cb_key_${id}`), boardId), null);
  await fragmentPage.getByRole("button", { name: "Manage this device" }).click();
  const savedDownload = fragmentPage.waitForEvent("download");
  await fragmentPage.getByRole("button", { name: "Save recovery file" }).click();
  const savedKey = JSON.parse(await readFile(await (await savedDownload).path(), "utf8")).key;
  await fragmentPage.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  const savedPubkey = getPublicKey(secret(savedKey));
  const candidate = secret();
  const candidateHex = hex(candidate);
  const recoveryDialog = fragmentPage.getByRole("dialog", {
    name: "Use the identity from this recovery link?",
  });
  await fragmentPage.goto(`${boardURL}?view=fragment#key=${candidateHex}`);
  await unlockBoard(fragmentPage);
  await recoveryDialog.waitFor();
  const savedBeforeSwitch = fragmentPage.waitForEvent("download");
  await recoveryDialog
    .getByRole("button", { name: "Save current identity" })
    .click();
  const currentDownload = await savedBeforeSwitch;
  assert.equal(
    currentDownload.suggestedFilename(),
    "community-board-recovery.json",
  );
  const currentRecovery = JSON.parse(
    await readFile(await currentDownload.path(), "utf8"),
  );
  assert(
    currentRecovery.key === savedKey,
    "Current identity backup did not match",
  );
  assert.equal(new URL(fragmentPage.url()).hash, "");
  assert.equal(new URL(fragmentPage.url()).search, "?view=fragment");
  assert(
    (await fragmentPage.evaluate((id) => localStorage.getItem(`cb_vault_${id}`), boardId)) === savedVault,
    "Unconfirmed fragment replaced the saved identity",
  );
  await recoveryDialog
    .getByRole("button", { name: "Keep this device’s identity" })
    .click();
  await createPost(
    fragmentPage,
    "Identity kept",
    "The unconfirmed fragment did not change this author.",
  );
  const keptEvent = [...relay.events.values()].find(
    (event) =>
      event.content === "The unconfirmed fragment did not change this author.",
  );
  assert(keptEvent && verifyEvent(keptEvent));
  assert.equal(keptEvent.pubkey, savedPubkey);
  for (const [index, fragment] of [
    "#key=invalid",
    `#key=${candidateHex}&key=${hex(secret())}`,
  ].entries()) {
    await fragmentPage.goto(`${boardURL}?case=${index}${fragment}`);
    await unlockBoard(fragmentPage);
    await fragmentPage
      .getByRole("heading", { name: "Private October QA", exact: true })
      .waitFor();
    await fragmentPage.waitForFunction(() => location.hash === "");
    assert.equal(new URL(fragmentPage.url()).hash, "");
    assert.equal(await recoveryDialog.count(), 0);
    assert(
      (await fragmentPage.evaluate((id) => localStorage.getItem(`cb_vault_${id}`), boardId)) === savedVault,
      "Invalid fragment replaced the saved identity",
    );
  }
  await fragmentPage.goto(`${boardURL}#%6Bey=${candidateHex}`);
  await unlockBoard(fragmentPage);
  await recoveryDialog.waitFor();
  await recoveryDialog
    .getByRole("button", { name: "Use recovery identity" })
    .click();
  assert(
    (await fragmentPage.evaluate((id) => localStorage.getItem(`cb_vault_${id}`), boardId)) !== savedVault,
    "Confirmed recovery identity was not saved",
  );
  assert.equal(await fragmentPage.evaluate((id) => localStorage.getItem(`cb_key_${id}`), boardId), null);
  await createPost(
    fragmentPage,
    "Identity restored",
    "The confirmed recovery identity signed this post.",
  );
  const restoredEvent = [...relay.events.values()].find(
    (event) =>
      event.content === "The confirmed recovery identity signed this post.",
  );
  assert(restoredEvent && verifyEvent(restoredEvent));
  assert.equal(restoredEvent.pubkey, getPublicKey(candidate));
  await fragmentPage.reload();
  await unlockBoard(fragmentPage);
  await createPost(
    fragmentPage,
    "Identity retained",
    "The confirmed identity persisted across reload.",
  );
  const retainedEvent = [...relay.events.values()].find(
    (event) =>
      event.content === "The confirmed identity persisted across reload.",
  );
  assert(retainedEvent && verifyEvent(retainedEvent));
  assert.equal(retainedEvent.pubkey, getPublicKey(candidate));
  report.checks.fragmentRecoveryRequiresConfirmation = true;
  await fragmentContext.close();
  const migrationContext = await browser.newContext({ serviceWorkers: "block" });
  await guardContext(migrationContext, relay.url);
  const migrationPage = await migrationContext.newPage();
  migrationPage.setDefaultTimeout(20000);
  const legacyKey = secret();
  await migrationPage.goto(base);
  await migrationPage.evaluate(({ id, key }) => localStorage.setItem(`cb_key_${id}`, key), {
    id: boardId,
    key: hex(legacyKey),
  });
  await migrationPage.goto(boardURL);
  await unlockBoard(migrationPage, devicePassphrase, "Protect your saved identity");
  assert.equal(await migrationPage.evaluate((id) => localStorage.getItem(`cb_key_${id}`), boardId), null);
  const migratedVault = await migrationPage.evaluate((id) => localStorage.getItem(`cb_vault_${id}`), boardId);
  assert(migratedVault && !migratedVault.includes(hex(legacyKey)));
  await createPost(migrationPage, "Migrated identity", "The legacy author stayed the same.");
  const migratedEvent = [...relay.events.values()].find((event) => event.content === "The legacy author stayed the same.");
  assert(migratedEvent && verifyEvent(migratedEvent));
  assert.equal(migratedEvent.pubkey, getPublicKey(legacyKey));
  await migrationPage.reload();
  await unlockBoard(migrationPage);
  await migrationContext.close();
  report.checks.legacyIdentityMigratedWithoutChangingAuthor = true;
  await page.goto(base + "/connect");
  assert.match(await page.locator("h1").innerText(), /assistant/);
  assert.match(await page.locator("main").innerText(), /stdio/);
  await page.goto(base + "/b/invalid");
  await page
    .getByRole("heading", { name: "We couldn’t open that board" })
    .waitFor();
  assert.match(await page.getByRole("alert").innerText(), /not valid/);
  report.checks.setupAndInvalidLink = true;
  assert.equal(report.errors.length, 0);
  assert.deepEqual(report.consoleErrors, []);
  assert.equal(guards.length, 5);
  assert(guards.every((guard) => guard.http === 1 && guard.ws === 1), "Unexpected nonloopback page traffic was blocked");
  report.checks.pageTrafficGuards = { contexts: guards.length, syntheticHttp: 5, syntheticWebSockets: 5, unexpected: 0 };
  report.outcome = "pass";
} catch (e) {
  report.outcome = "failure";
  report.failure = e.message;
  process.exitCode = 1;
  await page
    ?.screenshot({ path: out + "/failure.png", fullPage: true })
    .catch(() => {});
} finally {
  report.metrics = relay?.metrics;
  report.finished = new Date().toISOString();
  await save();
  console.log(JSON.stringify(report));
  await browser?.close();
  await relay?.close();
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.kill();
    await exited;
  }
  await rm(path.join(out, "private-generated-recovery.json"), { force: true });
  await writeFile(out + "/worker.log", processLog.join(""));
}
