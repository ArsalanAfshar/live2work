/**
 * youtube-live-poc — src/index.js
 *
 * RESEARCH PROOF OF CONCEPT ONLY.
 *
 * Goal: determine, step by step, whether a Cloudflare Worker can retrieve
 * and inspect (NOT proxy, NOT cache, NOT rebroadcast) a PUBLIC YouTube
 * Live stream's player metadata, manifest, and first media segment.
 *
 * IMPORTANT HONESTY NOTE (read this before relying on results):
 * YouTube does not publish an official API for extracting live manifest
 * URLs. Step 2 below uses a technique that is PUBLICLY KNOWN and widely
 * documented by open-source projects (yt-dlp, Invidious, etc.): calling
 * YouTube's internal `/youtubei/v1/player` endpoint while identifying as
 * one of YouTube's own official client apps (e.g. the Android app). This
 * is reverse-engineered client behavior, not a Google-sanctioned API. It:
 *   - is not guaranteed to keep working (YouTube changes it often),
 *   - may be blocked for datacenter/cloud IP ranges (which is what
 *     Cloudflare Workers egress from) via bot-detection / IP reputation,
 *   - may require a "PoToken" (Proof-of-Origin token) that YouTube has
 *     rolled out for several client types since 2024, which this PoC
 *     does NOT implement (there is no publicly documented, non-browser
 *     way to mint one from a Worker).
 *   - is subject to YouTube's Terms of Service, which restrict automated
 *     access. This PoC is for feasibility research on PUBLIC streams only.
 *
 * If Step 2 fails, that is itself a valid and expected research result —
 * the code below reports exactly why rather than pretending otherwise.
 *
 * No video is proxied, cached, rewritten, or optimized anywhere here.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// A publicly-known (reverse-engineered) client identity used by open-source
// extractors. This is NOT a secret — it is a version string for an official
// public YouTube app, sent so the player endpoint returns an Android-shaped
// response. No API keys, tokens, or credentials are hardcoded here.
const ANDROID_CLIENT = {
  clientName: "ANDROID",
  clientVersion: "19.29.37",
  androidSdkVersion: 30,
  hl: "en",
  gl: "US",
};

const PLAYER_ENDPOINT = "https://www.youtube.com/youtubei/v1/player";

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

// ---------------------------------------------------------------------------
// Utility: structured step logger
// ---------------------------------------------------------------------------

function newPipelineLog() {
  return {
    steps: [],
  };
}

function logStep(pipeline, name, ok, detail) {
  const entry = { step: name, ok, ...detail };
  pipeline.steps.push(entry);
  // Cloudflare Workers logs — visible via `wrangler tail`.
  console.log(`[${ok ? "OK" : "FAIL"}] ${name}`, JSON.stringify(detail).slice(0, 2000));
  return entry;
}

function headersToObject(headers) {
  const out = {};
  for (const [k, v] of headers.entries()) out[k] = v;
  return out;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// ---------------------------------------------------------------------------
// Step 1: URL validation + Video ID extraction
// ---------------------------------------------------------------------------

function extractVideoId(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Not a valid URL." };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `Unsupported protocol: ${url.protocol}` };
  }

  const host = url.hostname.replace(/^www\.|^m\./, "");

  if (host === "youtu.be") {
    const id = url.pathname.slice(1).split("/")[0];
    if (VIDEO_ID_RE.test(id)) return { ok: true, videoId: id };
    return { ok: false, reason: "youtu.be URL did not contain a valid 11-char video id." };
  }

  if (host === "youtube.com") {
    if (url.pathname === "/watch") {
      const id = url.searchParams.get("v");
      if (id && VIDEO_ID_RE.test(id)) return { ok: true, videoId: id };
      return { ok: false, reason: "Missing or invalid 'v' query parameter." };
    }
    const liveMatch = url.pathname.match(/^\/live\/([a-zA-Z0-9_-]{11})/);
    if (liveMatch) return { ok: true, videoId: liveMatch[1] };

    const embedMatch = url.pathname.match(/^\/embed\/([a-zA-Z0-9_-]{11})/);
    if (embedMatch) return { ok: true, videoId: embedMatch[1] };

    return { ok: false, reason: `Unrecognized youtube.com path: ${url.pathname}` };
  }

  return { ok: false, reason: `Unsupported host: ${host}` };
}

// ---------------------------------------------------------------------------
// Step 2: Retrieve player response from YouTube's internal player endpoint
// ---------------------------------------------------------------------------

async function fetchPlayerResponse(videoId, pipeline) {
  const body = {
    videoId,
    context: {
      client: ANDROID_CLIENT,
    },
  };

  const headers = {
    "content-type": "application/json",
    // These headers identify the request as coming from the public Android
    // YouTube app client, mirroring publicly documented behavior of
    // open-source extractors. They are not secrets.
    "x-youtube-client-name": "3",
    "x-youtube-client-version": ANDROID_CLIENT.clientVersion,
    "user-agent": `com.google.android.youtube/${ANDROID_CLIENT.clientVersion} (Linux; U; Android 11) gzip`,
  };

  let res;
  try {
    res = await fetch(PLAYER_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      cf: { cacheTtl: 0, cacheEverything: false },
    });
  } catch (err) {
    logStep(pipeline, "step2_player_request", false, {
      error: String(err),
      likelyCause: "network_error_from_worker",
    });
    return { ok: false, error: String(err) };
  }

  const status = res.status;
  const respHeaders = headersToObject(res.headers);
  const rawText = await res.text();

  let json = null;
  let parseError = null;
  try {
    json = JSON.parse(rawText);
  } catch (err) {
    parseError = String(err);
  }

  const detail = {
    httpStatus: status,
    headers: respHeaders,
    bodyPreview: rawText.slice(0, 2000),
    parseError,
  };

  if (!res.ok) {
    logStep(pipeline, "step2_player_request", false, {
      ...detail,
      likelyCause:
        status === 403 || status === 429
          ? "youtube_bot_detection_or_ip_reputation (datacenter IP blocked)"
          : "youtube_returned_non_2xx",
    });
    return { ok: false, httpStatus: status, headers: respHeaders, raw: rawText, json };
  }

  logStep(pipeline, "step2_player_request", true, detail);

  const playability = json && json.playabilityStatus;
  if (!playability || playability.status !== "OK") {
    logStep(pipeline, "step2_playability_check", false, {
      playabilityStatus: playability ? playability.status : null,
      reason: playability ? playability.reason : "no playabilityStatus in response",
      likelyCause: classifyPlayabilityFailure(playability),
    });
    return { ok: false, playability, httpStatus: status, headers: respHeaders, raw: rawText, json };
  }

  logStep(pipeline, "step2_playability_check", true, { playabilityStatus: playability.status });

  return { ok: true, httpStatus: status, headers: respHeaders, json };
}

function classifyPlayabilityFailure(playability) {
  if (!playability) return "malformed_or_blocked_response";
  switch (playability.status) {
    case "LOGIN_REQUIRED":
      return "authentication_required (video not truly public, or client flagged and challenged)";
    case "UNPLAYABLE":
      return "client_requirements_not_met (this client type may need PoToken / different client)";
    case "ERROR":
      return "video_unavailable_or_invalid_id";
    default:
      return "unknown_playability_status";
  }
}

// ---------------------------------------------------------------------------
// Step 4 (data shaping only — no rewriting): pull streamingData verbatim
// ---------------------------------------------------------------------------

function extractStreamingData(playerJson) {
  const sd = playerJson && playerJson.streamingData;
  if (!sd) return null;
  return {
    adaptiveFormats: sd.adaptiveFormats ?? null,
    formats: sd.formats ?? null,
    dashManifestUrl: sd.dashManifestUrl ?? null,
    hlsManifestUrl: sd.hlsManifestUrl ?? null,
  };
}

// ---------------------------------------------------------------------------
// Step 5: Fetch the manifest (HLS preferred for live, falls back to DASH)
// ---------------------------------------------------------------------------

async function fetchManifest(manifestUrl, pipeline, label) {
  let res;
  try {
    res = await fetch(manifestUrl, { cf: { cacheTtl: 0, cacheEverything: false } });
  } catch (err) {
    logStep(pipeline, `step5_fetch_manifest_${label}`, false, { error: String(err) });
    return { ok: false, error: String(err) };
  }

  const status = res.status;
  const contentType = res.headers.get("content-type");
  const text = await res.text();
  const lines = text.split(/\r?\n/);
  const first100 = lines.slice(0, 100);

  const detail = {
    httpStatus: status,
    contentType,
    responseLength: text.length,
    first100Lines: first100,
  };

  logStep(pipeline, `step5_fetch_manifest_${label}`, res.ok, detail);

  return { ok: res.ok, status, contentType, text, first100Lines: first100, responseLength: text.length, finalUrl: res.url };
}

// ---------------------------------------------------------------------------
// Step 6: Parse manifest for first media segment, request it (headers only)
// ---------------------------------------------------------------------------

function resolveUrl(maybeRelative, baseUrl) {
  try {
    return new URL(maybeRelative, baseUrl).toString();
  } catch {
    return null;
  }
}

function findFirstUriLine(lines, baseUrl) {
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#")) {
      return resolveUrl(trimmed, baseUrl);
    }
  }
  return null;
}

async function fetchFirstSegment(manifestText, manifestUrl, pipeline) {
  const lines = manifestText.split(/\r?\n/);

  // Case A: master playlist (points to variant playlists via #EXT-X-STREAM-INF)
  const isMaster = lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"));

  let variantUrl = null;
  let variantText = null;

  if (isMaster) {
    variantUrl = findFirstUriLine(lines, manifestUrl);
    if (!variantUrl) {
      logStep(pipeline, "step6_locate_variant", false, {
        reason: "Master playlist had no variant URI lines.",
      });
      return { ok: false, reason: "no_variant_found" };
    }

    let variantRes;
    try {
      variantRes = await fetch(variantUrl, { cf: { cacheTtl: 0, cacheEverything: false } });
    } catch (err) {
      logStep(pipeline, "step6_fetch_variant_playlist", false, { error: String(err), variantUrl });
      return { ok: false, error: String(err) };
    }

    variantText = await variantRes.text();
    logStep(pipeline, "step6_fetch_variant_playlist", variantRes.ok, {
      variantUrl,
      httpStatus: variantRes.status,
      responseLength: variantText.length,
    });

    if (!variantRes.ok) {
      return { ok: false, httpStatus: variantRes.status };
    }
  } else {
    // Already a media/variant playlist.
    variantUrl = manifestUrl;
    variantText = manifestText;
  }

  const variantLines = variantText.split(/\r?\n/);
  const segmentUrl = findFirstUriLine(variantLines, variantUrl);

  if (!segmentUrl) {
    logStep(pipeline, "step6_locate_segment", false, {
      reason: "No media segment URI found in variant/media playlist.",
    });
    return { ok: false, reason: "no_segment_found" };
  }

  logStep(pipeline, "step6_locate_segment", true, { segmentUrl });

  // Request ONLY the first segment's metadata. Prefer HEAD (no body transfer).
  // If the origin rejects HEAD, fall back to a minimal ranged GET, and we
  // still do not return or forward the body — only status/headers.
  let segRes;
  let methodUsed = "HEAD";
  try {
    segRes = await fetch(segmentUrl, { method: "HEAD", cf: { cacheTtl: 0, cacheEverything: false } });
    if (!segRes.ok && segRes.status === 405) {
      throw new Error("HEAD not allowed, falling back to ranged GET");
    }
  } catch {
    methodUsed = "GET (range 0-0 fallback)";
    try {
      segRes = await fetch(segmentUrl, {
        method: "GET",
        headers: { range: "bytes=0-0" },
        cf: { cacheTtl: 0, cacheEverything: false },
      });
    } catch (err) {
      logStep(pipeline, "step6_fetch_segment", false, { error: String(err), segmentUrl, methodUsed });
      return { ok: false, error: String(err) };
    }
  }

  const detail = {
    segmentUrl,
    methodUsed,
    httpStatus: segRes.status,
    headers: headersToObject(segRes.headers),
    contentLength: segRes.headers.get("content-length"),
  };

  logStep(pipeline, "step6_fetch_segment", segRes.ok, detail);

  return { ok: segRes.ok, ...detail };
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname !== "/test") {
      return jsonResponse(
        { error: "Not found. Use GET /test?url=<youtube_live_url>" },
        404
      );
    }

    if (request.method !== "GET") {
      return jsonResponse({ error: "Only GET is supported." }, 405);
    }

    const targetUrl = url.searchParams.get("url");
    if (!targetUrl) {
      return jsonResponse({ error: "Missing required query parameter: url" }, 400);
    }

    const pipeline = newPipelineLog();

    // ---- Step 1 ----
    const idResult = extractVideoId(targetUrl);
    logStep(pipeline, "step1_extract_video_id", idResult.ok, idResult);
    if (!idResult.ok) {
      return jsonResponse(
        {
          failedAt: "step1_extract_video_id",
          reason: idResult.reason,
          cause: "invalid_input_url",
          pipeline,
        },
        400
      );
    }
    const videoId = idResult.videoId;

    // ---- Step 2 ----
    const playerResult = await fetchPlayerResponse(videoId, pipeline);
    if (!playerResult.ok) {
      return jsonResponse(
        {
          failedAt: "step2_player_request_or_playability",
          videoId,
          httpStatus: playerResult.httpStatus ?? null,
          playability: playerResult.playability ?? null,
          explanation:
            "Could not obtain a playable response from YouTube's internal player " +
            "endpoint using the public Android client identity. This can be caused by: " +
            "(a) YouTube bot-detection flagging Cloudflare Workers' datacenter IP range, " +
            "(b) a PoToken now being required for this client type (not implementable " +
            "from a Worker without a browser-derived token), (c) the video genuinely not " +
            "being public/live, or (d) YouTube changing this undocumented endpoint's " +
            "contract since this PoC was written.",
          pipeline,
        },
        502
      );
    }

    // ---- Step 4 ----
    const streamingData = extractStreamingData(playerResult.json);
    logStep(pipeline, "step4_extract_streaming_data", !!streamingData, {
      present: !!streamingData,
      hasAdaptiveFormats: !!(streamingData && streamingData.adaptiveFormats),
      hasFormats: !!(streamingData && streamingData.formats),
      hasDashManifestUrl: !!(streamingData && streamingData.dashManifestUrl),
      hasHlsManifestUrl: !!(streamingData && streamingData.hlsManifestUrl),
    });

    if (!streamingData) {
      return jsonResponse(
        {
          failedAt: "step4_extract_streaming_data",
          reason: "playerResponse had no streamingData object.",
          cause:
            "Either the stream has not started, is not actually live, or the response " +
            "was a restricted/partial payload for this client type.",
          playabilityStatus: playerResult.json.playabilityStatus,
          pipeline,
        },
        502
      );
    }

    // ---- Step 5 ----
    const manifestUrl = streamingData.hlsManifestUrl || streamingData.dashManifestUrl;
    if (!manifestUrl) {
      return jsonResponse(
        {
          reachedStep: "step4",
          note: "streamingData was present but contained no manifest URL (no hlsManifestUrl/dashManifestUrl). Returning raw streamingData as received.",
          streamingData,
          pipeline,
        },
        200
      );
    }

    const manifestLabel = streamingData.hlsManifestUrl ? "hls" : "dash";
    const manifestResult = await fetchManifest(manifestUrl, pipeline, manifestLabel);

    if (!manifestResult.ok) {
      return jsonResponse(
        {
          failedAt: "step5_fetch_manifest",
          manifestUrl,
          manifestType: manifestLabel,
          httpStatus: manifestResult.status ?? null,
          explanation:
            "The manifest URL from streamingData could not be fetched successfully. " +
            "This can indicate the manifest URL requires an origin/IP/token binding " +
            "tied to the original request context (common anti-hotlinking protection " +
            "on YouTube's video CDN, googlevideo.com), or that it is time-limited and " +
            "expired between Step 2 and Step 5.",
          streamingData,
          pipeline,
        },
        502
      );
    }

    // ---- Step 6 ----
    const segmentResult = await fetchFirstSegment(manifestResult.text, manifestResult.finalUrl, pipeline);

    return jsonResponse(
      {
        videoId,
        manifestType: manifestLabel,
        streamingData,
        manifest: {
          httpStatus: manifestResult.status,
          contentType: manifestResult.contentType,
          responseLength: manifestResult.responseLength,
          first100Lines: manifestResult.first100Lines,
        },
        firstSegment: segmentResult,
        pipeline,
      },
      200
    );
  },
};
