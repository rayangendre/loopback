// Sunset from the date and place, with the standard sunrise equation. Good to about two minutes.
const RAD = Math.PI / 180;

/** @param {Date} day @param {number} lat @param {number} lon @returns {Date|null} null where the sun does not set */
export function sunset(day, lat, lon) {
  const noon = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate(), 12);
  const n = Math.round(noon / 86400000 + 2440587.5 - 2451545);
  const js = n - lon / 360;
  const m = (357.5291 + 0.98560028 * js) % 360;
  const c = 1.9148 * Math.sin(m * RAD) + 0.02 * Math.sin(2 * m * RAD) + 0.0003 * Math.sin(3 * m * RAD);
  const l = (m + c + 282.9372) % 360;
  const transit = 2451545 + js + 0.0053 * Math.sin(m * RAD) - 0.0069 * Math.sin(2 * l * RAD);
  const dec = Math.asin(Math.sin(l * RAD) * Math.sin(23.4397 * RAD));
  const w = (Math.sin(-0.833 * RAD) - Math.sin(lat * RAD) * Math.sin(dec)) / (Math.cos(lat * RAD) * Math.cos(dec));
  if (w < -1 || w > 1) return null;
  return new Date((transit + Math.acos(w) / RAD / 360 - 2440587.5) * 86400000);
}
