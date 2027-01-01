import { expect, test, type Locator, type Page } from "@playwright/test";
import type { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

let api: TestApiClient;
let created: string[] = [];

test.beforeEach(async () => {
  api = await createTestApi();
  created = [];
});

test.afterEach(async () => {
  // Issues created through the page are unknown to the client's own cleanup.
  for (const id of created) await api.deleteIssue(id);
  await api.cleanup();
});

const cardOf = (page: Page, title: string) => page.locator("[data-work-card]").filter({ hasText: title });

async function center(locator: Locator) {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Cards ease into place; measure only once this one rests. */
async function settled(locator: Locator) {
  let last = "";
  await expect
    .poll(async () => {
      const before = last;
      last = JSON.stringify(await locator.boundingBox());
      return last === before;
    }, { intervals: [250] })
    .toBe(true);
}

test("creates a task, stops and resumes its run, and pulls out a sub-issue", async ({ page }) => {
  const stamp = Date.now();
  const agent = await api.createAgent(`Tree agent ${stamp}`);
  const slug = await loginAsDefault(page);
  await page.goto(`/${slug}/work`, { waitUntil: "domcontentloaded" });

  const title = `Repair the login page ${stamp}`;
  await expect(page.getByRole("combobox", { name: "Who does it" })).toContainText(agent.name);
  await page.getByRole("textbox", { name: /^What needs doing/ }).fill(title);
  await page.getByRole("button", { name: "Create", exact: true }).click();

  const card = cardOf(page, title);
  await expect(card).toBeVisible();
  created.push((await card.getAttribute("data-work-card"))!);

  // Nothing picks up the seeded runtime's tasks, so the run stays queued.
  await expect(card).toHaveAttribute("data-state", "queued");
  await card.getByRole("button", { name: "Stop", exact: true }).click();
  await page.getByRole("button", { name: "Stop run" }).click();
  await expect(card).toHaveAttribute("data-state", "stopped");
  await card.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(card).toHaveAttribute("data-state", "queued");

  await settled(card);
  const port = await center(page.getByRole("button", { name: `Add a sub-issue to ${title}` }));
  await page.mouse.move(port.x, port.y);
  await page.mouse.down();
  await page.mouse.move(port.x + 60, port.y + 90, { steps: 5 });
  await page.mouse.up();
  const child = `Write the tests ${stamp}`;
  await page.getByRole("dialog").getByRole("textbox").fill(child);
  await page.keyboard.press("Enter");
  const childCard = cardOf(page, child);
  await expect(childCard).toBeVisible();
  const childId = (await childCard.getAttribute("data-work-card"))!;
  created.unshift(childId);
  expect(await api.getIssue(childId)).toMatchObject({ parent_issue_id: created[1] });
});

test("opens a task in place, keeps where it was dragged, and opens its chat", async ({ page }) => {
  const stamp = Date.now();
  const parent = await api.createIssue(`Tree parent ${stamp}`);
  const child = await api.createIssue(`Tree child ${stamp}`, { parent_issue_id: parent.id });
  const slug = await loginAsDefault(page);
  await page.goto(`/${slug}/work`, { waitUntil: "domcontentloaded" });

  const card = page.locator(`[data-work-card="${parent.id}"]`);
  const childCard = page.locator(`[data-work-card="${child.id}"]`);
  // One card on the tree, with its parts inside.
  await expect(card).toContainText("Done 0 of 1");
  await expect(childCard).toBeHidden();
  await settled(card);
  await card.getByRole("button", { name: parent.title, exact: true }).click();
  await expect(childCard).toBeVisible();
  const gap = async () => {
    const [a, b] = [await center(card), await center(childCard)];
    return { x: Math.round(b.x - a.x), y: Math.round(b.y - a.y) };
  };
  await settled(childCard);
  const together = await gap();

  const start = await center(card.getByRole("button", { name: parent.title, exact: true }));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 120, start.y + 40, { steps: 6 });
  await page.mouse.up();
  // The sub-issue travels with the frame it is in.
  await expect.poll(gap).toEqual(together);
  await expect.poll(() => page.evaluate(() => JSON.stringify({ ...localStorage }))).toContain(parent.id);

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "Tidy up" })).toBeVisible();
  await settled(card);

  await card.getByRole("button", { name: parent.title, exact: true }).click();
  await expect(childCard).toBeVisible();
  await settled(card);
  await card.getByRole("button", { name: parent.title, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`issue=${parent.identifier}`));
  await expect(page.getByRole("button", { name: "Full screen" })).toBeVisible();
  await page.getByRole("button", { name: "Close the chat" }).click();
  await expect(page).not.toHaveURL(/issue=/);
  await page.getByRole("button", { name: `Collapse ${parent.title}` }).click();
  await expect(childCard).toBeHidden();
});

test("says why a pull request cannot be merged, and releases what is merged", async ({ page }) => {
  const stamp = Date.now();
  const open = await api.createIssue(`Not mergeable ${stamp}`, { status: "in_review" });
  const merged = await api.createIssue(`Already merged ${stamp}`);
  const pull = await api.seedPullRequest(open.id, `Open change ${stamp}`, "open");
  const shipped = await api.seedPullRequest(merged.id, `Merged change ${stamp}`, "merged");
  const slug = await loginAsDefault(page);
  await page.goto(`/${slug}/work`, { waitUntil: "domcontentloaded" });

  // No GitHub App covers the repository: the reason is shown and there is nothing to confirm.
  const card = page.locator(`[data-work-card="${open.id}"]`);
  await expect(card).toBeVisible();
  await settled(card);
  await card.getByRole("button", { name: "Merge", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(`#${pull.number}`);
  await expect(dialog).toContainText("The GitHub App of this workspace does not cover e2e-example/app");
  await expect(dialog.getByRole("button", { name: "Merge", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const name = `Release ${stamp}`;
  await page.locator("[data-work-release=next]").click();
  await expect(dialog.getByRole("link", { name: new RegExp(`#${shipped.number}`) })).toBeVisible();
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: /^Release: / }).click();
  await expect(dialog).toHaveCount(0);

  await page.reload({ waitUntil: "domcontentloaded" });
  const last = page.locator("[data-work-release=last]");
  await expect(last).toContainText(name);
  await last.click();
  await expect(page).toHaveURL(/release=/);
  await expect(page.getByRole("region", { name: `The past: how ${name} was made` })).toBeVisible();
  const old = page.locator(`[data-work-card="${merged.id}"]`);
  await expect(old).toBeVisible();
  await expect(page.locator(`[data-work-card="${open.id}"]`)).toHaveCount(0);
  await settled(old);
  await old.getByRole("button", { name: merged.title, exact: true }).click();
  await expect(page.getByRole("link", { name: new RegExp(`#${shipped.number}`) })).toBeVisible();
  await page.getByRole("button", { name: "Back to now" }).click();
  await expect(page.locator(`[data-work-card="${open.id}"]`)).toBeVisible();
});

test("combines by pulling a line, and shows a shared pull request", async ({ page }) => {
  const stamp = Date.now();
  const first = await api.createIssue(`First half ${stamp}`, { status: "in_review" });
  const second = await api.createIssue(`Second half ${stamp}`, { status: "in_review" });
  const pulls = [
    await api.seedPullRequest(first.id, `First change ${stamp}`, "open"),
    await api.seedPullRequest(second.id, `Second change ${stamp}`, "open"),
  ];
  const slug = await loginAsDefault(page);
  await page.goto(`/${slug}/work`, { waitUntil: "domcontentloaded" });

  const card = page.locator(`[data-work-card="${first.id}"]`);
  const other = page.locator(`[data-work-card="${second.id}"]`);
  const shared = page.locator("[data-work-shared]");
  await expect(other).toBeVisible();
  await expect(shared).toHaveCount(0);
  await settled(other);
  const port = await center(card.getByRole("button", { name: `Add a sub-issue to ${first.title}` }));
  const target = await center(other);
  await page.mouse.move(port.x, port.y);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, { steps: 6 });
  await page.mouse.up();

  // It names what it combines. No GitHub App covers the repository, so nothing is made.
  const dialog = page.getByRole("dialog");
  for (const pull of pulls) await expect(dialog).toContainText(`#${pull.number}`);
  await dialog.getByRole("button", { name: "Combine", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("The GitHub App of this workspace does not cover e2e-example/app");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(shared).toHaveCount(0);

  const made = await api.seedSharedPullRequest(pulls, `Combine ${stamp}`);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(shared).toContainText(`Shared PR #${made.number}`);
  await expect(shared).toContainText(first.title);
  await expect(shared).toContainText(second.title);
  // Its parts are merged with it, not on their own.
  await expect(card.getByRole("button", { name: "Merge", exact: true })).toHaveCount(0);
  await settled(shared);
  await shared.getByRole("button", { name: "Split", exact: true }).click();
  await expect(dialog).toContainText(`#${made.number}`);
  await dialog.getByRole("button", { name: "Split", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("The GitHub App of this workspace does not cover e2e-example/app");
  await page.keyboard.press("Escape");
  await expect(shared).toHaveCount(1);
});

test("starts a proposed sub-issue only when a person accepts it", async ({ page }) => {
  const stamp = Date.now();
  const parent = await api.createIssue(`Large task ${stamp}`);
  const parts = [];
  for (const name of ["First part", "Second part", "Third part"]) {
    const part = await api.createIssue(`${name} ${stamp}`, { parent_issue_id: parent.id, status: "backlog" });
    await api.setIssueMetadata(part.id, "proposal", true);
    parts.push(part);
  }
  const slug = await loginAsDefault(page);
  await page.goto(`/${slug}/work`, { waitUntil: "domcontentloaded" });

  const at = (id: string) => page.locator(`[data-work-card="${id}"]`);
  const [first, second, third] = parts.map((part) => part.id) as [string, string, string];
  await settled(at(parent.id));
  await at(parent.id).getByRole("button", { name: parent.title, exact: true }).click();
  await expect(at(third)).toBeVisible();
  await settled(at(third));
  await expect(at(first)).toContainText("Proposal");
  await at(first).getByRole("button", { name: "Remove", exact: true }).click();
  await expect(at(first)).toHaveCount(0);
  await expect.poll(async () => (await api.getIssue(first)).status).toBe("cancelled");
  expect((await api.getIssue(second)).status).toBe("backlog");

  await at(parent.id).getByRole("button", { name: "Accept all: 2" }).click();
  for (const id of [second, third]) await expect.poll(async () => (await api.getIssue(id)).status).toBe("todo");
  await expect(at(second)).not.toContainText("Proposal");
});
