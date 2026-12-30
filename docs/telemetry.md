# Anonymous numbers

Poolshark can send anonymous usage numbers: how much credit is used, how many logins and keys are in use. It is
off until you say yes, and while it is off nothing is sent. The code is `src/telemetry.mjs`; a test compares it with the field lists on this page.

## Turn it on or off

- `poolshark credit` and `poolshark telemetry` ask once, in a terminal, in plain words. The default is
  no. With no terminal they do not ask, and the numbers stay off.
- `poolshark telemetry on` turns them on.
- `poolshark telemetry off` turns them off. Nothing more is sent, and the install id is deleted.
- `poolshark telemetry` says whether they are on.

The choice is `metrics` in `telemetry.json` in the state folder (`~/.poolshark`). A missing file, a file
that cannot be read or any other value means off. `DO_NOT_TRACK` set to anything but empty, `0` or
`false`, and `CI` set the same way, send nothing, whatever the choice is.

## What is sent

One JSON `POST` over HTTPS to PostHog Cloud (US), `https://us.i.posthog.com/i/v0/e/`:
`{api_key, batch}`, with one entry `{event, distinct_id, timestamp, properties}`. Any `poolshark` command
you run, and `poolshark tick`, sends it when a value differs from the one last sent and that send is an hour old, or
the last send is 20 hours old or more, with a timeout of 3 seconds. An install tries at most once an hour, however many
commands run. A send that fails is dropped; a command an hour or more later sends the numbers as they are then. Each number is a level, not an amount since the last send, so a repeat counts nothing twice.

### Properties on every event

| Property | Value |
|---|---|
| `product` | `poolshark` |
| `schema_version` | `1` |
| `$process_person_profile` | `false`: PostHog builds no person profile |
| `$geoip_disable` | `true`: PostHog looks up no location |

### `daily_report`

| Property | Value |
|---|---|
| `version` | the Poolshark version |
| `os` | `darwin`, `linux` or `win32` |
| `credit_used_usd` | dollars of grant credit spent, from the last credit reading, added up over all organizations; left out unless every one of them has a reading, so a part is never sent as the total |
| `pools` | how many Claude logins the pool holds, as last read on this machine by `tick`, a `resets` command or a job that looked for a reset; left out until they were read once |
| `keys` | how many credit keys are under management, from the last credit reading; left out when there is no reading |
| `diag_schema` | `1`: this version can send a `fault` event |

### `fault`

Sent when a tick meets a warning, at most once an hour for each class. It holds a cause class and a code
place, nothing else.

| Property | Value |
|---|---|
| `class` | `logins`, `update`, `gh`, `credit` or `other` |
| `place` | a code place, `<place>:<kind>`, such as `tick:update-failed`: lower-case letters, digits and hyphens only |

Installs and unique users are not fields. PostHog counts them from the install id, one per install.
A value that is not known, or is not of the kind listed, is left out.

### Never sent

A job text, a prompt, a fault message, an account, an email address, a key name, an organization name, a path, a repository
name or an error message. Every value is a number, a version number or a word from the fixed list above;
the code drops anything else.

## The id

`distinct_id` is a random UUID made on your machine at the first send and kept in `telemetry-id` in the
state folder. It stays the same on that install and names nobody by itself. Turning the numbers off deletes
it; turning them on again makes a new one that nothing links to the old one. The request reaches PostHog
over the network, so its servers see the connection's IP address while they handle it. `$geoip_disable`
stops any location lookup.

## Where it goes

A PostHog Cloud (US) project the maintainer runs, the same one the other products use. The project key
in `src/telemetry.mjs` is `phc_BGLN5bXDwYbwdzkzci7L2tNbyWXtUfwokDRhP6TG5w2Q`, PostHog's public, write-only
key: anyone can read it, and it can only add events. There is no PostHog SDK, no automatic capture and no
session recording.

## Deletion requests

To ask for your events to be deleted, open an issue in this repository with your install id. Read it from
`telemetry-id` in the state folder before you turn the numbers off, because off deletes it from your
machine. The maintainer deletes the events with that id and replies within 30 days.
