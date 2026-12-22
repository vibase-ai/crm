# @vibase/connector-outlook

A Microsoft 365 or Outlook.com mailbox for Vibase, connected through the browser (OAuth) and read and sent through Microsoft Graph. Provider `microsoft`, connector `outlook`, channel `email`, capabilities `capture` and `send`.

Status (CHN211, cycle 2): the connection, the settings and the token health are built. Capture, backfill and push (#1132) and send (#1133) are not, and the package is not in the release build yet (#1133): a connected mailbox sits `active` and captures nothing.

## Settings

The owner sets them on the Connected accounts page (Connector settings, `microsoft`), which also shows the redirect URI to register, `<your instance's public URL>/connectors/microsoft/oauth/callback`:

| Setting | |
|---|---|
| `client_id` | the app registration's application (client) ID, a GUID (required) |
| `client_secret` | a client secret of the registration (secret, required) |
| `tenant` | `common` (default: work, school and personal accounts), `organizations`, `consumers`, a tenant ID or a domain name |

The registration asks the delegated permissions `offline_access`, `User.Read`, `Mail.Read`, `Mail.ReadWrite` and `Mail.Send`.

## Tests

`pnpm -C packages/connector-outlook test` runs against `src/fake-microsoft.ts`, a fake Microsoft written from Microsoft's published shapes (`src/fixtures.ts` cites each page). No test calls Microsoft.
