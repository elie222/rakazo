import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isPromise } from "node:util/types";

const reproductionVerdicts = new Set(["[benny:bug]", "[benny:performance]"]);

export function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Local-only jobs may be repeated after a crash. A stale worker cannot commit its proof.
export function openJournal(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL, state TEXT NOT NULL,
      owner TEXT, expires INTEGER, evidence TEXT
    ) STRICT`);
  const insert = db.prepare(`INSERT INTO reports (id,binding,state,owner,expires)
    VALUES (?,?,'running',?,?)
    ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, expires=excluded.expires
    WHERE reports.state='running' AND reports.expires<=? AND reports.binding=excluded.binding`);
  const finish = db.prepare(`UPDATE reports SET state=?,evidence=?,owner=NULL,expires=NULL
    WHERE id=? AND owner=? AND expires>?`);
  const existing = db.prepare("SELECT binding,state,expires FROM reports WHERE id=?");
  return {
    get: (id) => existing.get(id),
    claim(id, binding, now) {
      const owner = randomUUID();
      if (!insert.run(id, binding, owner, now + 300_000, now).changes) return;
      return (state, evidence, time) =>
        finish.run(state, evidence ?? null, id, owner, time).changes === 1;
    },
    close: () => db.close(),
  };
}

function decision(report, snapshot) {
  if (
    snapshot?.complete !== true ||
    snapshot.root !== report.root ||
    snapshot.author !== report.sender ||
    snapshot.text !== report.text ||
    snapshot.changed !== false ||
    !Array.isArray(snapshot.replies) ||
    snapshot.replies.length !== 1
  )
    return "hold";
  const [reply] = snapshot.replies;
  if (
    reply?.trusted !== true ||
    reply.changed !== false ||
    reply.root !== report.root ||
    reply.receipt !== report.receipt ||
    reply.text !== report.body
  )
    return "hold";
  if (reply.text === "[benny:other]") return "stop";
  if (reproductionVerdicts.has(reply.text)) return "reproduce";
  return "hold";
}

function matchRule(rules, text) {
  let fixture;
  for (const rule of rules) {
    if (
      typeof rule?.matches !== "function" ||
      typeof rule.reproduce !== "function" ||
      !reproductionVerdicts.has(rule.verdict)
    )
      return;
    const matched = rule.matches(text);
    if (typeof matched !== "boolean") {
      if (isPromise(matched)) matched.catch(() => {});
      return;
    }
    if (!matched) continue;
    if (fixture) return;
    fixture = rule;
  }
  return fixture;
}

export async function reconcile({
  scope,
  report: incoming,
  journal,
  readThread,
  fixtures,
  signal,
  now = Date.now,
}) {
  const report = { ...incoming };
  if (
    !Array.isArray(scope) ||
    scope.length !== 3 ||
    ![...scope, report.root, report.sender, report.text, report.receipt, report.body].every(
      (v) => typeof v === "string" && v.trim(),
    )
  ) {
    throw new Error("Missing report coordinates or receipt");
  }
  const id = digest([scope, report.root]);
  const binding = digest([report.sender, report.text, report.receipt, report.body]);
  const prior = journal.get(id);
  if (prior && prior.binding !== binding) return "conflict";
  if (prior && prior.state !== "running") return "duplicate";
  if (prior && prior.expires > now()) return "busy";

  const rules = Array.isArray(fixtures) ? fixtures : undefined;
  const exact = rules ? undefined : fixtures.get(digest(report.text));
  const action = decision(report, await readThread(report.root));
  if (signal?.aborted) return "cancelled";
  const finish = journal.claim(id, binding, now());
  if (!finish) return "busy";
  const commit = (state, proof) => (finish(state, proof, now()) ? state : "stale");
  if (action !== "reproduce") return commit(action);

  try {
    const fixture = rules ? matchRule(rules, report.text) : exact;
    if (!fixture || fixture.verdict !== report.body) return commit("hold");
    const proof = await fixture.reproduce();
    if (
      proof?.verified !== true ||
      typeof proof.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(proof.sha256)
    )
      return commit("hold");
    const after = decision(report, await readThread(report.root));
    if (after !== action) return commit("hold");
    return commit("verified", proof.sha256);
  } catch {
    // An uncertain result needs review. Never publish or retry it blindly.
    return commit("hold");
  }
}
