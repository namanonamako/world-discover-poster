const { parseRetryAfterSeconds, sanitizeConsoleText } = require("./utils");

const DEFAULT_BASE_URL = "https://api.weirapp.io";
const DEFAULT_LIMIT = 50;
const DEFAULT_MAX_PAGES = 1;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_MAX_RETRY_WAIT_SECONDS = 180;
const DEFAULT_MAX_TOTAL_WAIT_SECONDS = 420;
const DEFAULT_JITTER_MAX_SECONDS = 15;
const DEFAULT_RATE_LIMIT_FALLBACK_BASE_SECONDS = 15;
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 10000;
const MAX_ERROR_BODY_CHARS = 8192;

/**
 * テキスト中の API キー文字列をマスクする
 * @param {unknown} text
 * @param {string} secret
 * @returns {string}
 */
function maskSecret(text, secret) {
  const str = String(text ?? "");
  if (!secret) {
    return str;
  }
  return str.split(secret).join("***");
}

/**
 * ログ・例外向けに文字列をマスク・サニタイズし最大長で丸める
 * @param {unknown} text
 * @param {string} secret
 * @param {number} [maxLength=200]
 * @returns {string}
 */
function sanitizeField(text, secret, maxLength = 200) {
  return sanitizeConsoleText(maskSecret(text, secret)).slice(0, maxLength);
}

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
 * Retry-After ヘッダーを上限キャップなしで秒数へ変換する（未指定・不正時は null）
 * @param {string | null} retryAfterHeader
 * @returns {number | null}
 */
function parseRawRetryAfterSeconds(retryAfterHeader) {
  if (typeof retryAfterHeader !== "string") {
    return null;
  }
  const trimmed = retryAfterHeader.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return null;
}

/**
 * レート制限・診断関連のレスポンスヘッダーをホワイトリスト抽出する
 * @param {Headers} headers
 * @param {string} [secret=""]
 * @returns {Record<string, string>}
 */
function extractRateLimitHeaders(headers, secret = "") {
  if (!headers || typeof headers.get !== "function") {
    return {};
  }
  const result = {};
  const specs = [
    ["Retry-After", ["Retry-After"]],
    ["limit", ["ratelimit-limit", "x-ratelimit-limit"]],
    ["remaining", ["ratelimit-remaining", "x-ratelimit-remaining"]],
    ["reset", ["ratelimit-reset", "x-ratelimit-reset"]],
    ["requestId", ["x-request-id"]],
  ];
  for (const [label, candidates] of specs) {
    for (const headerName of candidates) {
      const value = headers.get(headerName);
      if (value !== null && value !== "") {
        result[label] = sanitizeField(value, secret, 64);
        break;
      }
    }
  }
  return result;
}

/**
 * ログ出力用にレート制限関連のレスポンスヘッダーを整形する
 * @param {Headers} headers
 * @param {string} [secret=""]
 * @returns {string}
 */
function formatRateLimitHeaders(headers, secret = "") {
  const map = extractRateLimitHeaders(headers, secret);
  const entries = Object.entries(map).map(([k, v]) => `${k}=${v}`);
  return entries.length > 0 ? ` (${entries.join(", ")})` : "";
}

/**
 * Weir API のエラーレスポンスボディから安全な診断フィールドのみをホワイトリスト抽出する
 * @param {Response} response
 * @param {string} secret
 * @returns {Promise<{ code: string, reason: string, retryable: boolean | null, retryAfterSeconds: number | null, message: string, requestId: string }>}
 */
async function parseErrorResponse(response, secret) {
  const fallbackRequestId =
    response?.headers && typeof response.headers.get === "function"
      ? sanitizeField(response.headers.get("x-request-id") || "", secret, 64)
      : "";
  const empty = {
    code: "",
    reason: "",
    retryable: null,
    retryAfterSeconds: null,
    message: "",
    requestId: fallbackRequestId,
  };

  try {
    const rawText = await response.text();
    if (!rawText) {
      return empty;
    }
    const parsed = JSON.parse(rawText.slice(0, MAX_ERROR_BODY_CHARS));
    const errObj = parsed && typeof parsed.error === "object" && parsed.error !== null ? parsed.error : parsed;
    const details =
      errObj && typeof errObj.details === "object" && errObj.details !== null ? errObj.details : null;
    const meta = parsed && typeof parsed.meta === "object" && parsed.meta !== null ? parsed.meta : null;

    const code = sanitizeField(errObj?.code || "", secret, 80);
    const reason = sanitizeField(details?.reason || "", secret, 80);
    const retryable = typeof errObj?.retryable === "boolean" ? errObj.retryable : null;
    const retryAfterSeconds =
      typeof details?.retryAfterSeconds === "number" &&
      Number.isFinite(details.retryAfterSeconds) &&
      details.retryAfterSeconds >= 0
        ? Math.ceil(details.retryAfterSeconds)
        : null;
    const message = sanitizeField(errObj?.message || "", secret, 200);
    const requestId = sanitizeField(meta?.requestId || fallbackRequestId, secret, 64);

    return { code, reason, retryable, retryAfterSeconds, message, requestId };
  } catch {
    return empty;
  }
}

/**
 * パース済みエラー情報をログ用の短いサマリー文字列に整形する
 * @param {{ code: string, reason: string, retryable: boolean | null }} parsedError
 * @returns {string}
 */
function formatErrorBrief(parsedError) {
  const parts = [];
  if (parsedError.code) {
    parts.push(`code=${parsedError.code}`);
  }
  if (parsedError.reason) {
    parts.push(`reason=${parsedError.reason}`);
  }
  if (parsedError.retryable !== null) {
    parts.push(`retryable=${parsedError.retryable}`);
  }
  return parts.length > 0 ? ` [${parts.join(", ")}]` : "";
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
   * @param {number} [options.requestTimeoutMs=30000]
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
    this.requestTimeoutMs =
      typeof options.requestTimeoutMs === "number" &&
      Number.isFinite(options.requestTimeoutMs) &&
      options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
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
   * 無料の診断エンドポイント (/v1/limits, /v1/usage) から安全なフィールドのみを取得する
   * 失敗しても例外を投げず、診断用のサマリーオブジェクトを返す
   * @returns {Promise<{ limits: object, usage: object }>}
   */
  async fetchAccountDiagnostics() {
    const fetchSafeJson = async (endpointPath, extractor) => {
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${endpointPath}`, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_DIAGNOSTICS_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
          },
        });
        if (!res.ok) {
          const errInfo = await parseErrorResponse(res, this.apiKey);
          return {
            ok: false,
            status: res.status,
            code: errInfo.code || null,
            reason: errInfo.reason || null,
            requestId: errInfo.requestId || null,
          };
        }
        const rawText = await res.text();
        const body = JSON.parse(rawText.slice(0, MAX_ERROR_BODY_CHARS));
        return {
          ok: true,
          status: res.status,
          ...extractor(body, res.headers),
        };
      } catch (error) {
        return {
          ok: false,
          error: sanitizeField(error?.name || "Error", this.apiKey, 64),
        };
      }
    };

    const [limits, usage] = await Promise.all([
      fetchSafeJson("/v1/limits", (body, headers) => ({
        tier: typeof body?.data?.tier === "string" ? sanitizeField(body.data.tier, this.apiKey, 32) : null,
        rateLimitPerMinute:
          typeof body?.data?.rateLimitPerMinute === "number" ? body.data.rateLimitPerMinute : null,
        hourlySchedules:
          typeof body?.data?.hourlySchedules === "boolean" ? body.data.hourlySchedules : null,
        requestId: sanitizeField(
          body?.meta?.requestId || headers.get("x-request-id") || "",
          this.apiKey,
          64
        ) || null,
      })),
      fetchSafeJson("/v1/usage", (body, headers) => ({
        tier: typeof body?.data?.tier === "string" ? sanitizeField(body.data.tier, this.apiKey, 32) : null,
        balance: typeof body?.data?.balance === "number" ? body.data.balance : null,
        reserved: typeof body?.data?.reserved === "number" ? body.data.reserved : null,
        available: typeof body?.data?.available === "number" ? body.data.available : null,
        freeGrantRemaining:
          typeof body?.data?.freeGrant?.remaining === "number" ? body.data.freeGrant.remaining : null,
        freeGrantGranted:
          typeof body?.data?.freeGrant?.granted === "number" ? body.data.freeGrant.granted : null,
        freeGrantResetsAt:
          typeof body?.data?.freeGrant?.resetsAt === "string"
            ? sanitizeField(body.data.freeGrant.resetsAt, this.apiKey, 64)
            : null,
        spendingPaused:
          typeof body?.data?.spendingPaused === "boolean" ? body.data.spendingPaused : null,
        requestId: sanitizeField(
          body?.meta?.requestId || headers.get("x-request-id") || "",
          this.apiKey,
          64
        ) || null,
      })),
    ]);

    return { limits, usage };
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
      const startedAt = Date.now();
      try {
        response = await this.fetchImpl(`${this.baseUrl}/v1/x/search`, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(this.requestTimeoutMs),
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
        const elapsedMs = Date.now() - startedAt;
        attempt++;
        const errorName = sanitizeField(error?.name || "Error", this.apiKey, 64);
        if (attempt <= this.maxRetries) {
          const baseWaitSec = Math.min(2 ** attempt, this.maxRetryWaitSeconds);
          const waitSec = this.resolveRetryWaitSeconds(baseWaitSec, totalWaitedSec);
          if (waitSec !== null) {
            totalWaitedSec += waitSec;
            console.warn(
              `Weir API network/parse error (${errorName}, elapsed=${elapsedMs}ms). Retrying in ${waitSec}s (attempt ${attempt}/${this.maxRetries})...`
            );
            await this.sleepFn(waitSec * 1000);
            continue;
          }
        }
        const err = new Error(
          `Weir API request failed after ${attempt} attempts: ${sanitizeField(error?.message || errorName, this.apiKey, 200)}`
        );
        err.weirDiagnostics = {
          type: "network_or_parse",
          errorName,
          elapsedMs,
          attempts: attempt,
          totalWaitedSec,
          timeoutMs: this.requestTimeoutMs,
        };
        throw err;
      }

      const elapsedMs = Date.now() - startedAt;
      attempt++;
      const parsedError = await parseErrorResponse(response, this.apiKey);
      const headerMap = extractRateLimitHeaders(response.headers, this.apiKey);
      const headerInfo = formatRateLimitHeaders(response.headers, this.apiKey);
      const errorBrief = formatErrorBrief(parsedError);

      const isRetryableStatus = response.status === 429 || response.status >= 500;
      const isRetryable = isRetryableStatus && parsedError.retryable !== false;

      if (isRetryable && attempt <= this.maxRetries) {
        const explicitRetryAfterSec =
          parseRawRetryAfterSeconds(response.headers.get("Retry-After")) ??
          parsedError.retryAfterSeconds;
        const remainingBudget = this.maxTotalWaitSeconds - totalWaitedSec;

        if (explicitRetryAfterSec !== null && explicitRetryAfterSec > remainingBudget) {
          console.warn(
            `Weir API returned HTTP ${response.status}${errorBrief}${headerInfo}. Server Retry-After (${explicitRetryAfterSec}s) exceeds remaining wait budget (${remainingBudget}s); skipping retry.`
          );
        } else {
          const fallbackSec =
            response.status === 429
              ? DEFAULT_RATE_LIMIT_FALLBACK_BASE_SECONDS * 2 ** (attempt - 1)
              : 2 ** attempt;
          const retryAfterSource =
            response.headers.get("Retry-After") ??
            (parsedError.retryAfterSeconds !== null ? String(parsedError.retryAfterSeconds) : null);
          const baseWaitSec = parseRetryAfterSeconds(
            retryAfterSource,
            fallbackSec,
            this.maxRetryWaitSeconds
          );
          const waitSec = this.resolveRetryWaitSeconds(baseWaitSec, totalWaitedSec);
          if (waitSec !== null) {
            totalWaitedSec += waitSec;
            console.warn(
              `Weir API returned HTTP ${response.status}${errorBrief}${headerInfo}. Retrying in ${waitSec}s (attempt ${attempt}/${this.maxRetries})...`
            );
            await this.sleepFn(waitSec * 1000);
            continue;
          }
        }
      }

      const primaryDetail = parsedError.code || parsedError.message;
      const detail = primaryDetail ? ` (${primaryDetail})` : "";
      const reasonSuffix = parsedError.reason ? ` [reason=${parsedError.reason}]` : "";
      const err = new Error(`Weir API returned HTTP ${response.status}${detail}${reasonSuffix}`);
      err.weirDiagnostics = {
        type: "http_error",
        status: response.status,
        code: parsedError.code || null,
        reason: parsedError.reason || null,
        retryable: parsedError.retryable,
        retryAfterSeconds:
          parseRawRetryAfterSeconds(response.headers.get("Retry-After")) ??
          parsedError.retryAfterSeconds,
        message: parsedError.message || null,
        requestId: parsedError.requestId || headerMap.requestId || null,
        headers: headerMap,
        attempts: attempt,
        totalWaitedSec,
        elapsedMs,
      };
      throw err;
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
  DEFAULT_REQUEST_TIMEOUT_MS,
};
