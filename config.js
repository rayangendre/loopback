// App-wide constants. Edit here, not in the modules.
// REGION_BBOX is only a fallback: the running app reads the real bbox from data/meta.json.
export const APP_NAME = "Loopback";
export const REGION_BBOX = [-123.1, 36.9, -121.5, 38.4]; // [west, south, east, north]. Fallback only: data/meta.json wins.
export const DATA_DIR = "data/";
export const LINKS = {
  osmCopyright: "https://www.openstreetmap.org/copyright",
  protomaps: "https://protomaps.com",
  stravaRouteHelp: "https://support.strava.com/en-us/articles/15402061-how-do-i-create-a-route-from-a-gpx-file",
  garminCourses: "https://connect.garmin.com/modern/courses",
};
