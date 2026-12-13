# Changes to the chat connector contract, one section per version, newest first

Read this when a repair names a break: your connector declared an older `contract_version` than the framework's.
Apply every section from the version you declared up to the framework's, in order. Then declare the new version
in `CAPABILITY.md` (`contract_type: chat`, `contract_version: "<version>"`, quoted text, major.minor), run the
conformance CLI, and name in your deliverable every place you changed. The full text is `references/CONTRACT.md`.

A connector with no declaration is read as the type's oldest version (0.2).

The table row of the type names this file and `CONTRACT.md`; a later type (calendar, mailbox) names its own pair.

## 0.3 (the current version)

Clarification, no version change and nothing to do: a `transport/send` that did not reach the provider answers `isError: true`, or text starting `not-delivered:` for a target the provider refuses for good; the framework counts both as not sent (see `CONTRACT.md`, `transport/send`).

Confirm every field name below by reading the installed provider library's typings in the connector's own `node_modules` before coding, and record what you found in the connector's `DECISIONS.md`. The expected fields are not verified.

Checklist, all five required:

1. [ ] Declare `contract_version: "0.3"` in `CAPABILITY.md` (quoted text: an unquoted `0.3` is a number, and `0.10` would silently become `0.1`).
2. [ ] Declare `forward_mark: marked` or `forward_mark: none`. If `marked`, set `forwarded: true` on a drained message only when the service itself marks it as a forward, never guessed from the text. Expected fields: WhatsApp `contextInfo.isForwarded`; Telegram `forward_origin` (its `type`, and the original sender when it is a user; a forward of his own words is not marked); Discord a message reference of the forward type, whose forwarded text arrives in a message snapshot, not in the top-level text. LINE has no mark: declare `none`.
3. [ ] No file name in `content`. A file that cannot be stored must not have the sender's file name written into the message text (a name chosen by someone else would read as his sentence). The name may travel only in the media handle's `caption`; with no handle, drop the name and say only that a file arrived that could not be stored.
4. [ ] Mark `ptt` (voice note) only for a recording the service itself calls a voice recording. Discord has its own voice flag; whether LINE's `audio` type is always a voice message is not known: read LINE's documentation, record the answer in `DECISIONS.md`, and mark only what the service marks.
5. [ ] Group messages carry a group mark. A message from a group sets `groupId`. The framework reads "no `groupId`" as "direct chat" for the owner-key path, and WhatsApp and Telegram set none for a group message today, so set it.

Optional, no version change: formatting features in `style`. Set any of `tables`, `bold`, `italic`, `strikethrough`, `inlineCode`, `codeBlocks`, `blockquote`, `anchorLinks` (or `links`), `lists`, `headings` to `true` or `false` (a real YAML boolean, never text) to say which formatting your app shows; it wins over the default of your dialect, and leaving a key out keeps that default. A key changes your certificate's inputs: run the conformance CLI again. Certification proves `tables`, `bold`, `anchorLinks` and `blockquote`; the other keys stay declared-unproven.

Optional, no version change: `addresses` in `CAPABILITY.md`: `addresses: { phone_domains: [...], own_id_domains: [...] }`. An id `<digits>@<a phone domain>` is that phone number (it is compared with the owner's contacts as one number); an id `@<an own-id domain>` is your app's own id (a group, a linked-device id), never a phone. Plain domains, no `@`. An app with no phone ids declares both lists empty. Left out, the first app's forms are used for your connector and one warning names it.

Optional, never certified: a `transport/health` answer for a closed or closing socket should carry `reason`: `transient` while the service reconnects in process, `network` otherwise.

What certification proves: the declarations of items 1 and 2. It cannot prove the behaviour of items 2 to 5 (its test message is not provider-shaped), so name in your deliverable every place you changed for each item.

## 0.2

Added: **`inbound_proof`**, required for every connector with `ingress: webhook` (certification fails without it).

- Declare exactly one of `test_knock`, `provider_report` or `none` in the `CAPABILITY.md` frontmatter.
- `test_knock`: offer the tool `transport/test_knock` (no arguments), which asks the provider to send a test event to your public address now. Answer `{ "requested": boolean, "detail"?: string }`. Never send the knock yourself.
- `provider_report`: offer the tool `transport/delivery_report`, answering `{ "lastDeliveryOk": boolean | null, "lastErrorAt"?: epoch milliseconds, "detail"?: string }`.
- `none`: only when the provider offers neither. The framework then shows "not proven" until a signed knock from the public internet has been accepted.
- In the certificate run (`TRANSPORT_CONFORMANCE=1`) the tools answer at once, offline, in the schema's shape. Detect that mode only from the variable, never from anything a request can carry.
- `transport/webhook` must verify the provider's signature and answer 401 or 403 to an unsigned knock; the certificate probes that.
- Optional, no version change: `transport/set_webhook_url` (`{ "url": string }` answering `{ "set": boolean, "detail"?: string }`), so the framework can point the provider at a new public address when the door moves.

Also from 0.2: the declaration itself (`contract_type`, `contract_version`) and the stamp: a passing conformance run records the version you declared; the framework compares the stamp, not your word.
