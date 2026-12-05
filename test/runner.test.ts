import test from "node:test";
import assert from "node:assert/strict";
import { comment_runner, type friend_target } from "../src/core/comment_runner";

function wait_for<T>(params: { timeout_ms: number; check: () => T | null }) {
  const start = Date.now();

  return new Promise<T>((resolve, reject) => {
    const tick = () => {
      const value = params.check();
      if (value !== null) {
        resolve(value);
        return;
      }

      if (Date.now() - start > params.timeout_ms) {
        reject(new Error("timeout"));
        return;
      }

      setTimeout(tick, 0);
    };

    tick();
  });
}

test("comment_runner replaces %s and finishes", async () => {
  const targets: friend_target[] = [
    { steam_id: "1", display_name: "alice" },
    { steam_id: "2", display_name: "bob" }
  ];

  const seen: Array<{ id: string; message: string }> = [];

  const runner = new comment_runner(async (target, message) => {
    seen.push({ id: target.steam_id, message });
    return { ok: true };
  });

  runner.start({
    targets,
    message_template: "hi %s",
    delay_ms: 0
  });

  await wait_for({
    timeout_ms: 1000,
    check: () => (runner.get_state() === "done" ? true : null)
  });

  assert.equal(seen.length, 2);
  assert.deepEqual(seen, [
    { id: "1", message: "hi alice" },
    { id: "2", message: "hi bob" }
  ]);
});

test("comment_runner pause/resume works", async () => {
  const targets: friend_target[] = [
    { steam_id: "1", display_name: "alice" },
    { steam_id: "2", display_name: "bob" },
    { steam_id: "3", display_name: "carol" }
  ];

  let allow = false;

  const runner = new comment_runner(async () => {
    await wait_for({
      timeout_ms: 1000,
      check: () => (allow ? true : null)
    });

    return { ok: true };
  });

  runner.start({
    targets,
    message_template: "x",
    delay_ms: 0
  });

  runner.pause();
  assert.equal(runner.get_state(), "paused");

  allow = true;
  runner.resume({ delay_ms: 0 });

  await wait_for({
    timeout_ms: 1000,
    check: () => (runner.get_state() === "done" ? true : null)
  });

  const progress = runner.get_progress();
  assert.equal(progress.total, 3);
  assert.equal(progress.processed, 3);
  assert.equal(progress.success, 3);
});

test("comment_runner stop clears queue", async () => {
  const targets: friend_target[] = [
    { steam_id: "1", display_name: "alice" },
    { steam_id: "2", display_name: "bob" }
  ];

  const runner = new comment_runner(async () => {
    return { ok: true };
  });

  runner.start({
    targets,
    message_template: "x",
    delay_ms: 100
  });

  runner.stop();
  assert.equal(runner.get_state(), "stopped");
  assert.equal(runner.get_progress().total, 0);
});

test("comment_runner stop then start while a post is in flight doesn't skip or miscount", async () => {
  let release_old = false;
  const seen: string[] = [];
  const results: string[] = [];

  const runner = new comment_runner(
    async (target) => {
      seen.push(target.steam_id);
      if (target.steam_id === "old") {
        await wait_for({
          timeout_ms: 1000,
          check: () => (release_old ? true : null)
        });
      }
      return { ok: true };
    },
    {
      on_item_result: (item) => results.push(item.target.steam_id)
    }
  );

  runner.start({
    targets: [{ steam_id: "old", display_name: "old" }],
    message_template: "x",
    delay_ms: 0
  });

  // the "old" request is now in flight
  runner.stop();
  runner.start({
    targets: [
      { steam_id: "a", display_name: "a" },
      { steam_id: "b", display_name: "b" }
    ],
    message_template: "x",
    delay_ms: 0
  });

  release_old = true;

  await wait_for({
    timeout_ms: 1000,
    check: () => (runner.get_state() === "done" ? true : null)
  });

  assert.deepEqual(seen, ["old", "a", "b"]);
  assert.deepEqual(results, ["a", "b"]);
  assert.deepEqual(runner.get_progress(), {
    total: 2,
    processed: 2,
    success: 2,
    failed: 0
  });
});

test("comment_runner resume waits out the remaining delay", async () => {
  const delay_ms = 150;
  const post_times: number[] = [];
  let paused_once = false;

  const runner = new comment_runner(
    async () => {
      post_times.push(Date.now());
      return { ok: true };
    },
    {
      on_item_result: () => {
        if (!paused_once) {
          paused_once = true;
          runner.pause();
          setTimeout(() => runner.resume({ delay_ms }), 0);
        }
      }
    }
  );

  runner.start({
    targets: [
      { steam_id: "1", display_name: "a" },
      { steam_id: "2", display_name: "b" }
    ],
    message_template: "x",
    delay_ms
  });

  await wait_for({
    timeout_ms: 2000,
    check: () => (runner.get_state() === "done" ? true : null)
  });

  assert.equal(post_times.length, 2);
  const gap = post_times[1]! - post_times[0]!;
  assert.ok(gap >= delay_ms - 10, `second post came after ${gap}ms`);
});

test("comment_runner backs off and retries the same friend when rate limited", async () => {
  const seen: string[] = [];
  const rate_limits: Array<{ action: string; attempt: number; delay_ms: number }> = [];
  let limited_left = 2;

  const runner = new comment_runner(
    async (target) => {
      seen.push(target.steam_id);
      if (target.steam_id === "1" && limited_left > 0) {
        limited_left -= 1;
        return {
          ok: false,
          error_message: "You've been posting too frequently",
          rate_limited: true
        };
      }
      return { ok: true };
    },
    {
      on_rate_limited: (info) =>
        rate_limits.push({
          action: info.action,
          attempt: info.attempt,
          delay_ms: info.delay_ms
        })
    },
    { backoff_base_ms: 5, backoff_max_ms: 50, max_rate_limit_retries: 4 }
  );

  runner.start({
    targets: [
      { steam_id: "1", display_name: "a" },
      { steam_id: "2", display_name: "b" }
    ],
    message_template: "x",
    delay_ms: 5
  });

  await wait_for({
    timeout_ms: 2000,
    check: () => (runner.get_state() === "done" ? true : null)
  });

  assert.deepEqual(seen, ["1", "1", "1", "2"]);
  assert.deepEqual(rate_limits, [
    { action: "retrying", attempt: 1, delay_ms: 10 },
    { action: "retrying", attempt: 2, delay_ms: 20 }
  ]);
  assert.equal(runner.get_delay_ms(), 20);
  assert.deepEqual(runner.get_progress(), {
    total: 2,
    processed: 2,
    success: 2,
    failed: 0
  });
});

test("comment_runner pauses itself after too many rate limits and resume retries", async () => {
  let limited = true;
  const seen: string[] = [];
  const actions: string[] = [];

  const runner = new comment_runner(
    async (target) => {
      seen.push(target.steam_id);
      return limited
        ? { ok: false, error_message: "too frequently", rate_limited: true }
        : { ok: true };
    },
    { on_rate_limited: (info) => actions.push(info.action) },
    { backoff_base_ms: 1, backoff_max_ms: 5, max_rate_limit_retries: 2 }
  );

  runner.start({
    targets: [{ steam_id: "1", display_name: "a" }],
    message_template: "x",
    delay_ms: 0
  });

  await wait_for({
    timeout_ms: 2000,
    check: () => (runner.get_state() === "paused" ? true : null)
  });

  assert.deepEqual(actions, ["retrying", "retrying", "paused"]);
  assert.equal(seen.length, 3);
  assert.equal(runner.get_progress().processed, 0);

  limited = false;
  runner.resume({ delay_ms: 0 });

  await wait_for({
    timeout_ms: 2000,
    check: () => (runner.get_state() === "done" ? true : null)
  });

  assert.equal(seen.length, 4);
  assert.equal(runner.get_progress().success, 1);
});

test("comment_runner treats a thrown error as a failure and keeps going", async () => {
  const runner = new comment_runner(async (target) => {
    if (target.steam_id === "1") {
      throw new Error("boom");
    }
    return { ok: true };
  });

  runner.start({
    targets: [
      { steam_id: "1", display_name: "a" },
      { steam_id: "2", display_name: "b" }
    ],
    message_template: "x",
    delay_ms: 0
  });

  await wait_for({
    timeout_ms: 1000,
    check: () => (runner.get_state() === "done" ? true : null)
  });

  assert.deepEqual(runner.get_progress(), {
    total: 2,
    processed: 2,
    success: 1,
    failed: 1
  });
});
