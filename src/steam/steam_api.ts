import type {
  friend_target,
  post_comment_fn,
  post_result
} from "../core/comment_runner";

type steam_comment_response = {
  success: boolean;
  error?: string;
};

export function read_cookie(cookie_string: string, name: string): string | null {
  for (const part of cookie_string.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) {
      continue;
    }

    if (part.slice(0, eq).trim() !== name) {
      continue;
    }

    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw) || null;
    } catch {
      return raw || null;
    }
  }

  return null;
}

/**
 * steam exposes the session id as the `g_sessionID` page global, but that
 * global isn't visible from an extension's isolated world. the same value
 * lives in the (non-httponly) `sessionid` cookie, so fall back to that.
 */
export function get_session_id(
  sources: { page_globals?: unknown; cookie?: string } = {}
): string | null {
  const page_globals = sources.page_globals ?? globalThis;
  const maybe = (page_globals as { g_sessionID?: unknown }).g_sessionID;
  if (typeof maybe === "string" && maybe.trim().length > 0) {
    return maybe;
  }

  const cookie =
    sources.cookie ??
    (typeof document !== "undefined" ? document.cookie : "");

  return read_cookie(cookie, "sessionid");
}

const rate_limit_pattern = /too frequently|too many|rate limit/i;

export function is_rate_limit_error(params: {
  status?: number;
  error_message?: string;
}) {
  if (params.status === 429) {
    return true;
  }

  return rate_limit_pattern.test(params.error_message ?? "");
}

async function post_comment(params: {
  steam_id: string;
  message: string;
}): Promise<post_result> {
  const sessionid = get_session_id();
  if (!sessionid) {
    return {
      ok: false,
      error_message:
        "missing steam session id (are you logged in on the friends page?)"
    };
  }

  const url = `https://steamcommunity.com/comment/Profile/post/${params.steam_id}/-1/`;

  const body = new URLSearchParams({
    comment: params.message,
    count: "6",
    sessionid
  });

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
      },
      body,
      credentials: "include"
    });
  } catch {
    return { ok: false, error_message: "network error" };
  }

  if (!response.ok) {
    return {
      ok: false,
      error_message: `http ${response.status}`,
      rate_limited: is_rate_limit_error({ status: response.status })
    };
  }

  let data: steam_comment_response;
  try {
    data = (await response.json()) as steam_comment_response;
  } catch {
    return { ok: false, error_message: "invalid json response" };
  }

  if (data.success) {
    return { ok: true };
  }

  const error_message = data.error ?? "unknown error";
  return {
    ok: false,
    error_message,
    rate_limited: is_rate_limit_error({ error_message })
  };
}

export const steam_post_comment: post_comment_fn = async (
  target: friend_target,
  message: string
) => post_comment({ steam_id: target.steam_id, message });

export function try_enable_friend_selection(): { ok: true } | { ok: false } {
  const maybe = (globalThis as unknown as { ToggleManageFriends?: unknown })
    .ToggleManageFriends;

  if (typeof maybe === "function") {
    try {
      (maybe as () => void)();
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  return { ok: false };
}
