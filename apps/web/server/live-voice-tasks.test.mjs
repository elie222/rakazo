import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { createLiveVoiceTasks } from "./live-voice-tasks.mjs";

function fixture(t, pauseMs = 0) {
  const requests = [];
  const sent = [];
  const discarded = [];
  const updates = [];
  const delivered = Promise.withResolvers();
  const tasks = createLiveVoiceTasks(
    {
      run(input) {
        const deferred = Promise.withResolvers();
        requests.push({ ...input, ...deferred });
        return deferred.promise;
      },
    },
    {
      deliver(result) {
        sent.push(result);
        delivered.resolve();
      },
      discard(id) {
        discarded.push(id);
      },
      status(value) {
        updates.push(value);
      },
    },
    pauseMs,
  );
  t.after(() => tasks.close());
  return { tasks, sent, discarded, requests, updates, delivered: delivered.promise };
}

test("pushes the latest completed answer and suppresses work replaced by an interruption", async (t) => {
  const { tasks, sent, discarded, requests, updates, delivered } = fixture(t);
  tasks.request({ id: "old", text: "查下周的安排" });
  await setImmediate();
  tasks.request({ id: "new", text: "只看周四下午" });
  tasks.request({ id: "new", text: "只看周四下午" });
  tasks.request({ id: "old", text: "查下周的安排" });
  await setImmediate();
  assert.deepEqual(
    requests.map(({ text }) => text),
    ["查下周的安排", "只看周四下午"],
  );
  assert.deepEqual(discarded, ["old"]);
  assert.equal(requests[0].signal.aborted, true);

  requests[0].resolve("周一上午有一个会");
  await setImmediate();
  assert.deepEqual(sent, []);
  requests[1].resolve("周四下午两点有会");
  await delivered;
  await setImmediate();
  assert.deepEqual(sent, [{ id: "new", text: "周四下午两点有会" }]);
  assert.deepEqual(updates, ["working", "working", "done"]);
});

test("holds an answer while the microphone still hears the caller", async (t) => {
  const { tasks, sent, requests, delivered } = fixture(t, 45);
  const speech = Buffer.alloc(640, Buffer.from([0, 10]));
  tasks.request({ id: "ask", text: "查今天的安排" });
  await setImmediate();
  tasks.pushAudio(speech);
  requests[0].resolve("下午三点有会");
  await setImmediate();
  assert.deepEqual(sent, []);

  tasks.pushAudio(speech);
  await setTimeout(5);
  assert.deepEqual(sent, []);
  await delivered;
  assert.deepEqual(sent, [{ id: "ask", text: "下午三点有会" }]);
});

test("can change a task back to earlier wording without reopening a retired task", async (t) => {
  const { tasks, requests, sent, discarded, delivered } = fixture(t);
  tasks.request({ id: "old", text: "查上周" });
  await setImmediate();
  tasks.request({ id: "current", text: "查周一" });
  await setImmediate();
  tasks.request({ id: "current", text: "查周二" });
  await setImmediate();
  tasks.request({ id: "old", text: "查上周五" });
  tasks.request({ id: "current", text: "查周一" });
  tasks.request({ id: "current", text: "查周一" });
  await setImmediate();

  assert.deepEqual(
    requests.map(({ text }) => text),
    ["查上周", "查周一", "查周二", "查周一"],
  );
  assert.deepEqual(discarded, ["old"]);
  assert.ok(requests.slice(0, -1).every((request) => request.signal.aborted));
  requests[2].resolve("周二的过期结果");
  requests[3].resolve("周一的最新结果");
  await delivered;
  assert.deepEqual(sent, [{ id: "current", text: "周一的最新结果" }]);
});

test("does not revive a long-retired task during a burst of newer requests", async (t) => {
  const { tasks, requests } = fixture(t);
  tasks.request({ id: "first", text: "原始请求" });
  await setImmediate();
  for (let index = 0; index < 128; index++) {
    tasks.request({ id: `task-${index}`, text: `第 ${index} 次修改` });
  }
  tasks.request({ id: "first", text: "迟到的旧修订" });
  await setImmediate();
  assert.deepEqual(
    requests.map(({ text }) => text),
    ["原始请求", "第 127 次修改"],
  );
  assert.equal(requests[0].signal.aborted, true);
});

test("closing the call aborts waiting and never pushes a late answer", async (t) => {
  const { tasks, sent, requests } = fixture(t);
  tasks.request({ id: "ask", text: "查今天的安排" });
  await setImmediate();
  tasks.close();
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve("这条已经太晚了");
  await setImmediate();
  assert.deepEqual(sent, []);
});
