export const CITY_COORDINATES: Record<string, { lat: number; lng: number }> = {
  "new york": { lat: 40.7128, lng: -74.006 },
  nyc: { lat: 40.7128, lng: -74.006 },
  manhattan: { lat: 40.758, lng: -73.9855 },
  brooklyn: { lat: 40.6782, lng: -73.9442 },
  williamsburg: { lat: 40.7081, lng: -73.9571 },
  queens: { lat: 40.7282, lng: -73.7949 },
  "long island city": { lat: 40.7447, lng: -73.9485 },
  lic: { lat: 40.7447, lng: -73.9485 },
  astoria: { lat: 40.7644, lng: -73.9235 },
  flushing: { lat: 40.7675, lng: -73.8331 },
  weehawken: { lat: 40.7695, lng: -74.0204 },
  hoboken: { lat: 40.744, lng: -74.0324 },
  "jersey city": { lat: 40.7178, lng: -74.0431 },
  "fort lee": { lat: 40.8509, lng: -73.9701 },
  edgewater: { lat: 40.827, lng: -73.9757 },
  hackensack: { lat: 40.8859, lng: -74.0435 },
  "palisades park": { lat: 40.8482, lng: -73.9979 },
  newark: { lat: 40.7357, lng: -74.1724 },
  montclair: { lat: 40.8259, lng: -74.209 },
  "san francisco": { lat: 37.7749, lng: -122.4194 },
  sf: { lat: 37.7749, lng: -122.4194 },
  oakland: { lat: 37.8044, lng: -122.2712 },
  berkeley: { lat: 37.8715, lng: -122.273 },
  "san jose": { lat: 37.3382, lng: -121.8863 },
  "palo alto": { lat: 37.4419, lng: -122.143 },
  "los angeles": { lat: 34.0522, lng: -118.2437 },
  la: { lat: 34.0522, lng: -118.2437 },
  "san diego": { lat: 32.7157, lng: -117.1611 },
  chicago: { lat: 41.8781, lng: -87.6298 },
  miami: { lat: 25.7617, lng: -80.1918 },
  austin: { lat: 30.2672, lng: -97.7431 },
  dallas: { lat: 32.7767, lng: -96.797 },
  houston: { lat: 29.7604, lng: -95.3698 },
  boston: { lat: 42.3601, lng: -71.0589 },
  cambridge: { lat: 42.3736, lng: -71.1097 },
  seattle: { lat: 47.6062, lng: -122.3321 },
  portland: { lat: 45.5152, lng: -122.6784 },
  philadelphia: { lat: 39.9526, lng: -75.1652 },
  washington: { lat: 38.9072, lng: -77.0369 },
  dc: { lat: 38.9072, lng: -77.0369 },
  atlanta: { lat: 33.749, lng: -84.388 },
  denver: { lat: 39.7392, lng: -104.9903 },
  "las vegas": { lat: 36.1699, lng: -115.1398 },
  nashville: { lat: 36.1627, lng: -86.7816 },
  "new orleans": { lat: 29.9511, lng: -90.0715 },
  toronto: { lat: 43.6532, lng: -79.3832 },
  vancouver: { lat: 49.2827, lng: -123.1207 },
  london: { lat: 51.5074, lng: -0.1278 },
  paris: { lat: 48.8566, lng: 2.3522 },
  tokyo: { lat: 35.6762, lng: 139.6503 },
};

export function resolveLocationCoordinatesDetailed(location: string): {
  lat: number;
  lng: number;
  matched: boolean;
} {
  const trimmed = location.trim();
  const coordMatch = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(trimmed);
  if (coordMatch) {
    const lat = Number(coordMatch[1]);
    const lng = Number(coordMatch[2]);
    if (
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      Math.abs(lat) <= 90 &&
      Math.abs(lng) <= 180
    ) {
      return { lat, lng, matched: true };
    }
  }

  const normalized = trimmed.toLowerCase().replace(/,.*$/, "").trim();
  if (CITY_COORDINATES[normalized]) {
    return { ...CITY_COORDINATES[normalized], matched: true };
  }
  for (const [city, coords] of Object.entries(CITY_COORDINATES)) {
    if (normalized.includes(city)) {
      return { ...coords, matched: true };
    }
  }
  return { lat: 40.7128, lng: -74.006, matched: false };
}

export function resolveLocationCoordinates(location: string): { lat: number; lng: number } {
  const { lat, lng } = resolveLocationCoordinatesDetailed(location);
  return { lat, lng };
}

const COMPOUND_QUERY_VARIANTS: Record<string, string> = {
  hotpot: "hot pot",
  dimsum: "dim sum",
  kbbq: "korean bbq",
  koreanbbq: "korean bbq",
  icecream: "ice cream",
};

export function expandCompoundQuery(query: string): string | undefined {
  let changed = false;
  const expanded = query.replace(/\b([a-zA-Z]+)\b/g, (word) => {
    const replacement = COMPOUND_QUERY_VARIANTS[word.toLowerCase()];
    if (replacement) {
      changed = true;
      return replacement;
    }
    return word;
  });
  return changed ? expanded : undefined;
}
