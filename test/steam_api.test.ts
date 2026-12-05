import test from "node:test";
import assert from "node:assert/strict";
import {
  get_session_id,
  is_rate_limit_error,
  read_cookie
} from "../src/steam/steam_api";

test("read_cookie finds and decodes a cookie", () => {
  const cookie = "timezoneOffset=39600,0; sessionid=abc%20123; steamCountry=AU";
  assert.equal(read_cookie(cookie, "sessionid"), "abc 123");
  assert.equal(read_cookie(cookie, "missing"), null);
  assert.equal(read_cookie("", "sessionid"), null);
});

test("get_session_id prefers the g_sessionID page global", () => {
  assert.equal(
    get_session_id({
      page_globals: { g_sessionID: "from_global" },
      cookie: "sessionid=from_cookie"
    }),
    "from_global"
  );
});

test("get_session_id falls back to the sessionid cookie (extension isolated world)", () => {
  assert.equal(
    get_session_id({ page_globals: {}, cookie: "a=1; sessionid=from_cookie" }),
    "from_cookie"
  );
  assert.equal(get_session_id({ page_globals: {}, cookie: "a=1" }), null);
});

test("is_rate_limit_error recognises steam's throttle responses", () => {
  assert.equal(
    is_rate_limit_error({
      error_message:
        "You've been posting too frequently, and can't make another post right now"
    }),
    true
  );
  assert.equal(is_rate_limit_error({ status: 429 }), true);
  assert.equal(is_rate_limit_error({ error_message: "The settings on this account do not allow you to add comments." }), false);
  assert.equal(is_rate_limit_error({ status: 500 }), false);
});
