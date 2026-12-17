// Glowsmith — color-set catalog for ES modules (and Node: the files only touch globalThis).
//
//   import { HOLIDAYS, TEAMS, LEAGUES, resolve, studioGroups, ledColors, ... } from "./colorsets/index.js";
//
// The data lives in plain scripts (holidays.js, teams.js, catalog.js) so the studio's classic
// scripts can use the very same files: they put everything on globalThis.WLED_COLORSETS.
// Order matters: data first, then the helpers.
import "./holidays.js";
import "./teams.js";
import "./catalog.js";

const C = globalThis.WLED_COLORSETS;
export const HOLIDAYS = C.holidays;
export const TEAMS = C.teams;
export const LEAGUES = C.leagues;
export const EVERYDAY = C.everyday;
export const { ledColor, ledColors, teamSets, usDefaultHolidays, resolve, holidaysInOrder, studioGroups, matchTeam, monthOf, holiday, team } = C;
export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export default C;
