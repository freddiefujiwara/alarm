# alarm

Frontend for setting alarms via alarm-gas (Google Sign-In restricted
to the owner), in the same style as the health and tweet sites.
Published at https://freddiefujiwara.com/alarm/ from GitHub Pages.

## What it does

- Lists the alarms currently registered in alarm-gas, with a delete
  button per alarm.
- Registers a new alarm in two modes:
  - Speech: an optional text. alarm-gas announces the time, followed
    by the text (an empty text announces the time only).
  - Commands: up to 10 home commands, assembled with builders that
    follow the home-control page — speech (speaker + text), YouTube
    (device + URL), device preset buttons (including composite ones
    such as the fan's S/M/L), grouped presets, and raw command paths.

## Configuration lives in GitHub Secrets, not in this repository

The GAS endpoint and the command catalog contain private home
details (device paths, LAN hosts), so they are injected at build
time from repository secrets and never committed:

- `GAS_ENDPOINT`: the alarm-gas `/exec` URL, passed to the build as
  the Vite env var `VITE_GAS_ENDPOINT`.
- `ALARM_COMMANDS`: the command catalog JSON, passed as
  `VITE_ALARM_COMMANDS`.

Catalog shape (values below are dummies):

```json
{
  "speech":  [{ "id": "nest", "label": "Nest", "prefix": "/speak/-h/192.0.2.1/-v/60/-s/" }],
  "youtube": [{ "id": "tatami", "label": "Tatami", "prefix": "/youtube-play/-h/192.0.2.2/-v/10/-i/" }],
  "devices": [
    { "id": "fan", "label": "Fan", "actions": [
      { "label": "S", "commands": ["/fan/turnOn", "/fan/setWindSpeed/-p/11"] },
      { "label": "Off", "commands": ["/fan/turnOff"] }
    ] }
  ],
  "groups": [
    { "id": "all-off", "label": "All off", "actions": [
      { "label": "All off", "commands": ["/hue/lights/off"] }
    ] }
  ]
}
```

For local development, copy the same values into `.env.local`
(git-ignored) and run `npm run dev`.

## WebMCP tools

On browsers that support [WebMCP](https://developer.chrome.com/docs/ai/webmcp)
(a Chrome origin trial; it needs the flag or an origin-trial token),
the page registers these tools so an AI agent in the browser can read
what the list tab shows and make the same changes the screen makes,
without clicking. They use the page's own signed-in session (or share
link). In other browsers nothing happens (`src/webmcp.js`,
`src/webmcpTools.js`, `src/webmcpWriteTools.js`).
Every tool answers `{ error }` unless the signed-in view is on screen
with the session saved on this device (or the share link still in the
address and not expired); after logout or once a share link has
expired they return nothing. Commands come back only as display
labels: a command that matches no preset is shown as `カスタムコマンド`,
never as its raw path.

Read:

- `list_alarms`: one-time alarms (time and a label per command).
- `list_recurring_rules`: recurring rules (time, weekdays, end date,
  skipped dates, command labels).
- `list_command_presets`: names of the speakers, YouTube targets,
  devices and groups the form offers (labels only, no paths or hosts).

Write (same alarm-gas actions as the screen). Commands are chosen by
the names `list_command_presets` returns (speech to speakers, YouTube
to a target, or a device's preset button); raw commands are not
accepted. Alarms operate real home devices at their time.

- `add_alarm`: register a one-time alarm (`set`).
- `delete_alarm`: delete a one-time alarm (`delete`; cannot be undone).
- `add_recurring_rule`: register a recurring rule (`set_rule`).
- `update_recurring_rule`: change a rule; fields left out, commands
  included, stay as they are (`update_rule`).
- `set_rule_exceptions`: replace a rule's skipped dates
  (`set_rule_exceptions`).
- `delete_recurring_rule`: delete a rule (`delete_rule`; cannot be undone).

Each write checks, right before every request and again after it
returns, that the page's session is still the same one; if the user
signed out, another share link was opened, or the session expired, the
tool returns `{ error }` and the page is not refreshed.

## Development

```bash
npm install
npm test
npm run build
```
