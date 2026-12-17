/**
 * Shared MapTiler raster tile configuration used by both LiveMap and EventMap.
 *
 * Uses the OpenStreetMap style for both light and dark modes because
 * MapTiler's dark styles render empty ocean tiles as solid black (0,0,0), which
 * makes maps look blank before GPS coordinates load.
 *
 * Tiles are fetched anonymously from the browser, so a revoked or rotated key
 * fails silently with a 403 placeholder image per tile. Keeping the key in one
 * module ensures LiveMap and EventMap cannot drift out of sync.
 */
export const MAPTILER_KEY = "cgMC3WGf9i7Di4lU79UT";

export const MAPTILER_TILE_URL = `https://api.maptiler.com/maps/openstreetmap/{z}/{x}/{y}.jpg?key=${MAPTILER_KEY}`;
