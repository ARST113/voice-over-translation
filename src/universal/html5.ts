import type { VideoData, VideoDataSubtitle } from "@vot.js/core/types/client";
import { VideoService } from "@vot.js/core/types/service";
import type { ServiceConf } from "@vot.js/ext/types/service";

/**
 * Universal HTML5 fallback for sites without an upstream VOT adapter.
 *
 * An HTMLMediaElement may be backed by MediaSource / blob: or by encrypted
 * media. Those cases do not expose a transferable media URL.
 */
export function resolveHtml5MediaUrl(video: HTMLVideoElement): string | null {
  if (video.srcObject || video.mediaKeys) return null;

  const active = video.currentSrc?.trim();
  // Don't fall back to stale <source> entries if the active source is MSE.
  if (active && /^(blob:|data:|mediastream:)/i.test(active)) return null;

  const candidates = [
    active,
    video.src,
    ...Array.from(video.querySelectorAll<HTMLSourceElement>("source[src]")).map(
      (source) => source.src,
    ),
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate, video.ownerDocument.baseURI);
      if (!["http:", "https:"].includes(url.protocol)) continue;
      if (url.username || url.password) continue;
      if (!isPublicHost(url.hostname)) continue;
      url.hash = "";
      return url.href;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

/**
 * Temporary CDN access parameters must not become a video's identity.
 * This identity is used for client cache keys and as the custom VOT videoId.
 * The full signed URL is still passed as video_file_url to the VOT service.
 */
const VOLATILE_MEDIA_PARAMETERS = new Set([
  "v-acctoken",
  "rnd",
  "token",
  "access_token",
  "expires",
  "expiry",
  "signature",
  "sig",
]);

export function getStableHtml5MediaId(
  video: HTMLVideoElement,
  mediaUrl: string,
): string {
  const media = new URL(mediaUrl, video.ownerDocument.baseURI);
  const pageAddress =
    video.ownerDocument.location?.href ||
    video.ownerDocument.URL ||
    video.ownerDocument.baseURI;

  // KVS /get_file/ paths embed an additional rotating access hash, so
  // stripping only the query is insufficient. Use the actual video page and
  // the file's filename to distinguish videos while keeping the key stable.
  if (/^\/get_file\//i.test(media.pathname)) {
    try {
      const page = new URL(pageAddress);
      const filename = media.pathname.split("/").filter(Boolean).pop();
      if (
        filename &&
        ["http:", "https:"].includes(page.protocol) &&
        isPublicHost(page.hostname)
      ) {
        page.hash = "";
        return `html5:${page.href}::${media.hostname}::${filename}`;
      }
    } catch {
      // Fall through to the generic URL-based identity.
    }
  }

  for (const key of Array.from(media.searchParams.keys())) {
    if (VOLATILE_MEDIA_PARAMETERS.has(key.toLowerCase())) {
      media.searchParams.delete(key);
    }
  }
  media.hash = "";
  return media.href;
}

/**
 * Yandex's translationHelp API expects a stable video-page URL and a separate
 * video_file_url for MP4/WebM sources. Sending a short-lived signed media URL
 * as the video's primary URL can cause translation and subtitle lookup to fail.
 *
 * This does not proxy media or bypass origin authorization: the Yandex backend
 * must still be able to retrieve the media URL independently.
 */
export function getHtml5TranslationSource(
  video: HTMLVideoElement,
  mediaUrl: string,
): Pick<VideoData, "url" | "videoId" | "translationHelp"> {
  const stableVideoId = getStableHtml5MediaId(video, mediaUrl);
  let directFile = false;
  try {
    directFile = /\.(?:mp4|webm)\/?$/i.test(new URL(mediaUrl).pathname);
  } catch {
    return { url: mediaUrl, videoId: stableVideoId, translationHelp: null };
  }

  if (!directFile) {
    return { url: mediaUrl, videoId: stableVideoId, translationHelp: null };
  }

  const documentUrl =
    video.ownerDocument.location?.href ||
    video.ownerDocument.URL ||
    video.ownerDocument.baseURI;
  try {
    const page = new URL(documentUrl);
    if (
      (page.protocol !== "https:" && page.protocol !== "http:") ||
      !isPublicHost(page.hostname) ||
      page.username ||
      page.password
    ) {
      return { url: mediaUrl, videoId: stableVideoId, translationHelp: null };
    }
    page.hash = "";
    if (page.href === mediaUrl) {
      return { url: mediaUrl, videoId: stableVideoId, translationHelp: null };
    }
    return {
      url: page.href,
      videoId: stableVideoId,
      translationHelp: [{ target: "video_file_url", targetUrl: mediaUrl }],
    };
  } catch {
    return { url: mediaUrl, videoId: stableVideoId, translationHelp: null };
  }
}

/**
 * Expose caption files already attached to generic HTML5 video elements.
 * The Yandex subtitles API is still queried separately: these are site tracks
 * and can be played even if that API returns no captions for a custom URL.
 */
export function getHtml5CaptionTracks(
  video: HTMLVideoElement,
): VideoDataSubtitle[] {
  const result: VideoDataSubtitle[] = [];
  const seen = new Set<string>();

  for (const track of Array.from(
    video.querySelectorAll<HTMLTrackElement>("track[src]"),
  )) {
    const kind = String(
      track.kind || track.getAttribute("kind") || "subtitles",
    ).toLowerCase();
    if (kind !== "captions" && kind !== "subtitles") continue;

    const rawUrl = track.getAttribute("src") || track.src;
    if (!rawUrl) continue;

    let url: URL;
    try {
      url = new URL(rawUrl, video.ownerDocument.baseURI);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    if (url.username || url.password || !isPublicHost(url.hostname)) continue;
    url.hash = "";

    const language =
      (track.srclang || track.getAttribute("srclang") || "und")
        .trim()
        .toLowerCase()
        .split(/[-_]/)[0] || "und";
    const format = /\.srt$/i.test(url.pathname) ? "srt" : "vtt";
    const key = `${language}|${format}|${url.href}`;
    if (seen.has(key)) continue;
    seen.add(key);

    result.push({ source: "html5", language, format, url: url.href });
  }

  return result;
}

/** Reject local/private network endpoints. This is not a DNS rebinding guard. */
function isPublicHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return false;
  if (h === "::1" || h === "::" || h.includes("%")) return false;
  if (h.includes(":")) {
    return !/^(fc|fd|fe[89ab])/i.test(h);
  }
  const octets = h.split(".");
  if (octets.length === 4 && octets.every((o) => /^\d+$/.test(o))) {
    const n = octets.map(Number);
    if (n.some((o) => o < 0 || o > 255)) return false;
    const [a, b] = n;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
  }
  return true;
}

/**
 * The fallback runs after all upstream site-specific adapters.
 * Keep this distinct from VOT's existing custom/direct-link adapter.
 */
export const universalHtml5Site: ServiceConf = {
  host: VideoService.custom,
  url: "stub",
  additionalData: "universal-html5",
  rawResult: true as const,
};

export function isUniversalHtml5Site(site: {
  host: string;
  additionalData?: string;
}): boolean {
  return (
    site.host === VideoService.custom &&
    site.additionalData === "universal-html5"
  );
}
