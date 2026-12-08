const { parseRetryAfterSeconds, sanitizeConsoleText } = require("./utils");

const DEFAULT_BASE_URL = "https://api.weirapp.io";
const DEFAULT_LIMIT = 50;
const DEFAULT_MAX_PAGES = 1;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_MAX_RETRY_WAIT_SECONDS = 180;
const DEFAULT_MAX_TOTAL_WAIT_SECONDS = 420;
const DEFAULT_JITTER_MAX_SECONDS = 15;
const DEFAULT_RATE_LIMIT_FALLBACK_BASE_SECONDS = 15;

/**
 * リトライ待機へ加算するランダムジッター秒数を算出する
 * @param {number} maxSeconds
 * @param {() => number} randomFn
 * @returns {number}
 */
function computeJitterSeconds(maxSeconds, randomFn) {
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) {
    return 0;
  }
  const raw = Number(randomFn());
  const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1) : 0;
  return Math.round(clamped * maxSeconds);
}

/**
 * ログ出力用にレート制限関連のレスポンスヘッダーを整形する
 * @param {Headers} headers
 * @returns {string}
 */
function formatRateLimitHeaders(headers) {
  if (!headers || typeof headers.get !== "function") {
    return "";
  }
  const entries = [];
  const headerKeys = [
    ["Retry-After", "Retry-After"],
    ["x-ratelimit-remaining", "remaining"],
    ["x-ratelimit-reset", "reset"],
  ];
  for (const [headerName, label] of headerKeys) {
    const value = headers.get(headerName);
    if (value !== null && value !== "") {
      entries.push(`${label}=${sanitizeConsoleText(String(value).slice(0, 64))}`);
    }
  }
  return entries.length > 0 ? ` (${entries.join(", ")})` : "";
}

class WeirClient {
  /**
   * @param {object} options
   * @param {string} options.apiKey
   * @param {string} [options.baseUrl="https://api.weirapp.io"]
   * @param {typeof fetch} [options.fetchImpl=fetch]
   * @param {(ms: number) => Promise<void>} [options.sleepFn]
   * @param {number} [options.maxRetries=5]
   * @param {number} [options.maxRetryWaitSeconds=180]
   * @param {number} [options.maxTotalWaitSeconds=420]
   * @param {number} [options.jitterMaxSeconds=15]
   * @param {() => number} [options.randomFn=Math.random]
   */
  constructor(options = {}) {
    this.apiKey = (options.apiKey || "").trim();
    if (!this.apiKey) {
      throw new Error("WEIR_API_KEY is required.");
    }
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxRetries =
      Number.isInteger(options.maxRetries) && options.maxRetries >= 0
        ? options.maxRetries
        : DEFAULT_MAX_RETRIES;
    this.maxRetryWaitSeconds =
      typeof options.maxRetryWaitSeconds === "number" &&
      Number.isFinite(options.maxRetryWaitSeconds) &&
      options.maxRetryWaitSeconds >= 0
        ? options.maxRetryWaitSeconds
        : DEFAULT_MAX_RETRY_WAIT_SECONDS;
    this.maxTotalWaitSeconds =
      typeof options.maxTotalWaitSeconds === "number" &&
      Number.isFinite(options.maxTotalWaitSeconds) &&
      options.maxTotalWaitSeconds >= 0
        ? options.maxTotalWaitSeconds
        : DEFAULT_MAX_TOTAL_WAIT_SECONDS;
    this.jitterMaxSeconds =
      typeof options.jitterMaxSeconds === "number" &&
      Number.isFinite(options.jitterMaxSeconds) &&
      options.jitterMaxSeconds >= 0
        ? options.jitterMaxSeconds
        : DEFAULT_JITTER_MAX_SECONDS;
    this.randomFn = typeof options.randomFn === "function" ? options.randomFn : Math.random;
  }

  /**
   * X 投稿を検索し、取得した投稿配列を返す
   * @param {object} params
   * @param {string} params.query
   * @param {"latest" | "top"} [params.sort="latest"]
   * @param {number} [params.limit=50]
   * @param {string | null} [params.sinceId=null]
   * @param {string | null} [params.since=null]
   * @param {number} [params.maxPages=1]
   * @returns {Promise<Array<object>>}
   */
  async searchPosts({
    query,
    sort = "latest",
    limit = DEFAULT_LIMIT,
    sinceId = null,
    since = null,
    maxPages = DEFAULT_MAX_PAGES,
  }) {
    const effectiveLimit =
      Number.isInteger(limit) && limit >= 1 ? limit : DEFAULT_LIMIT;
    const effectiveMaxPages =
      Number.isInteger(maxPages) && maxPages >= 1 ? maxPages : DEFAULT_MAX_PAGES;
    const posts = [];
    let cursor = null;

    for (let page = 1; page <= effectiveMaxPages; page++) {
      const payload = {
        query,
        sort,
        limit: effectiveLimit,
      };
      if (sinceId) {
        payload.sinceId = sinceId;
      } else if (since) {
        payload.since = since;
      }
      if (cursor) {
        payload.cursor = cursor;
      }

      const result = await this.requestSearch(payload);
      const pageItems = Array.isArray(result?.data) ? result.data : [];
      posts.push(...pageItems);

      const nextCursor = result?.meta?.nextCursor;
      if (!nextCursor || pageItems.length === 0 || nextCursor === cursor) {
        break;
      }
      if (page === effectiveMaxPages) {
        if (pageItems.length >= effectiveLimit) {
          console.warn(
            `Weir API pagination reached maxPages (${effectiveMaxPages}); remaining results may be truncated.`
          );
        }
        break;
      }
      cursor = nextCursor;
    }

    return posts;
  }

  /**
   * ジッターと総待機時間予算を考慮してリトライ待機可否と待機秒数を算出する
   * @param {number} baseWaitSec
   * @param {number} totalWaitedSec
   * @returns {number | null}
   */
  resolveRetryWaitSeconds(baseWaitSec, totalWaitedSec) {
    const remainingBudget = this.maxTotalWaitSeconds - totalWaitedSec;
    if (baseWaitSec > remainingBudget) {
      return null;
    }
    const jitterSec = computeJitterSeconds(this.jitterMaxSeconds, this.randomFn);
    return Math.min(baseWaitSec + jitterSec, remainingBudget);
  }

  /**
   * 単一ページの検索リクエストをリトライ制御付きで実行する
   * @param {object} payload
   * @returns {Promise<object>}
   */
  async requestSearch(payload) {
    let attempt = 0;
    let totalWaitedSec = 0;

    while (true) {
      let response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}/v1/x/search`, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });

        if (response.ok) {
          const data = await response.json();
          const charged = response.headers.get("x-credits-charged");
          const remaining = response.headers.get("x-credits-remaining");
          if (charged !== null || remaining !== null) {
            console.log(
              `Weir API credits: charged=${charged ?? "unknown"}, remaining=${remaining ?? "unknown"}`
            );
          }
          return data;
        }
      } catch (error) {
        attempt++;
        if (attempt <= this.maxRetries) {
          const baseWaitSec = Math.min(2 ** attempt, this.maxRetryWaitSeconds);
          const waitSec = this.resolveRetryWaitSeconds(baseWaitSec, totalWaitedSec);
          if (waitSec !== null) {
            totalWaitedSec += waitSec;
            console.warn(
              `Weir API network/parse error (${sanitizeConsoleText(error?.name || "Error")}). Retrying in ${waitSec}s (attempt ${attempt}/${this.maxRetries})...`
            );
            await this.sleepFn(waitSec * 1000);
            continue;
          }
        }
        throw new Error(`Weir API request failed after ${attempt} attempts: ${error.message}`);
      }

      attempt++;
      if ((response.status === 429 || response.status >= 500) && attempt <= this.maxRetries) {
        const fallbackSec =
          response.status === 429
            ? DEFAULT_RATE_LIMIT_FALLBACK_BASE_SECONDS * 2 ** (attempt - 1)
            : 2 ** attempt;
        const baseWaitSec = parseRetryAfterSeconds(
          response.headers.get("Retry-After"),
          fallbackSec,
          this.maxRetryWaitSeconds
        );
        const waitSec = this.resolveRetryWaitSeconds(baseWaitSec, totalWaitedSec);
        if (waitSec !== null) {
          const headerInfo = formatRateLimitHeaders(response.headers);
          await response.body?.cancel?.().catch(() => {});
          totalWaitedSec += waitSec;
          console.warn(
            `Weir API returned HTTP ${response.status}${headerInfo}. Retrying in ${waitSec}s (attempt ${attempt}/${this.maxRetries})...`
          );
          await this.sleepFn(waitSec * 1000);
          continue;
        }
      }

      let errorCode = "";
      try {
        const errBody = await response.json();
        errorCode = errBody?.error?.code || errBody?.code || errBody?.message || "";
      } catch {
        await response.body?.cancel?.().catch(() => {});
      }
      const detail = errorCode ? ` (${sanitizeConsoleText(String(errorCode).slice(0, 120))})` : "";
      throw new Error(`Weir API returned HTTP ${response.status}${detail}`);
    }
  }
}

module.exports = {
  WeirClient,
  DEFAULT_LIMIT,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_RETRY_WAIT_SECONDS,
  DEFAULT_MAX_TOTAL_WAIT_SECONDS,
  DEFAULT_JITTER_MAX_SECONDS,
};
