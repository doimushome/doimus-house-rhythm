"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-house-rhythm — read-only pattern-watch intelligence. It learns a
// small local history (daily energy totals, first movement, repeated switch-on
// hours) and raises plain-language anomalies: a window left open, lights on
// while nobody is home, an unusual energy day, no movement when someone should
// be home, and routines worth automating. It never commands a device.

const STATUS_ID = "doimus-house-rhythm";
const PEOPLE_ID = "people-at-home";
const DATA_FILE = "doimus-house-rhythm.json";
const INSIGHT_DEVICE_TYPES = new Set(["light", "switch", "outlet", "appliance", "fan"]);

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "warnings", label: "Warnings" },
        { type: "value", key: "insight_count", label: "Insights" },
        { type: "value", key: "motion_today", label: "Movement today" },
        { type: "value", key: "first_motion", label: "First movement" },
        { type: "value", key: "energy_today", label: "Energy today", unit: "kWh" },
        { type: "value", key: "details", label: "Insights", format: "long_text" },
      ],
    },
  ],
};

let state = null;
let clockOverride = null;

function nowMs() {
  return clockOverride ? clockOverride() : Date.now();
}

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[House Rhythm] ${message}`);
  }
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function emptyStore() {
  return { enabled: true, days: {}, meters: {}, openSince: {} };
}

function readStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    const store = emptyStore();
    if (typeof raw.enabled === "boolean") store.enabled = raw.enabled;
    if (raw.days && typeof raw.days === "object") store.days = raw.days;
    if (raw.meters && typeof raw.meters === "object") store.meters = raw.meters;
    if (raw.openSince && typeof raw.openSince === "object") store.openSince = raw.openSince;
    return store;
  } catch {
    return emptyStore();
  }
}

function writeStore(current) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    const payload = {
      enabled: current.enabled,
      days: current.store.days,
      meters: current.store.meters,
      openSince: current.store.openSince,
    };
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, file);
    current.dirty = false;
  } catch (error) {
    log("warn", `could not persist history: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round(n, places) {
  const factor = 10 ** places;
  return Math.round(n * factor) / factor;
}

function truthyOn(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function clockText(minutes) {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function localParts(now, timezone) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(now));
    const pick = (type) => parts.find((p) => p.type === type).value;
    const hour = Number(pick("hour")) % 24;
    return {
      date: `${pick("year")}-${pick("month")}-${pick("day")}`,
      minutes: hour * 60 + Number(pick("minute")),
      hour,
    };
  } catch {
    const d = new Date(now);
    return {
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
      minutes: d.getHours() * 60 + d.getMinutes(),
      hour: d.getHours(),
    };
  }
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const quiet = cfg.quiet_time === undefined ? "10:00" : String(cfg.quiet_time).trim();
  return {
    openingMs: clamp(num(cfg.opening_alert_minutes, 30), 5, 1440) * 60000,
    awayMs: clamp(num(cfg.away_alert_minutes, 30), 5, 1440) * 60000,
    energyPercent: clamp(num(cfg.energy_alert_percent, 50), 5, 500),
    quietMinutes: quiet === "" ? null : parseClock(quiet),
    suggestionDays: clamp(Math.round(num(cfg.suggestion_days, 3)), 2, 14),
    baselineDays: clamp(Math.round(num(cfg.baseline_days, 3)), 1, 7),
    retentionDays: clamp(Math.round(num(cfg.retention_days, 14)), 7, 60),
    intervalMs: clamp(num(cfg.interval_seconds, 60), 15, 3600) * 1000,
    timezone: String(cfg.timezone || "").trim() || defaultTz,
  };
}

function dayRecord(store, date) {
  if (!store.days[date] || typeof store.days[date] !== "object") {
    store.days[date] = { energy: {}, firstMotion: null, lastMotion: null, motionCount: 0, onHours: {} };
  }
  const day = store.days[date];
  if (!day.energy) day.energy = {};
  if (!day.onHours) day.onHours = {};
  if (typeof day.motionCount !== "number") day.motionCount = 0;
  return day;
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], state: {}, virtual: false, kind: "", energyRole: "" };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) entry.virtual = Boolean(device.metadata.virtual);
  if (device.metadata && device.metadata.kind !== undefined) entry.kind = String(device.metadata.kind);
  if (device.metadata && device.metadata.energy_role !== undefined) entry.energyRole = String(device.metadata.energy_role);
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    for (const [key, value] of Object.entries(device.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function labelFor(entry) {
  return (entry && (entry.name || entry.id)) || "";
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function pruneDays(store, today, retentionDays) {
  const dates = Object.keys(store.days).sort();
  while (dates.length > retentionDays) {
    const oldest = dates.shift();
    if (oldest !== today) delete store.days[oldest];
    else break;
  }
}

function updateEnergy(current, day, today) {
  for (const entry of current.mirror.values()) {
    if (!entry || entry.virtual || entry.id === STATUS_ID) continue;
    if (entry.energyRole === "production") continue;
    const energy = num(entry.state.energy, null);
    if (energy === null || energy < 0) continue;
    let record = current.store.meters[entry.id];
    if (!record || record.day !== today) {
      const todayKwh = num(day.energy[entry.id], 0);
      record = { day: today, lastEnergy: energy, todayKwh };
      current.store.meters[entry.id] = record;
      current.dirty = true;
    } else if (energy !== record.lastEnergy) {
      const delta = energy >= record.lastEnergy ? energy - record.lastEnergy : energy;
      record.todayKwh += delta;
      record.lastEnergy = energy;
      day.energy[entry.id] = round(record.todayKwh, 3);
      current.dirty = true;
    }
    if (day.energy[entry.id] === undefined) day.energy[entry.id] = round(record.todayKwh, 3);
  }
}

function peopleHome(current) {
  const direct = current.mirror.get(PEOPLE_ID);
  const candidates = direct ? [direct] : [...current.mirror.values()];
  for (const entry of candidates) {
    if (entry.id !== PEOPLE_ID && !entry.capabilities.includes("people_home")) continue;
    const value = num(entry.state.people_home, null);
    if (value !== null) return Math.round(value);
  }
  return null;
}

function isHeating(entry) {
  if (!entry || entry.virtual) return false;
  if (entry.state.heating_state !== undefined) return truthyOn(entry.state.heating_state);
  if (entry.type === "air_conditioner" && entry.state.heating_mode !== undefined) {
    return truthyOn(entry.state.heating_mode);
  }
  return false;
}

function evaluateContacts(current, now) {
  const warnings = [];
  for (const entry of current.mirror.values()) {
    if (!entry || entry.virtual || entry.id === STATUS_ID) continue;
    if (!entry.capabilities.includes("contact") && entry.state.contact === undefined) continue;
    if (truthyOn(entry.state.contact)) {
      const since = current.store.openSince[entry.id] ?? now;
      if (current.store.openSince[entry.id] === undefined) {
        current.store.openSince[entry.id] = since;
        current.dirty = true;
      }
      const elapsedMs = now - since;
      if (elapsedMs >= current.cfg.openingMs) {
        const minutes = Math.round(elapsedMs / 60000);
        const heating = [...current.mirror.values()].some(
          (other) => other.room && other.room === entry.room && isHeating(other),
        );
        const suffix = heating ? " while the heating is on" : "";
        warnings.push({
          key: `open:${entry.id}`,
          text: `${labelFor(entry)} open for ${minutes} min${suffix}`,
        });
      }
    } else if (current.store.openSince[entry.id] !== undefined) {
      delete current.store.openSince[entry.id];
      current.dirty = true;
    }
  }
  return warnings;
}

function evaluateLights(current, now, active) {
  const warnings = [];
  const homeCount = peopleHome(current);
  if (!active || homeCount !== 0) {
    if (current.litSince.size) current.litSince.clear();
    return warnings;
  }
  const lightsOn = [...current.mirror.values()].filter(
    (entry) => entry && !entry.virtual && entry.id !== STATUS_ID && entry.type === "light" && truthyOn(entry.state.on),
  );
  const activeIds = new Set(lightsOn.map((entry) => entry.id));
  for (const id of [...current.litSince.keys()]) {
    if (!activeIds.has(id)) current.litSince.delete(id);
  }
  let flagged = 0;
  let firstName = "";
  for (const light of lightsOn) {
    if (!current.litSince.has(light.id)) current.litSince.set(light.id, now);
    if (now - current.litSince.get(light.id) >= current.cfg.awayMs) {
      flagged++;
      if (!firstName) firstName = labelFor(light);
    }
  }
  if (flagged === 1) warnings.push({ key: "away-lights", text: `${firstName} on while nobody is home` });
  else if (flagged > 1) warnings.push({ key: "away-lights", text: `${flagged} lights on while nobody is home` });
  return warnings;
}

function evaluateEnergy(current, day, today) {
  const warnings = [];
  const dates = Object.keys(current.store.days).sort();
  for (const [meterId, todayKwh] of Object.entries(day.energy)) {
    if (!Number.isFinite(todayKwh) || todayKwh <= 0) continue;
    const usable = dates
      .filter((date) => date !== today)
      .filter((date) => {
        const record = current.store.days[date];
        return record && record.energy && num(record.energy[meterId], null) !== null;
      })
      .slice(-current.cfg.baselineDays)
      .map((date) => num(current.store.days[date].energy[meterId], null));
    if (usable.length < current.cfg.baselineDays) continue;
    const usual = median(usable);
    if (usual === null || usual <= 0) continue;
    const limit = usual * (1 + current.cfg.energyPercent / 100);
    if (todayKwh >= limit && todayKwh - usual >= 0.2) {
      const entry = current.mirror.get(meterId);
      const name = entry ? labelFor(entry) : meterId;
      const percent = Math.round(((todayKwh - usual) / usual) * 100);
      warnings.push({
        key: `energy:${meterId}`,
        text: `${name} used ${round(todayKwh, 2)} kWh today vs ~${round(usual, 2)} usual (+${percent}%)`,
      });
    }
  }
  return warnings;
}

function evaluateMotion(current, day, local) {
  const warnings = [];
  if (current.cfg.quietMinutes === null) return warnings;
  if (local.minutes < current.cfg.quietMinutes) return warnings;
  if (day.motionCount > 0) return warnings;
  const home = peopleHome(current);
  if (home === null || home <= 0) return warnings;
  const motionSensors = [...current.mirror.values()].filter(
    (entry) => entry && !entry.virtual && entry.id !== STATUS_ID &&
      (entry.capabilities.includes("motion") || entry.state.motion !== undefined),
  );
  if (!motionSensors.length) return warnings;
  const previousDaysWithMotion = Object.entries(current.store.days).filter(
    ([date, record]) => date !== local.date && record && record.motionCount > 0,
  ).length;
  if (previousDaysWithMotion < 2) return warnings;
  warnings.push({
    key: "no-motion",
    text: `No movement at home yet today (after ${clockText(current.cfg.quietMinutes)}) — check everything is fine`,
  });
  return warnings;
}

function suggestionsFor(current, local) {
  const dates = Object.keys(current.store.days).sort().slice(-7);
  const perDevice = new Map();
  for (const date of dates) {
    const day = current.store.days[date];
    if (!day || !day.onHours) continue;
    for (const [deviceId, hours] of Object.entries(day.onHours)) {
      if (!Array.isArray(hours)) continue;
      for (const hour of hours) {
        if (!perDevice.has(deviceId)) perDevice.set(deviceId, new Map());
        const map = perDevice.get(deviceId);
        if (!map.has(hour)) map.set(hour, new Set());
        map.get(hour).add(date);
      }
    }
  }
  const suggestions = [];
  for (const [deviceId, hours] of perDevice) {
    let best = null;
    for (const [hour, daySet] of hours) {
      if (!best || daySet.size > best.count) best = { hour, count: daySet.size };
    }
    if (!best || best.count < current.cfg.suggestionDays) continue;
    const entry = current.mirror.get(deviceId);
    if (!entry || entry.virtual) continue;
    suggestions.push({
      key: `routine:${deviceId}:${best.hour}`,
      count: best.count,
      text: `${labelFor(entry)} is switched on around ${String(best.hour).padStart(2, "0")}:00 on ${best.count} recent days — you could automate it`,
    });
  }
  return suggestions.sort((a, b) => b.count - a.count).slice(0, 3);
}

function evaluate(current) {
  if (!current || current.stopped) return;
  const now = Number(current.now());
  const local = localParts(now, current.cfg.timezone);
  const day = dayRecord(current.store, local.date);
  pruneDays(current.store, local.date, current.cfg.retentionDays);

  if (current.enabled) {
    updateEnergy(current, day, local.date);
  }

  const warnings = [];
  if (current.enabled) {
    warnings.push(...evaluateContacts(current, now));
    warnings.push(...evaluateLights(current, now, true));
    warnings.push(...evaluateEnergy(current, day, local.date));
    warnings.push(...evaluateMotion(current, day, local));
  }
  const suggestions = current.enabled ? suggestionsFor(current, local) : [];

  const energyTotal = Object.values(day.energy).reduce(
    (total, value) => total + (Number.isFinite(value) ? value : 0),
    0,
  );
  const energyToday = energyTotal > 0 ? round(energyTotal, 2) : "";

  let statusText = "Everything looks normal";
  if (!current.enabled) statusText = "Pattern watching paused";
  else if (warnings.length) statusText = warnings[0].text;
  else if (suggestions.length) statusText = suggestions[0].text;
  else if (Object.keys(current.store.days).length <= 1) {
    statusText = "Learning the home's normal rhythm — history builds over a few days";
  }

  const lines = [];
  for (const warning of warnings) lines.push(`Warning: ${warning.text}`);
  for (const suggestion of suggestions) lines.push(`Suggestion: ${suggestion.text}`);
  if (!lines.length && current.enabled) {
    lines.push("No warnings. Insights will appear here as the history builds and whenever something looks unusual.");
  }
  if (!current.enabled) lines.push("Pattern watching is paused from the card switch.");

  const details = lines.join("\n");
  const subtitle = subtitleFor(current, { statusText, warnings, suggestions });

  const patch = {
    on: current.enabled,
    status_text: statusText,
    alert: warnings.length > 0,
    warnings: warnings.length,
    insight_count: warnings.length + suggestions.length,
    motion_today: day.motionCount,
    first_motion: day.firstMotion || "—",
    energy_today: energyToday,
    details,
    insights: details,
  };
  current.api.updateDeviceState(STATUS_ID, patch);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
  if (current.dirty) writeStore(current);
}

function subtitleFor(current, view) {
  if (!current.enabled) return "Paused — pattern watching is off";
  if (view.warnings.length) return view.warnings[0].text;
  if (view.suggestions.length) return `Routine suggestion: ${view.suggestions[0].text}`;
  if (view.statusText.startsWith("Learning")) return "Learning the home's normal rhythm";
  return "Everything looks normal";
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "House Rhythm",
    type: "sensor",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "motion",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function initialState() {
  return {
    on: true,
    status_text: "Learning the home's normal rhythm — history builds over a few days",
    alert: false,
    warnings: 0,
    insight_count: 0,
    motion_today: 0,
    first_motion: "—",
    energy_today: "",
    details: "No warnings yet. Insights will appear here as the history builds.",
    insights: "No warnings yet. Insights will appear here as the history builds.",
  };
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  const store = readStore();
  state = {
    api,
    cfg,
    store,
    mirror: new Map(),
    litSince: new Map(),
    enabled: store.enabled !== false,
    dirty: false,
    subtitle: null,
    timer: null,
    disposers: [],
    stopped: false,
    now: nowMs,
  };

  const patch = { ...initialState(), on: state.enabled };
  state.api.registerDevice(statusDevice(
    patch,
    state.enabled ? "Learning the home's normal rhythm" : "Paused — pattern watching is off",
  ));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      current.dirty = true;
      evaluate(current);
      log("info", current.enabled ? "Pattern watching enabled from the app" : "Pattern watching paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction((action) => {
      const current = state;
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) return { ok: false, message: "House Rhythm is paused — switch it on first." };
      const local = localParts(Number(current.now()), current.cfg.timezone);
      const day = dayRecord(current.store, local.date);
      const days = Object.keys(current.store.days).length;
      const sensors = [...current.mirror.values()].filter(
        (entry) => !entry.virtual && (entry.capabilities.includes("motion") || entry.state.motion !== undefined),
      ).length;
      const meters = Object.keys(day.energy).length;
      return {
        ok: true,
        message: `${days} day(s) of history, ${sensors} motion sensor(s), ${meters} energy meter(s) recorded today.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      evaluate(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped || !event || !event.deviceId) return;
      const id = String(event.deviceId);
      const before = current.mirror.get(id);
      const wasMotion = before && before.state ? truthyOn(before.state.motion) : false;
      const wasOn = before && before.state ? truthyOn(before.state.on) : false;
      const entry = noteMirror(current, event);
      if (!entry) return;
      if (current.enabled && event.state && typeof event.state === "object") {
        const local = localParts(Number(current.now()), current.cfg.timezone);
        const day = dayRecord(current.store, local.date);
        if ("motion" in event.state) {
          if (!wasMotion && truthyOn(event.state.motion)) {
            if (!day.firstMotion) day.firstMotion = clockText(local.minutes);
            day.lastMotion = clockText(local.minutes);
            day.motionCount += 1;
            current.dirty = true;
          }
        }
        if ("on" in event.state && !entry.virtual && INSIGHT_DEVICE_TYPES.has(entry.type)) {
          if (!wasOn && truthyOn(event.state.on)) {
            if (!Array.isArray(day.onHours[id])) day.onHours[id] = [];
            if (!day.onHours[id].includes(local.hour)) day.onHours[id].push(local.hour);
            current.dirty = true;
          }
        }
      }
      evaluate(current);
    }),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => evaluate(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  if (current.dirty) writeStore(current);
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

function __tick() {
  evaluate(state);
}
function __setNow(fn) {
  clockOverride = fn || null;
}
function __status() {
  if (!state) return null;
  return { mirrored: state.mirror.size, enabled: state.enabled };
}

module.exports = { start, setConfig, stop, __tick, __setNow, __status };
