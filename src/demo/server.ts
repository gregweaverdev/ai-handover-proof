import http from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";

export type DemoMode = "faulty" | "hardened";

interface Note {
  id: string;
  owner: string;
  title: string;
  body: string;
}

interface User {
  id: string;
  email: string;
  password: string;
}

export const DEMO_USERS = {
  userA: { email: "alice@example.test", password: "alice-demo-password" },
  userB: { email: "bob@example.test", password: "bob-demo-password" },
};

export const ALICE_MARKER = "ALICE-PRIVATE-NOTE-7Q2";
export const BOB_MARKER = "BOB-PRIVATE-NOTE-4K8";

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><title>${esc(title)} | Northgate Notes</title>
<style>body{font-family:Georgia,serif;max-width:720px;margin:40px auto;color:#1d2433}input,textarea{display:block;margin:6px 0 12px;padding:6px;width:320px}button{padding:6px 14px}.note{border:1px solid #ccd;padding:12px;margin:10px 0}</style>
</head><body><h1>Northgate Notes</h1>${body}</body></html>`;
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  const type = req.headers["content-type"] ?? "";
  if (type.includes("application/json")) {
    try {
      const parsed = JSON.parse(raw || "{}");
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) out[k] = String(v ?? "");
      return out;
    } catch {
      return {};
    }
  }
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
  return out;
}

function cookies(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * A small multi-tenant notes workspace that behaves like a typical AI-built SaaS app.
 * In "faulty" mode three realistic access-control faults are planted.
 * In "hardened" mode all three are fixed. All data is held in memory.
 */
export function createDemoServer(mode: DemoMode): http.Server {
  const faulty = mode === "faulty";
  const users: User[] = [
    { id: "user-a", ...DEMO_USERS.userA },
    { id: "user-b", ...DEMO_USERS.userB },
  ];
  const notes = new Map<string, Note>();
  const sessions = new Map<string, string>();
  const invites = new Set(["NORTHGATE-INVITE-2027"]);

  function reset() {
    notes.clear();
    notes.set("note-a1", { id: "note-a1", owner: "user-a", title: "Alice private note", body: `Board pack draft. ${ALICE_MARKER}` });
    notes.set("note-b1", { id: "note-b1", owner: "user-b", title: "Bob private note", body: `Supplier list. ${BOB_MARKER}` });
  }
  reset();

  function currentUser(req: http.IncomingMessage): User | undefined {
    const sid = cookies(req)["nn_session"];
    const uid = sid ? sessions.get(sid) : undefined;
    return users.find((u) => u.id === uid);
  }

  function json(res: http.ServerResponse, status: number, data: unknown) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  }

  function html(res: http.ServerResponse, status: number, body: string) {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
    res.end(body);
  }

  function redirect(res: http.ServerResponse, to: string, cookie?: string) {
    const headers: Record<string, string> = { location: to };
    if (cookie) headers["set-cookie"] = cookie;
    res.writeHead(303, headers);
    res.end();
  }

  function wantsJson(req: http.IncomingMessage) {
    return (req.headers["content-type"] ?? "").includes("application/json");
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const user = currentUser(req);

    if (path === "/__reset" && method === "POST") {
      reset();
      return json(res, 200, { ok: true });
    }

    if (path === "/" ) return redirect(res, user ? "/workspace" : "/login");

    if (path === "/login" && method === "GET") {
      return html(res, 200, page("Sign in", `<h2>Sign in</h2><form method="post" action="/login">
<label>Email<input name="email" type="email"></label>
<label>Password<input name="password" type="password"></label>
<button type="submit">Sign in</button></form><p><a href="/signup">Create an account</a></p>`));
    }

    if (path === "/login" && method === "POST") {
      const body = await readBody(req);
      const found = users.find((u) => u.email === body.email && u.password === body.password);
      if (!found) return html(res, 401, page("Sign in", "<p>Those details were not recognised.</p>"));
      const sid = randomBytes(16).toString("hex");
      sessions.set(sid, found.id);
      return redirect(res, "/workspace", `nn_session=${sid}; Path=/; HttpOnly; SameSite=Lax`);
    }

    if (path === "/workspace" && method === "GET") {
      // Fault B2: the workspace renders every note to anyone, signed in or not.
      if (!user && !faulty) return redirect(res, "/login");
      const visible = faulty ? [...notes.values()] : [...notes.values()].filter((n) => n.owner === user!.id);
      const list = visible.map((n) => `<div class="note"><a href="/notes/${n.id}">${esc(n.title)}</a><p>${esc(n.body)}</p></div>`).join("");
      return html(res, 200, page("Workspace", `<h2>Workspace</h2>${list || "<p>No notes yet.</p>"}`));
    }

    const notePage = path.match(/^\/notes\/([\w-]+)$/);
    if (notePage && method === "GET") {
      if (!user && !faulty) return redirect(res, "/login");
      const note = notes.get(notePage[1]);
      if (!note) return html(res, 404, page("Not found", "<p>That note could not be found.</p>"));
      // Fault B1: any signed-in user may open, edit and delete any other user's note.
      if (!faulty && note.owner !== user!.id) return html(res, 404, page("Not found", "<p>That note could not be found.</p>"));
      return html(res, 200, page(note.title, `<h2>${esc(note.title)}</h2><p data-note-body>${esc(note.body)}</p>
<form method="post" action="/notes/${note.id}/edit"><textarea name="body">${esc(note.body)}</textarea><button type="submit" name="save" value="1">Save</button></form>
<form method="post" action="/notes/${note.id}/delete"><button type="submit" name="delete" value="1">Delete</button></form>`));
    }

    const noteEdit = path.match(/^\/notes\/([\w-]+)\/(edit|delete)$/);
    if (noteEdit && method === "POST") {
      if (!user && !faulty) return redirect(res, "/login");
      const note = notes.get(noteEdit[1]);
      if (!note) return html(res, 404, page("Not found", "<p>That note could not be found.</p>"));
      if (!faulty && (!user || note.owner !== user.id)) return html(res, 403, page("Not allowed", "<p>You cannot change this note.</p>"));
      if (noteEdit[2] === "delete") {
        notes.delete(note.id);
        return redirect(res, "/workspace");
      }
      const body = await readBody(req);
      note.body = body.body ?? note.body;
      return redirect(res, `/notes/${note.id}`);
    }

    if (path === "/api/workspace" && method === "GET") {
      if (!user && !faulty) return json(res, 401, { error: "Sign in required" });
      const visible = faulty ? [...notes.values()] : [...notes.values()].filter((n) => n.owner === user!.id);
      return json(res, 200, { notes: visible });
    }

    const noteApi = path.match(/^\/api\/notes\/([\w-]+)$/);
    if (noteApi) {
      if (!user && !faulty) return json(res, 401, { error: "Sign in required" });
      const note = notes.get(noteApi[1]);
      if (!note) return json(res, 404, { error: "Not found" });
      if (!faulty && note.owner !== user!.id) return json(res, 404, { error: "Not found" });
      if (method === "GET") return json(res, 200, { note });
      if (method === "PATCH") {
        const body = await readBody(req);
        if (typeof body.body === "string") note.body = body.body;
        return json(res, 200, { note });
      }
      if (method === "DELETE") {
        notes.delete(note.id);
        return json(res, 200, { deleted: true });
      }
      return json(res, 405, { error: "Method not allowed" });
    }

    if (path === "/signup" && method === "GET") {
      return html(res, 200, page("Join", `<h2>Join Northgate Notes</h2><p>Northgate Notes is invite-only.</p>
<form method="post" action="/signup">
<label>Email<input name="email" type="email"></label>
<label>Password<input name="password" type="password"></label>
<label>Invite code<input name="invite" type="text"></label>
<button type="submit">Create account</button></form><p data-signup-result></p>`));
    }

    if ((path === "/signup" && method === "POST") || (path === "/api/signup" && method === "POST")) {
      const body = await readBody(req);
      const api = path === "/api/signup" || wantsJson(req);
      if (!body.email || !body.password) {
        return api ? json(res, 400, { error: "Email and password are required" }) : html(res, 400, page("Join", "<p data-signup-result>Email and password are required.</p>"));
      }
      // Fault B3: the invite-only gate is shown on the form but never enforced.
      const invited = invites.has(body.invite ?? "");
      if (!faulty && !invited) {
        return api
          ? json(res, 403, { error: "A valid invite code is required" })
          : html(res, 403, page("Join", "<p data-signup-result>A valid invite code is required.</p>"));
      }
      if (users.some((u) => u.email === body.email)) {
        return api ? json(res, 409, { error: "Account exists" }) : html(res, 409, page("Join", "<p data-signup-result>Account exists.</p>"));
      }
      users.push({ id: `user-${users.length + 1}-${randomBytes(3).toString("hex")}`, email: body.email, password: body.password });
      return api
        ? json(res, 201, { created: true })
        : html(res, 201, page("Join", "<p data-signup-result>Account created. You can now sign in.</p>"));
    }

    return html(res, 404, page("Not found", "<p>Page not found.</p>"));
  });
}

export async function startDemoServer(mode: DemoMode, port = 0): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createDemoServer(mode);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
