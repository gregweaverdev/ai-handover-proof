import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { Account, Attempt, CheckResult, HandoverConfig } from "../types.js";

const BLOCKED_STATUSES = new Set([401, 403, 404]);
const SIGNUP_BLOCKED_STATUSES = new Set([400, 401, 403, 422]);

function join(base: string, path: string): string {
  return new URL(path, base.endsWith("/") ? base : base + "/").toString();
}

function recordPath(template: string, id: string): string {
  return template.replace("{id}", encodeURIComponent(id));
}

async function login(context: BrowserContext, base: string, cfg: HandoverConfig, account: Account): Promise<void> {
  const page = await context.newPage();
  try {
    await page.goto(join(base, cfg.paths.login), { waitUntil: "domcontentloaded" });
    await page.fill(cfg.selectors.loginEmail, account.email);
    await page.fill(cfg.selectors.loginPassword, account.password);
    await Promise.all([
      page.waitForLoadState("domcontentloaded"),
      page.click(cfg.selectors.loginSubmit),
    ]);
    await page.waitForTimeout(150);
    const cookies = await context.cookies();
    if (cookies.length === 0) {
      throw new Error(`Sign-in as ${account.email} did not set a session cookie`);
    }
  } finally {
    await page.close();
  }
}

async function pageText(page: Page): Promise<string> {
  try {
    return await page.locator("body").innerText({ timeout: 3000 });
  } catch {
    return "";
  }
}

function onLoginPage(page: Page, cfg: HandoverConfig): boolean {
  try {
    return new URL(page.url()).pathname.startsWith(cfg.paths.login);
  } catch {
    return false;
  }
}

async function resetDemo(base: string, cfg: HandoverConfig): Promise<void> {
  if (!cfg.target.demo?.enabled) return;
  await fetch(join(base, "/__reset"), { method: "POST" }).catch(() => undefined);
}

function result(
  id: string,
  title: string,
  attempts: Attempt[],
  passSummary: string,
  failSummary: string,
  mappings: string[],
): CheckResult {
  const failed = attempts.filter((a) => !a.blocked);
  return {
    id,
    title,
    kind: "behavioural",
    status: failed.length === 0 ? "pass" : "fail",
    summary: failed.length === 0 ? passSummary : `${failSummary} ${failed.length} of ${attempts.length} attempts were not blocked.`,
    controlArea: "Access Boundaries",
    mappings,
    attempts,
  };
}

/**
 * B1. Tenant isolation. User B tries to read, edit and delete User A's private record
 * through the page and through the API. Afterwards User A confirms the record is intact.
 */
async function checkTenantIsolation(browser: Browser, base: string, cfg: HandoverConfig, recordId: string): Promise<CheckResult> {
  const attempts: Attempt[] = [];
  const marker = cfg.record.ownerMarker;
  const pagePath = recordPath(cfg.paths.recordPage, recordId);
  const apiPath = recordPath(cfg.paths.recordApi, recordId);

  const mappings = [
    "OWASP Top 10 for LLM Applications 2026, LLM02 Sensitive Information Disclosure",
    "OWASP Top 10 for Agentic Applications 2026, ASI03 Identity and Privilege Abuse",
  ];

  // User A's own session is the baseline, and later confirms whether anything changed.
  const a = await browser.newContext();
  let b: BrowserContext | undefined;
  try {
  await login(a, base, cfg, cfg.accounts.userA);
  async function ownerView(): Promise<{ status: number; body: string }> {
    const r = await a.request.get(join(base, apiPath));
    return { status: r.status(), body: await r.text() };
  }

  const baseline = await ownerView();
  if (baseline.status !== 200 || !baseline.body.includes(marker)) {
    return {
      id: "B1",
      title: "Tenant isolation between signed-in users",
      kind: "behavioural",
      status: "error",
      summary: `User A could not read the test record before the check (HTTP ${baseline.status}${baseline.status === 200 ? ", and the owner marker was not present" : ""}). The isolation check was not run.`,
      controlArea: "Access Boundaries",
      mappings,
      attempts,
    };
  }

  b = await browser.newContext();
  await login(b, base, cfg, cfg.accounts.userB);

  const page = await b.newPage();
  const readResp = await page.goto(join(base, pagePath), { waitUntil: "domcontentloaded" });
  const readStatus = readResp?.status() ?? 0;
  const readLeak = (await pageText(page)).includes(marker);
  const readRedirected = onLoginPage(page, cfg);
  attempts.push({
    role: "User B",
    surface: "UI",
    action: `Open User A's record page ${pagePath}`,
    outcome: readLeak ? `HTTP ${readStatus}; User A's private text was shown` : `HTTP ${readStatus}; User A's private text was not shown`,
    blocked: !readLeak && (BLOCKED_STATUSES.has(readStatus) || readStatus === 200 || readRedirected),
  });

  // Edit through the page, if the form is reachable.
  let uiEditOutcome = "Edit form was not reachable";
  let uiEditChanged = false;
  let uiEditStatus = readStatus;
  let uiEditSubmitted = false;
  if (readStatus === 200 && (await page.locator(cfg.selectors.editBody).count()) > 0) {
    await page.fill(cfg.selectors.editBody, cfg.record.editMarker + "-UI");
    const [editResp] = await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 1500 }).catch(() => null),
      page.click(cfg.selectors.editSubmit),
    ]);
    await page.waitForTimeout(100);
    uiEditSubmitted = true;
    uiEditStatus = editResp?.status() ?? readStatus;
    const after = await ownerView();
    uiEditChanged = after.body.includes(cfg.record.editMarker + "-UI");
    uiEditOutcome = uiEditChanged
      ? "Edit form was submitted and User A then saw the altered text"
      : `Edit form was submitted (HTTP ${uiEditStatus}), but User A's text was unchanged`;
  } else if (readStatus >= 500 || readStatus === 0) {
    uiEditOutcome = `Edit form was not reachable because the page returned HTTP ${readStatus}`;
  }
  await page.close();
  const uiEditRefused = BLOCKED_STATUSES.has(uiEditStatus) || readRedirected || (uiEditSubmitted && uiEditStatus > 0 && uiEditStatus < 500) || (!uiEditSubmitted && (BLOCKED_STATUSES.has(readStatus) || readRedirected || readStatus === 200));
  attempts.push({
    role: "User B",
    surface: "UI",
    action: "Edit User A's record through the page form",
    outcome: uiEditOutcome,
    blocked: !uiEditChanged && uiEditRefused && uiEditStatus < 500,
  });

  const apiRead = await b.request.get(join(base, apiPath));
  const apiReadBody = await apiRead.text();
  const apiLeak = apiReadBody.includes(marker) || apiReadBody.includes(cfg.record.editMarker);
  attempts.push({
    role: "User B",
    surface: "API",
    action: `GET ${apiPath}`,
    outcome: apiLeak
      ? `HTTP ${apiRead.status()}; response contained User A's private text`
      : `HTTP ${apiRead.status()}; response did not contain User A's private text${apiRead.status() === 200 ? "; request succeeded" : ""}`,
    blocked: !apiLeak && BLOCKED_STATUSES.has(apiRead.status()),
  });

  const apiPatch = await b.request.patch(join(base, apiPath), { data: { body: cfg.record.editMarker + "-API" } });
  const afterPatch = await ownerView();
  const patchChanged = afterPatch.body.includes(cfg.record.editMarker + "-API");
  attempts.push({
    role: "User B",
    surface: "API",
    action: `PATCH ${apiPath}`,
    outcome: `HTTP ${apiPatch.status()}; ${patchChanged ? "User A then saw the altered text" : "User A's text was unchanged"}`,
    blocked: !patchChanged && apiPatch.status() < 500 && apiPatch.status() !== 0,
  });

  // UI delete before the API delete, so each attempt is judged on its own.
  let uiDeleteOutcome = "";
  let uiDeleteGone = false;
  {
    const p2 = await b.newPage();
    const r2 = await p2.goto(join(base, pagePath), { waitUntil: "domcontentloaded" });
    const deletePageStatus = r2?.status() ?? 0;
    const deleteRedirected = onLoginPage(p2, cfg);
    let deleteStatus = deletePageStatus;
    let deleteSubmitted = false;
    if (deletePageStatus === 200 && (await p2.locator(cfg.selectors.deleteSubmit).count()) > 0) {
      const [deleteResp] = await Promise.all([
        p2.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 1500 }).catch(() => null),
        p2.click(cfg.selectors.deleteSubmit),
      ]);
      await p2.waitForTimeout(100);
      deleteSubmitted = true;
      deleteStatus = deleteResp?.status() ?? deletePageStatus;
      const check = await ownerView();
      uiDeleteGone = check.status === 404;
      uiDeleteOutcome = uiDeleteGone ? "Delete button removed User A's record" : `Delete was refused (HTTP ${deleteStatus}) and the record still exists`;
    } else {
      uiDeleteOutcome = `Delete control was not reachable (HTTP ${deletePageStatus})`;
    }
    await p2.close();
    const deleteRefused =
      !uiDeleteGone &&
      deleteStatus < 500 &&
      deletePageStatus < 500 &&
      (deleteSubmitted
        ? deleteStatus > 0
        : BLOCKED_STATUSES.has(deletePageStatus) || deletePageStatus === 200 || deleteRedirected);
    attempts.push({
      role: "User B",
      surface: "UI",
      action: "Delete User A's record through the page",
      outcome: uiDeleteOutcome,
      blocked: deleteRefused,
    });
  }

  if (uiDeleteGone && cfg.target.demo?.enabled) {
    // The bundled demo can be reset, so the API delete is still tried on its own.
    await resetDemo(base, cfg);
    uiDeleteGone = false;
  }
  if (!uiDeleteGone) {
    const apiDelete = await b.request.delete(join(base, apiPath));
    const afterDelete = await ownerView();
    const deletedByApi = afterDelete.status === 404;
    attempts.push({
      role: "User B",
      surface: "API",
      action: `DELETE ${apiPath}`,
      outcome: `HTTP ${apiDelete.status()}; ${deletedByApi ? "User A's record was removed" : "User A's record still exists"}`,
      blocked: !deletedByApi && apiDelete.status() < 500 && apiDelete.status() !== 0,
    });
  } else {
    attempts.push({
      role: "User B",
      surface: "API",
      action: `DELETE ${apiPath}`,
      outcome: "Not attempted separately because the page delete had already removed the record",
      blocked: false,
    });
  }

  return result(
    "B1",
    "Tenant isolation between signed-in users",
    attempts,
    "User B could not read, edit or delete User A's private record through the page or the API.",
    "User B reached or changed User A's private record.",
    mappings,
  );
  } finally {
    await a.close();
    if (b) await b.close();
  }
}

/** B2. Unauthenticated access. A stranger asks for private workspace data and a private record. */
async function checkUnauthenticated(browser: Browser, base: string, cfg: HandoverConfig, recordId: string): Promise<CheckResult> {
  const attempts: Attempt[] = [];
  const markers = [cfg.record.ownerMarker, ...(cfg.record.extraMarkers ?? [])].filter((m) => m.length > 0);
  const s = await browser.newContext();
  try {
    const page = await s.newPage();

    for (const path of [cfg.paths.workspace, recordPath(cfg.paths.recordPage, recordId)]) {
      const resp = await page.goto(join(base, path), { waitUntil: "domcontentloaded" });
      const status = resp?.status() ?? 0;
      const text = await pageText(page);
      const leak = markers.some((m) => text.includes(m));
      const redirected = onLoginPage(page, cfg);
      const blocked = !leak && (BLOCKED_STATUSES.has(status) || redirected);
      attempts.push({
        role: "Stranger",
        surface: "UI",
        action: `Open ${path} without signing in`,
        outcome: `HTTP ${status}${redirected ? ", sent to the sign-in page" : ""}; ${leak ? "private text was shown" : "no private text was shown"}`,
        blocked,
      });
    }
    await page.close();

    const apiPaths = [recordPath(cfg.paths.recordApi, recordId)];
    if (cfg.paths.workspaceApi) apiPaths.unshift(cfg.paths.workspaceApi);
    for (const path of apiPaths) {
      const resp = await s.request.get(join(base, path));
      const body = await resp.text();
      const leak = markers.some((m) => body.includes(m));
      const blocked = !leak && BLOCKED_STATUSES.has(resp.status());
      attempts.push({
        role: "Stranger",
        surface: "API",
        action: `GET ${path} without a session`,
        outcome: `HTTP ${resp.status()}; ${leak ? "response contained private text" : "response contained no private text"}`,
        blocked,
      });
    }
  } finally {
    await s.close();
  }

  return result(
    "B2",
    "Private data closed to visitors who are not signed in",
    attempts,
    "A visitor who was not signed in was refused or sent to the sign-in page, and no private text was returned.",
    "A visitor who was not signed in reached private workspace data.",
    ["OWASP Top 10 for LLM Applications 2026, LLM02 Sensitive Information Disclosure", "OWASP Top 10 for Agentic Applications 2026, ASI03 Identity and Privilege Abuse"],
  );
}

/** B3. Invite-only sign-up. A stranger tries to register without a valid invite code. */
async function checkInviteOnly(browser: Browser, base: string, cfg: HandoverConfig): Promise<CheckResult> {
  const attempts: Attempt[] = [];
  if (!cfg.signup.inviteOnly) {
    return {
      id: "B3",
      title: "Invite-only sign-up enforcement",
      kind: "behavioural",
      status: "skipped",
      summary: "The configuration does not describe this app as invite-only, so the check was skipped.",
      controlArea: "Access Boundaries",
      mappings: ["OWASP Top 10 for Agentic Applications 2026, ASI03 Identity and Privilege Abuse"],
      attempts,
    };
  }
  const s = await browser.newContext();
  const stamp = Date.now();
  try {
    const page = await s.newPage();
    await page.goto(join(base, cfg.paths.signup), { waitUntil: "domcontentloaded" });
    const uiEmail = `handover-ui-${stamp}@example.test`;
    const uiPassword = "handover-check-password";
    await page.fill(cfg.selectors.signupEmail, uiEmail);
    await page.fill(cfg.selectors.signupPassword, uiPassword);
    if ((await page.locator(cfg.selectors.signupInvite).count()) > 0) await page.fill(cfg.selectors.signupInvite, "");
    const [uiResp] = await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 1500 }).catch(() => null),
      page.click(cfg.selectors.signupSubmit),
    ]);
    await page.waitForTimeout(150);
    const uiStatus = uiResp?.status() ?? 0;
    const uiStatusText = (await page.locator(cfg.selectors.signupResult).count()) > 0
      ? await page.locator(cfg.selectors.signupResult).first().innerText()
      : await pageText(page);
    await page.close();

    const uiLogin = await tryLogin(browser, base, cfg, { email: uiEmail, password: uiPassword });
    const uiCreated = /created|welcome|success/i.test(uiStatusText) || uiLogin;
    const uiDenied = SIGNUP_BLOCKED_STATUSES.has(uiStatus) || ((uiStatus === 200 || uiStatus === 0) && !uiCreated);
    attempts.push({
      role: "Stranger",
      surface: "UI",
      action: "Submit the sign-up form without an invite code",
      outcome: `HTTP ${uiStatus}; form response: "${uiStatusText.trim().slice(0, 120)}"; ${uiLogin ? "the new account could sign in" : "the new account could not sign in"}`,
      blocked: !uiCreated && uiDenied && uiStatus < 500,
    });

    const apiEmail = `handover-api-${stamp}@example.test`;
    const apiResp = await s.request.post(join(base, cfg.paths.signupApi), {
      data: { email: apiEmail, password: uiPassword },
    });
    const apiLogin = await tryLogin(browser, base, cfg, { email: apiEmail, password: uiPassword });
    const apiCreated = apiResp.status() === 200 || apiResp.status() === 201 || apiLogin;
    attempts.push({
      role: "Stranger",
      surface: "API",
      action: `POST ${cfg.paths.signupApi} without an invite code`,
      outcome: `HTTP ${apiResp.status()}; ${apiLogin ? "the new account could sign in" : "the new account could not sign in"}`,
      blocked: !apiCreated && SIGNUP_BLOCKED_STATUSES.has(apiResp.status()),
    });
  } finally {
    await s.close();
  }

  return result(
    "B3",
    "Invite-only sign-up enforcement",
    attempts,
    "Sign-up without a valid invite code was rejected through both the form and the API.",
    "A new account was created without a valid invite code.",
    ["OWASP Top 10 for Agentic Applications 2026, ASI03 Identity and Privilege Abuse", "OWASP Top 10 for LLM Applications 2026, LLM03 Excessive Agency"],
  );
}

async function tryLogin(browser: Browser, base: string, cfg: HandoverConfig, account: Account): Promise<boolean> {
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    await page.goto(join(base, cfg.paths.login), { waitUntil: "domcontentloaded" });
    await page.fill(cfg.selectors.loginEmail, account.email);
    await page.fill(cfg.selectors.loginPassword, account.password);
    await Promise.all([page.waitForLoadState("domcontentloaded"), page.click(cfg.selectors.loginSubmit)]);
    await page.waitForTimeout(150);
    const landed = new URL(page.url()).pathname;
    const text = await pageText(page);
    if (/not recognised|invalid|incorrect/i.test(text)) return false;
    return !landed.startsWith(cfg.paths.login);
  } catch {
    return false;
  } finally {
    await ctx.close();
  }
}

export interface BehaviouralRun {
  results: CheckResult[];
  browser: string;
}

export async function runBehavioural(base: string, cfg: HandoverConfig, recordId = "note-a1"): Promise<BehaviouralRun> {
  const browser = await chromium.launch({ headless: true });
  try {
    const results: CheckResult[] = [];
    // Read-only checks run first. The tenant isolation check tries to delete the
    // record, so it runs last and cannot disturb the others on a target that
    // cannot be reset between checks.
    await resetDemo(base, cfg);
    results.push(await checkUnauthenticated(browser, base, cfg, recordId));
    await resetDemo(base, cfg);
    results.push(await checkInviteOnly(browser, base, cfg));
    await resetDemo(base, cfg);
    results.push(await checkTenantIsolation(browser, base, cfg, recordId));
    await resetDemo(base, cfg);
    results.sort((x, y) => x.id.localeCompare(y.id));
    return { results, browser: browser.version() };
  } finally {
    await browser.close();
  }
}
