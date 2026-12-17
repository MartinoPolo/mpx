// A gift's shop link as the wife chapter compares and names it: two links are one gift when their normalized forms
// match, and a gift without a judged title is named after its link's slug.

const UUID = /-?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// A shop's product number at a slug's end, such as alza's -d12722583.
const TRAILING_PRODUCT_NUMBER = /[-_][a-z]?\d{6,}$/i;
const PAGE_EXTENSION = /\.(?:html?|php|aspx?)$/i;
const SLUG_SEPARATOR = /[-_]/;
const WORD = /^[\p{Ll}]{3,}$/u;

// Query parameters that track the visit or pick a shop's offer rather than name the product.
const TRACKING_PARAMETER = /^(?:utm_.*|gclid|gad_.*|gbraid|wbraid|fbclid|bqrl|igsh|cjdata|cjevent|mc_.*|ref|offerid)$/i;

// Lower-case host without `www.`, the path without a trailing slash and the query without tracking parameters, the rest
// sorted; the fragment is dropped.
export function normalizedLink(url) {
  if (!URL.canParse(url)) return url;
  const { hostname, pathname, searchParams } = new URL(url);
  const query = [...searchParams].filter(([name]) => !TRACKING_PARAMETER.test(name))
    .map((parameter) => new URLSearchParams([parameter]).toString()).sort().join('&');
  return `${hostname.toLowerCase().replace(/^www\./, '')}${pathname.replace(/\/+$/, '')}${query ? `?${query}` : ''}`;
}

function decodedSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

// The words of the link's last slug (a path segment of words joined by hyphens, or a lower-case word as its last
// segment), else its host.
export function giftTitleOf(url) {
  if (!URL.canParse(url)) return url;
  const { hostname, pathname } = new URL(url);
  const segments = pathname.split('/').filter(Boolean).map(decodedSegment);
  for (let index = segments.length - 1; index >= 0; index--) {
    const segment = segments[index].replace(PAGE_EXTENSION, '');
    if (!SLUG_SEPARATOR.test(segment) && !(index === segments.length - 1 && WORD.test(segment))) continue;
    const words = segment.replace(UUID, '').replace(TRAILING_PRODUCT_NUMBER, '').split(SLUG_SEPARATOR).filter(Boolean).join(' ');
    if (words) return `${words[0].toUpperCase()}${words.slice(1)}`;
  }
  return hostname.toLowerCase().replace(/^www\./, '');
}
