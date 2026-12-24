"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-house-rhythm";
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0) / 1000;

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  plugin.stop();
  plugin.__setNow(null);
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "house-rhythm-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function seedStore(dir, days) {
  fs.writeFileSync(
    path.join(dir, "doimus-house-rhythm.json"),
    JSON.stringify({ enabled: true, days, meters: {}, openSince: {} }),
    { mode: 0o600 },
  );
}

function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    disposed: 0,
    logs: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (...args) => h.commands.push(args),
    subscribeDeviceEvents: () => {
      h.subscribed++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  return h;
}

function device(id, type, room, state, capabilities, metadata) {
  return {
    id,
    name: id,
    type,
    room,
    plugin_id: "test",
    capabilities: capabilities || Object.keys(state),
    state,
    metadata,
  };
}

const BASE = {
  opening_alert_minutes: 30,
  away_alert_minutes: 30,
  energy_alert_percent: 50,
  quiet_time: "",
  suggestion_days: 3,
  baseline_days: 3,
  retention_days: 14,
  interval_seconds: 60,
  timezone: "UTC",
};

function boot(config = BASE, devices = [], seedDays = null) {
  const dir = freshDataDir();
  if (seedDays) seedStore(dir, seedDays);
  let now = T0;
  plugin.__setNow(() => now * 1000);
  const h = harness(config, devices);
  plugin.start(config, h.api);
  h.setNow = (sec) => {
    now = sec;
  };
  return h;
}

describe("virtual card", () => {
  test("registers one read-only intelligence card with declarative rows", () => {
    const h = boot(BASE, []);
    const card = h.card();
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "motion");
    assert.deepStrictEqual(card.capabilities, ["on"]);
    assert.deepStrictEqual(
      card.metadata.ui.sections[0].rows.map((r) => [r.type, r.key]),
      [
        ["value", "status_text"],
        ["value", "warnings"],
        ["value", "insight_count"],
        ["value", "motion_today"],
        ["value", "first_motion"],
        ["value", "energy_today"],
        ["value", "details"],
      ],
    );
    assert.match(h.subtitle(), /Learning the home/);
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();
  });
});

describe("openings", () => {
  test("warns when a contact stays open while heating is on", () => {
    const h = boot(BASE, [
      device("win-1", "sensor", "Living room", { contact: true }),
      device("trv-1", "thermostat", "Living room", { heating_state: true, target_temp: 21 }),
    ]);
    assert.strictEqual(h.status().alert, false);
    h.setNow(T0 + 31 * 60);
    plugin.__tick();
    assert.strictEqual(h.status().alert, true);
    assert.match(h.status().status_text, /win-1 open for 31 min while the heating is on/);
    h.emit({ deviceId: "win-1", state: { contact: false } });
    assert.strictEqual(h.status().alert, false);
    assert.doesNotMatch(h.status().status_text, /open for/);
    plugin.stop();
  });
});

describe("lights while away", () => {
  test("warns about lights left on with nobody home and clears on return", () => {
    const h = boot(BASE, [
      device("people-at-home", "sensor", "", { people_home: 0 }, ["people_home"]),
      device("lamp-1", "light", "Living room", { on: true, brightness: 80 }),
    ]);
    assert.strictEqual(h.status().alert, false);
    h.setNow(T0 + 31 * 60);
    plugin.__tick();
    assert.match(h.status().status_text, /lamp-1 on while nobody is home/);
    h.emit({ deviceId: "people-at-home", state: { people_home: 1 } });
    assert.strictEqual(h.status().alert, false);
    plugin.stop();
  });
});

describe("energy baseline", () => {
  test("flags a meter well above its recent daily median", () => {
    const h = boot(
      BASE,
      [
        device("meter-1", "meter", "", { energy: 100 }, ["energy"]),
        device("solar-meter", "meter", "", { energy: 500 }, ["energy"], { virtual: true, energy_role: "production" }),
      ],
      {
        "2026-12-17": { energy: { "meter-1": 2 }, motionCount: 0 },
        "2026-12-18": { energy: { "meter-1": 2 }, motionCount: 0 },
        "2026-12-19": { energy: { "meter-1": 2 }, motionCount: 0 },
      },
    );
    h.emit({ deviceId: "meter-1", state: { energy: 103.5 } });
    assert.strictEqual(h.status().energy_today, 3.5);
    assert.strictEqual(h.status().alert, true);
    assert.match(h.status().details, /Warning: meter-1 used 3\.5 kWh today vs ~2 usual \(\+75%\)/);
    plugin.stop();
  });

  test("ignores production meters", () => {
    const h = boot(
      BASE,
      [
        device("solar-meter", "meter", "", { energy: 500 }, ["energy"], { virtual: true, energy_role: "production" }),
      ],
      {
        "2026-12-17": { energy: { "solar-meter": 10 }, motionCount: 0 },
        "2026-12-18": { energy: { "solar-meter": 10 }, motionCount: 0 },
        "2026-12-19": { energy: { "solar-meter": 10 }, motionCount: 0 },
      },
    );
    h.emit({ deviceId: "solar-meter", state: { energy: 530 } });
    assert.strictEqual(h.status().alert, false);
    plugin.stop();
  });
});

describe("no-movement watch", () => {
  test("flags no movement after the check time when someone is home", () => {
    const config = { ...BASE, quiet_time: "09:00" };
    const h = boot(
      config,
      [
        device("motion-1", "sensor", "Hall", { motion: false }, ["motion"]),
        device("people-at-home", "sensor", "", { people_home: 1 }, ["people_home"]),
      ],
      {
        "2026-12-18": { energy: {}, motionCount: 12 },
        "2026-12-19": { energy: {}, motionCount: 9 },
      },
    );
    assert.match(h.status().status_text, /No movement at home yet today \(after 09:00\)/);
    h.emit({ deviceId: "motion-1", state: { motion: true } });
    assert.strictEqual(h.status().alert, false);
    assert.strictEqual(h.status().motion_today, 1);
    plugin.stop();
  });

  test("stays quiet when nobody is home", () => {
    const config = { ...BASE, quiet_time: "09:00" };
    const h = boot(
      config,
      [
        device("motion-1", "sensor", "Hall", { motion: false }, ["motion"]),
        device("people-at-home", "sensor", "", { people_home: 0 }, ["people_home"]),
      ],
      {
        "2026-12-18": { energy: {}, motionCount: 12 },
        "2026-12-19": { energy: {}, motionCount: 9 },
      },
    );
    assert.doesNotMatch(h.status().details, /No movement/);
    plugin.stop();
  });
});

describe("routine suggestions", () => {
  test("suggests an automation after repeated switch-on at the same hour", () => {
    const h = boot(
      BASE,
      [device("plug-1", "outlet", "Kitchen", { on: false })],
      {
        "2026-12-17": { energy: {}, onHours: { "plug-1": [8] } },
        "2026-12-18": { energy: {}, onHours: { "plug-1": [8] } },
        "2026-12-19": { energy: {}, onHours: { "plug-1": [8] } },
      },
    );
    assert.strictEqual(h.status().alert, false);
    assert.strictEqual(h.status().insight_count, 1);
    assert.match(h.status().details, /Suggestion: plug-1 is switched on around 08:00 on 3 recent days/);
    assert.match(h.subtitle(), /Routine suggestion/);
    plugin.stop();
  });
});

describe("actions and persistence", () => {
  test("testConfig reports the recorded history", () => {
    const h = boot(
      BASE,
      [device("motion-1", "sensor", "Hall", { motion: false }, ["motion"])],
      { "2026-12-18": { energy: {}, motionCount: 4 } },
    );
    const result = h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /2 day\(s\) of history, 1 motion sensor\(s\), 0 energy meter\(s\)/);
    plugin.stop();
  });

  test("persists paused state and raises nothing while paused", () => {
    const h = boot(BASE, [device("win-1", "sensor", "Living room", { contact: true })]);
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.match(h.status().status_text, /paused/);
    h.setNow(T0 + 60 * 60);
    plugin.__tick();
    assert.strictEqual(h.status().alert, false);
    plugin.stop();
    const h2 = harness(BASE, [device("win-1", "sensor", "Living room", { contact: true })]);
    plugin.__setNow(() => (T0 + 61 * 60) * 1000);
    plugin.start(BASE, h2.api);
    assert.strictEqual(h2.status().on, false);
    assert.strictEqual(h2.status().alert, false);
    plugin.stop();
  });
});
