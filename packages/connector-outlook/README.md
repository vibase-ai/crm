# @vibase/connector-outlook

The Vibase Outlook connector. It brings a Microsoft 365, school or Outlook.com mailbox into your instance: the last 30 days of its Inbox and Sent Items, then every new message, are captured beside your contacts, and an agent with the right permission sends and replies from it through the same `messages.send` it uses for any email. Microsoft holds the mailbox; this connector reads and sends through Microsoft Graph with a sign-in the mailbox's owner gave once, in the browser.

## Install

```bash
npm install @vibase/connector-outlook @vibase/connector@<your server version>
```

The connector has a version of its own and is released only when it changes. Install it together with the kit at the version of your `@vibase/server-d1` (the kit is a peer dependency, `>=` the kit it was built with and `<1`; the deploy refuses a kit at another version than the server's), then save a one-line file in your instance folder and deploy:

```ts
// connectors/outlook.ts
export { default } from '@vibase/connector-outlook'
```

The deploy binds two Workflows, `vb-outlook-sync-<env>` and `vb-outlook-maintain-<env>`.

## Use it

1. In Microsoft Entra, register an app (accounts in any organisational directory and personal Microsoft accounts, a Web redirect URI of `https://<your instance>/connectors/microsoft/oauth/callback`, the delegated permissions `offline_access`, `User.Read`, `Mail.Read`, `Mail.ReadWrite` and `Mail.Send`) and create a client secret.
2. As the owner, open **Connected accounts** and save the provider `microsoft`'s settings: `client_id`, `client_secret` and, if you registered a single-tenant app, `tenant`.
3. Whoever owns the mailbox chooses **Connect outlook** on **Connected accounts** and signs in at Microsoft. A mailbox with no Outlook mail (an on-premises Exchange mailbox, a personal account that never had Outlook mail) is refused at connect.

The full guide, with each step and what happens when the client secret expires, is on the documentation site: *Outlook*.
