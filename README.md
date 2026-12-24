# doimus-house-rhythm

A read-only Doimus **intelligence** that learns the home's normal rhythm and
tells you when something looks unusual. It watches the devices your hub already
has, keeps a small local history, and publishes plain-language warnings and
routine suggestions. It owns no hardware and **never commands a device**.

## What it does

- **Open window/door.** A contact sensor left open longer than
  **Alert when a window/door stays open** (30 min) is flagged, and the warning
  mentions the heating when a thermostat in the same room is heating.
- **Lights left on while away.** When the hub's `people-at-home` count is 0, a
  light (or several) left on past **Alert when lights stay on while away**
  (30 min) is flagged. Returning home clears it.
- **Energy spike.** Records each consumption meter's daily kWh locally. Once
  there are **Days needed for an energy baseline** (3) previous days, today's
  consumption is compared with their median and flagged when it is at least
  **Energy spike threshold** (50%) above it. Production meters are ignored.
- **No-movement check.** After **No-movement check time** (10:00 local), if
  someone is home and no motion sensor has reported motion yet today — when
  previous days show movement — it raises a quiet check-in warning.
- **Routine suggestions.** When a light, switch or plug is switched on at the
  same hour on **Days before a routine suggestion** (3) recent days, it
  suggests automating it.
- **One plain-language card.** `alert` (true when any warning is open),
  `warnings`, `insight_count`, `motion_today`, `first_motion`, `energy_today`
  and the `details` list are available to automations too.

## Setup

1. Install the plugin with `devices:read` and `devices:virtual` only.
2. Assign the usual **rooms** to your contact sensors, thermostats and lights;
   the hub's `people-at-home` aggregate powers the away check.
3. Open **Intelligence → House Rhythm** and leave the card switch on. Nothing
   else is required.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Alert when a window/door stays open | 30 min | Long-open contact threshold. |
| Alert when lights stay on while away | 30 min | Lights-on-while-nobody-home threshold. |
| Energy spike threshold | 50% | Above the recent daily median. |
| No-movement check time | 10:00 | Local HH:MM; empty turns the check off. |
| Days before a routine suggestion | 3 | Repeat days needed at the same hour. |
| Days needed for an energy baseline | 3 | Completed days before comparisons start. |
| Days of history to keep | 14 | Local history retained on the hub. |
| Check interval | 60 s | Evaluation cadence. |
| Timezone | hub's timezone | IANA zone for day boundaries. |

## Limits

- History is kept in `$DOIMUS_DATA/doimus-house-rhythm.json` (mode 0600) and
  holds daily kWh totals, first/last movement and switch-on hours; it does not
  store raw events.
- Energy comparisons use whole-day totals, so a "today so far" spike is flagged
  only once it already exceeds a typical full day.
- The no-movement check needs at least two earlier days with movement and a
  known `people-at-home` count, so it stays quiet on a fresh install.
- Suggestions are informational: the plugin never writes an automation or a
  device value.
- Motion is detected from the `motion` key on sensors; presence sensors that
  only expose `occupancy` are not used for the movement count.

## Development

```bash
npm test
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md).
