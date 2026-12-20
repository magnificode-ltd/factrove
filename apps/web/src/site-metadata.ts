import type { Metadata } from "next";
import { readPublicApiOrigin } from "@/public-config";

export const SITE_TITLE = "Factrove";

// The one-line positioning from the repository README.
export const SITE_DESCRIPTION = "Share HTML artifacts with humans. Reuse artifact context for future agents.";

export const OG_IMAGE_PATH = "/og.png";
export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;
export const OG_IMAGE_ALT = `${SITE_TITLE}. ${SITE_DESCRIPTION}`;

export const DEFAULT_WEB_ORIGIN = "http://localhost:3000";

const SHARE_TITLE = "Shared artifact";

type OriginEnv = {
  WEB_ORIGIN?: string;
};

function originEnv(env?: OriginEnv): OriginEnv {
  return env ?? (process.env as OriginEnv);
}

// Public origin of this web app. Link-preview image URLs are absolute so a
// crawler can fetch them. WEB_ORIGIN is the configured browser origin. An
// unset or invalid value keeps the local default. This does not use a hosted
// domain.
export function webOrigin(env?: OriginEnv): string {
  const source = originEnv(env);
  const origin = readPublicApiOrigin(source.WEB_ORIGIN);
  if (source.WEB_ORIGIN?.trim() && !origin) {
    console.warn(
      `WEB_ORIGIN must be an absolute http(s) origin without a path, query, or hash. Link previews use ${DEFAULT_WEB_ORIGIN}.`,
    );
  }
  return origin ?? DEFAULT_WEB_ORIGIN;
}

export function ogImageUrl(env?: OriginEnv): string {
  return `${webOrigin(env)}${OG_IMAGE_PATH}`;
}

function previewImage(env?: OriginEnv) {
  return {
    url: ogImageUrl(env),
    width: OG_IMAGE_WIDTH,
    height: OG_IMAGE_HEIGHT,
    alt: OG_IMAGE_ALT,
  };
}

export function siteMetadata(env?: OriginEnv): Metadata {
  const origin = webOrigin(env);
  const image = previewImage(env);
  return {
    metadataBase: new URL(origin),
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    openGraph: {
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
      siteName: SITE_TITLE,
      type: "website",
      images: [image],
    },
    twitter: {
      card: "summary_large_image",
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
      images: [image],
    },
  };
}

// Public share pages keep their own title and robots rules. They use the
// site image when the page does not have one of its own.
export function shareMetadata(env?: OriginEnv): Metadata {
  const image = previewImage(env);
  return {
    referrer: "no-referrer",
    robots: { index: false, follow: false },
    title: SHARE_TITLE,
    description: SITE_DESCRIPTION,
    openGraph: {
      title: SHARE_TITLE,
      description: SITE_DESCRIPTION,
      images: [image],
    },
    twitter: {
      card: "summary_large_image",
      title: SHARE_TITLE,
      description: SITE_DESCRIPTION,
      images: [image],
    },
  };
}
