export type run_state = "idle" | "running" | "paused" | "stopped" | "done";

export type friend_target = {
  steam_id: string;
  display_name: string;
};

export type post_result =
  | { ok: true }
  | { ok: false; error_message: string; rate_limited?: boolean };

export type post_comment_fn = (
  target: friend_target,
  message: string
) => Promise<post_result>;

export type rate_limit_info =
  | {
      action: "retrying";
      target: friend_target;
      attempt: number;
      wait_ms: number;
      delay_ms: number;
    }
  | {
      action: "paused";
      target: friend_target;
      attempt: number;
      delay_ms: number;
    };

export type runner_events = {
  on_state_change?: (state: run_state) => void;
  on_progress?: (progress: {
    total: number;
    processed: number;
    success: number;
    failed: number;
    current?: friend_target;
  }) => void;
  on_item_result?: (item: {
    target: friend_target;
    status: "success" | "failed";
    error_message?: string;
  }) => void;
  on_rate_limited?: (info: rate_limit_info) => void;
};

export type runner_options = {
  delay_ms: number;
};

export type runner_config = {
  /** first wait after steam says we're posting too frequently */
  backoff_base_ms: number;
  /** cap for a single backoff wait */
  backoff_max_ms: number;
  /** rate-limited attempts on one friend before the run pauses itself */
  max_rate_limit_retries: number;
  /** cap for the per-comment delay, which doubles after each rate limit */
  max_delay_ms: number;
};

export const default_runner_config: runner_config = {
  backoff_base_ms: 2 * 60 * 1000,
  backoff_max_ms: 15 * 60 * 1000,
  max_rate_limit_retries: 4,
  max_delay_ms: 60 * 1000
};

export class comment_runner {
  private state: run_state = "idle";
  private queue: Array<{ target: friend_target; message: string }> = [];
  private index = 0;
  private timeout_id: ReturnType<typeof setTimeout> | null = null;

  /**
   * bumped on every start/stop. a request that finishes after its run was
   * replaced is ignored, so it can't skip an item or skew the new counts.
   */
  private run_id = 0;
  private in_flight = false;
  /** a newer run asked to begin while an older request was still in flight */
  private pending_start = false;

  private delay_ms = 0;
  /** earliest time the next post may go out (respected across pause/resume) */
  private next_at = 0;
  private rate_limit_attempts = 0;

  private processed = 0;
  private success = 0;
  private failed = 0;

  private readonly config: runner_config;

  constructor(
    private readonly post_comment: post_comment_fn,
    private readonly events: runner_events = {},
    config: Partial<runner_config> = {}
  ) {
    this.config = { ...default_runner_config, ...config };
  }

  get_state() {
    return this.state;
  }

  get_delay_ms() {
    return this.delay_ms;
  }

  get_progress() {
    return {
      total: this.queue.length,
      processed: this.processed,
      success: this.success,
      failed: this.failed
    };
  }

  start(params: {
    targets: friend_target[];
    message_template: string;
    delay_ms: number;
  }) {
    const { targets, message_template, delay_ms } = params;

    if (this.state === "running") {
      return;
    }

    this.clear_timer();
    this.run_id += 1;

    this.queue = targets.map((t) => ({
      target: t,
      message: message_template.replaceAll("%s", t.display_name)
    }));

    this.index = 0;
    this.processed = 0;
    this.success = 0;
    this.failed = 0;
    this.delay_ms = delay_ms;
    this.next_at = 0;
    this.rate_limit_attempts = 0;

    this.set_state("running");
    void this.run_next(this.run_id);
  }

  pause() {
    if (this.state !== "running") {
      return;
    }

    this.set_state("paused");
    this.clear_timer();
  }

  resume(options: runner_options) {
    if (this.state !== "paused") {
      return;
    }

    this.delay_ms = options.delay_ms;
    this.set_state("running");

    // a request still in flight will schedule the next one when it lands
    if (this.in_flight) {
      return;
    }

    this.schedule(Math.max(0, this.next_at - Date.now()));
  }

  stop() {
    if (this.state === "idle" || this.state === "done") {
      return;
    }

    this.run_id += 1;
    this.pending_start = false;
    this.set_state("stopped");
    this.clear_timer();
    this.queue = [];
  }

  private set_state(next: run_state) {
    this.state = next;
    this.events.on_state_change?.(next);
  }

  private clear_timer() {
    if (this.timeout_id !== null) {
      globalThis.clearTimeout(this.timeout_id);
      this.timeout_id = null;
    }
  }

  private schedule(wait_ms: number) {
    this.clear_timer();
    const run_id = this.run_id;
    this.timeout_id = globalThis.setTimeout(() => {
      this.timeout_id = null;
      void this.run_next(run_id);
    }, wait_ms);
  }

  private emit_progress(current?: friend_target) {
    this.events.on_progress?.({
      total: this.queue.length,
      processed: this.processed,
      success: this.success,
      failed: this.failed,
      current
    });
  }

  private async run_next(run_id: number): Promise<void> {
    if (this.state !== "running" || run_id !== this.run_id) {
      return;
    }

    if (this.in_flight) {
      // an older run's request hasn't come back yet; go once it does
      this.pending_start = true;
      return;
    }

    const item = this.queue[this.index];
    if (!item) {
      this.set_state("done");
      this.emit_progress();
      return;
    }

    this.emit_progress(item.target);

    this.in_flight = true;
    let result: post_result;
    try {
      result = await this.post_comment(item.target, item.message);
    } catch (err) {
      result = {
        ok: false,
        error_message: err instanceof Error ? err.message : "unexpected error"
      };
    }
    this.in_flight = false;

    if (run_id !== this.run_id) {
      // this run was stopped/replaced while we were waiting on steam
      if (this.pending_start && this.state === "running") {
        this.pending_start = false;
        this.schedule(this.delay_ms);
      }
      return;
    }

    if (!result.ok && result.rate_limited) {
      this.handle_rate_limit(item.target);
      return;
    }

    this.rate_limit_attempts = 0;
    this.processed += 1;

    if (result.ok) {
      this.success += 1;
      this.events.on_item_result?.({
        target: item.target,
        status: "success"
      });
    } else {
      this.failed += 1;
      this.events.on_item_result?.({
        target: item.target,
        status: "failed",
        error_message: result.error_message
      });
    }

    this.index += 1;
    this.emit_progress();

    this.next_at = Date.now() + this.delay_ms;

    if (this.state !== "running") {
      return;
    }

    this.schedule(this.delay_ms);
  }

  /** keeps the current friend at the head of the queue and backs off */
  private handle_rate_limit(target: friend_target) {
    this.rate_limit_attempts += 1;
    const attempt = this.rate_limit_attempts;

    this.delay_ms = Math.min(this.delay_ms * 2, this.config.max_delay_ms);

    if (attempt > this.config.max_rate_limit_retries) {
      this.rate_limit_attempts = 0;
      this.next_at = Date.now();
      this.events.on_rate_limited?.({
        action: "paused",
        target,
        attempt,
        delay_ms: this.delay_ms
      });
      if (this.state === "running") {
        this.set_state("paused");
      }
      return;
    }

    const wait_ms = Math.min(
      this.config.backoff_base_ms * 2 ** (attempt - 1),
      this.config.backoff_max_ms
    );
    this.next_at = Date.now() + wait_ms;

    this.events.on_rate_limited?.({
      action: "retrying",
      target,
      attempt,
      wait_ms,
      delay_ms: this.delay_ms
    });

    if (this.state === "running") {
      this.schedule(wait_ms);
    }
  }
}
