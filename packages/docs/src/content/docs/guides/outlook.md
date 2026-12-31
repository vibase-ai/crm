---
title: Outlook
description: Connect a Microsoft 365, school or Outlook.com mailbox so its mail is captured and agents can send from it.
---

The Outlook connector brings a Microsoft mailbox into your instance. Every thread, message and participant of its Inbox and Sent Items lands beside your contacts, companies and deals, and agents with permission send and reply from it with the same `messages.send` they use for any email. It works with Microsoft 365 work and school mailboxes and with Outlook.com, Hotmail and Live mailboxes.

A connector runs as part of your instance with the same access as Vibase itself. Install only connector code you trust or have reviewed. This one is published by Vibase, as is `@vibase/connector`, the kit it is written with.

There are three parts:

1. **Once per instance, the owner installs the connector and registers an app in Microsoft.**
2. **The owner enters the app's values in Vibase.**
3. **Each person connects their own mailbox.** Someone has to be at Microsoft's sign-in, so an agent cannot connect one.

## Install it

In your instance folder, install the package together with the kit at the version of your `@vibase/server-d1`, and add a one-line file named for the connector:

```bash
npm install @vibase/connector-outlook @vibase/connector@<your server version>
```

```ts
// connectors/outlook.ts
export { default } from '@vibase/connector-outlook'
```

Commit it and deploy as usual. The deploy prints `connectors: outlook` and two new Workflows, `vb-outlook-sync-<env>` and `vb-outlook-maintain-<env>`: the first reads the mailbox, the second keeps Microsoft's change notifications alive.

## Register an app in Microsoft

In the [Microsoft Entra admin center](https://entra.microsoft.com/), under **App registrations**, choose **New registration**:

1. **Supported account types.** Pick *Accounts in any organizational directory and personal Microsoft accounts* to connect work, school and personal mailboxes. Pick a single-tenant option only if every mailbox belongs to your own organisation, and then set the `tenant` setting below.
2. **Redirect URI.** A *Web* redirect URI, exactly `https://<your instance>/connectors/microsoft/oauth/callback`. The setup screen in Vibase shows it for you to copy.
3. **API permissions.** Add these **delegated** Microsoft Graph permissions:

   | Permission | What Vibase uses it for |
   | --- | --- |
   | `offline_access` | to stay signed in without asking again |
   | `User.Read` | to read the account's id and email address |
   | `Mail.Read` | to read the Inbox and Sent Items |
   | `Mail.ReadWrite` | to create the draft a send goes through |
   | `Mail.Send` | to send it |

   A connection that is asked for capture alone needs only `Mail.Read`; send needs `Mail.ReadWrite` and `Mail.Send`. Some organisations require an administrator to **grant admin consent** for `Mail.ReadWrite` and `Mail.Send` before their people can sign in; if a person is told an administrator must approve the app, send them to the administrator.
4. **Client secret.** Under **Certificates & secrets**, create a client secret and copy its **value** (not its id). Microsoft lets a secret live for at most 24 months.

## Enter it in Vibase

Sign in as an owner and open **Connected accounts** (`https://<your host>/app/accounts`). On the **Channels** card choose **Add channel**, then **Microsoft** (or **Set up Microsoft**, when it is the only channel to add), and save:

| Setting | |
| --- | --- |
| `client_id` (**Client ID**) | the app's **Application (client) ID**, a GUID (required) |
| `client_secret` (**Client secret**) | the secret's value (stored sealed, never shown again; required) |
| `tenant` (**Tenant**) | `common` (the default: work, school and personal accounts), `organizations`, `consumers`, a tenant id or a domain name |

The same can be done from the command line as the owner, with the body on stdin so the secret is not on the command line: `vibase connector-settings update microsoft --data @-`, given `{"settings":{"client_id":"…"},"secrets":{"client_secret":"…"}}`. `vibase connector-settings get microsoft` shows what is set (a secret only as set, never its value), and the redirect URI to register at Microsoft.

## Connect a mailbox

On **Connected accounts**, on the **Your accounts** card choose **Connect account**, then **Outlook** (or **Connect Outlook**, when it is the only choice), and sign in and allow access at Microsoft. You need the `connections:write` permission. You can also start it from the command line with `vibase connections authorize --connector outlook`, which prints the Microsoft URL to open.

The address Vibase shows for the connection is the one Microsoft reports for the account, which can differ from the name you sign in with or the address you send from. For a personal Microsoft account (outlook.com, hotmail.com) Microsoft does not report the mailbox's own address, so Vibase may show a different one, such as a Google-hosted alias or an `outlook_<id>@outlook.com` name.

**Correct the address** in the connection's **Settings** on **Connected accounts** (the **Email address** field, saved with **Save**), or with `vibase connections update <connection_id> --address you@outlook.com`. Use an address you can send from in Outlook. Mail already captured keeps its old address, which still counts as yours, and reconnecting later keeps the address you set. Only the person who connected the mailbox can change it, and only for an email connector's connection: a Gmail connection's address comes from Google. An address that another connected account of the same provider already captures is refused.

A mailbox that has no Outlook mail Graph can read is refused at connect, and nothing is stored: an on-premises Exchange mailbox, or a personal Microsoft account that never had Outlook mail. A person who unticks the mail permission at Microsoft's screen is refused too.

## What is captured

- **Inbox and Sent Items only**, and only mail that arrives or is sent after the connection is made, plus the last 30 days at the start. Mail that a rule files into another folder is not captured.
- **The first read takes in the last 30 days**, which can take minutes to hours for a busy mailbox. After it, Microsoft tells Vibase about new mail within about a minute, and a read every 15 minutes finds anything that notification missed. Nothing is captured twice: a message is keyed by its `Message-ID`.
- **Attachments** are stored with the message. An inline image keeps its content id when Microsoft reports one, so the message body's `cid:` reference can be resolved; when it does not, the image is still stored and its content id is empty.
- **Contacts** are made from the people you write to, as for Gmail. Change it in the mailbox's **Settings** on **Connected accounts** (**Create contacts for**), or with `vibase connections update <connection_id> --contact-creation sent_and_received`.
- A draft and a message with no sender are skipped. A message over 32 MiB is skipped and counted.

## Send

`messages.send` on an Outlook connection with the `send` capability sends from the connected mailbox, as the address shown for the connection. Vibase creates the message as a draft in the mailbox, sets exactly the recipients, subject and text that were authorised, and sends it; a reply is a reply to the thread's last message, so it threads in Outlook as any reply does. If Microsoft refuses that address as a sender (`send_as_denied`), the send fails and nothing leaves: correct the address as above. The connection is not marked as needing a reconnect, since the sign-in is fine. The sent copy is in the mailbox's Sent Items and arrives in Vibase on the next read, within a minute or two.

If Microsoft does not say whether a send went through, Vibase looks for the message it made, by a tag it wrote on the draft: a message that left is found and the send ends as sent; a draft that is still a draft is deleted and the send may be tried again; when nothing is found a person decides, since a second email to a customer is worse than a delayed one.

## When the connection needs you

- **Sign-in is no longer valid.** When Microsoft says the grant is invalid (the person changed their password, an administrator revoked consent, the refresh token went 90 days without use), the connection becomes `reauth_required`. Choose **Reconnect** on **Connected accounts**.
- **Sync now.** An Outlook row has the same menu as a Gmail row: **Settings**, **Sync now** (the same as `vibase connections sync <connection_id>`), **Reconnect** when it needs it, **Disconnect**. Sync now starts the mailbox's read at once instead of waiting for the next notification or the 15-minute read; the row reads "Syncing…" until it finishes.
- **The client secret expired.** Microsoft then refuses every token request and nothing is read or sent until you create a new secret in Entra and save it as `client_secret`. Note its expiry date when you create it.
- **Change notifications lapse.** The connector renews them on its own every six hours; if they are ever lost, the 15-minute read still brings the mail in, later.
